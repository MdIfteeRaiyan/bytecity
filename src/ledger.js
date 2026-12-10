// Banking ledger transitions (Problem Statement §8, §10; Rule Language §1.8).
// Pure: transition(state, event, evalRules) returns { state: next, status, body } and never mutates `state`.
// `evalRules(event, state)` is injectable so the money pipeline is testable with a precomputed rule result.
import { runRules } from "./rules.js";
import { activateRuleset } from "./compiler.js";
import { OUT } from "./features.js";

export const MONEY_IN = new Set(["SALARY_CREDIT", "REMITTANCE_IN"]);
export const RULE_REASONS = Object.freeze(["ACCOUNT_TAKEOVER", "MULE_ACTIVITY", "SOCIAL_ENGINEERING_SCAM", "CARD_TESTING", "DORMANT_REACTIVATION", "NONE"]);
export const SYSTEM_REASONS = Object.freeze(["ACCOUNT_FROZEN", "INSUFFICIENT_FUNDS", "HOLD_CAPACITY_EXCEEDED"]);
const ALL_REASONS = new Set([...RULE_REASONS, ...SYSTEM_REASONS]);
const isMoney = (type) => MONEY_IN.has(type) || OUT.has(type);
const hourKey = (event) => event.ts.slice(0, 13); // "YYYY-MM-DDTHH" on the Dhaka clock; received_at is never consulted

// config: validated SESSION_START config. live: prepared ruleset from activateRuleset.
export function newSession(config, live) {
  return {
    live,
    balances: new Map(config.accounts.map((a) => [a.account_id, BigInt(a.balance)])),
    frozen: new Set(),
    holds: new Map(), // seq -> { source, destination, amount, open }
    holdUsage: new Map(), // "YYYY-MM-DDTHH" -> number of final HOLDs
    holdCapacity: BigInt(config.hold_capacity_per_hour),
    gapMs: Number(config.gap_timeout_ms), // config.gap_timeout_ms: how long the sequencer waits for one missing seq
    confirmedFraud: new Set(),
    history: [],
    bySeq: new Map(), // seq -> processed valid event
  };
}

const fork = (s) => ({ ...s, balances: new Map(s.balances), frozen: new Set(s.frozen), holds: new Map(s.holds), holdUsage: new Map(s.holdUsage), confirmedFraud: new Set(s.confirmedFraud), bySeq: new Map(s.bySeq) });
const record = (s, event) => { s.history = [...s.history, event]; s.bySeq.set(Number(event.seq), event); };
const credit = (s, account, amount) => s.balances.set(account, (s.balances.get(account) ?? 0n) + amount);
const debit = (s, account, amount) => s.balances.set(account, (s.balances.get(account) ?? 0n) - amount);
const ack = () => ({ decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] });
const showFacts = (facts) => Object.entries(facts).map(([k, v]) => `${k}=${v}`).join(", ");

export const defaultEval = (event, s) => runRules(s.live, event, { history: s.history, balances: s.balances, confirmedFraud: s.confirmedFraud });

function describe(decision, reasons, matched, facts, note) {
  const by = matched.length ? ` by ${matched.join(", ")}` : "";
  const f = Object.keys(facts).length ? `; facts: ${showFacts(facts)}` : "";
  return `${decision}${by} (${reasons.join(", ")})${note ? `; ${note}` : ""}${f}.`;
}

function early(s, event, decision, reasons, note) {
  const balance = s.balances.get(event.account_id) ?? 0n;
  return { decision, reason_codes: reasons, matched_rules: [], actions: [], balance_after: balance, facts: {}, explanation: describe(decision, reasons, [], {}, note) };
}

function moneyEvent(s, event, evalRules) {
  const account = event.account_id;
  const amount = event.amount;
  if (MONEY_IN.has(event.type)) { // step 1: always credited, even frozen; no rules
    credit(s, account, amount);
    return { decision: "APPROVE", reason_codes: ["NONE"], matched_rules: [], actions: [], balance_after: s.balances.get(account), facts: {}, explanation: `APPROVE (NONE); ${amount} credited.` };
  }
  if (s.frozen.has(account)) return early(s, event, "DECLINE", ["ACCOUNT_FROZEN"], "the source account is frozen");
  if ((s.balances.get(account) ?? 0n) < amount) return early(s, event, "DECLINE", ["INSUFFICIENT_FUNDS"], "available balance is lower than the amount");

  const result = evalRules(event, s); // step 4, on pre-event ledger and history
  let { decision, reason_codes: reasons } = result;
  let note = null;
  const key = hourKey(event);
  const used = BigInt(s.holdUsage.get(key) ?? 0);
  if (decision === "HOLD" && used >= s.holdCapacity) { // step 5: capacity is never refunded, and this one consumes none
    decision = "APPROVE";
    reasons = ["HOLD_CAPACITY_EXCEEDED"];
    note = "analyst capacity for this hour is used up";
  }
  const actions = decision === "DECLINE" && result.freeze ? [{ type: "FREEZE", account_id: account }] : [];
  const internal = event.type === "TRANSFER" && event.rail === "INTERNAL" ? event.counterparty.account_id : null;
  if (actions.length) s.frozen.add(account);
  if (decision === "APPROVE") {
    debit(s, account, amount);
    if (internal !== null) credit(s, internal, amount);
  } else if (decision === "HOLD") {
    debit(s, account, amount);
    s.holds.set(Number(event.seq), { source: account, destination: internal, amount, open: true });
    s.holdUsage.set(key, Number(used) + 1);
  }
  return { decision, reason_codes: reasons, matched_rules: result.matched_rules, actions, balance_after: s.balances.get(account), facts: result.facts, explanation: describe(decision, reasons, result.matched_rules, result.facts, note) };
}

// ANALYST_VERDICT (§10.4). Always an ACK; only ever changes money, holds and the confirmed-fraud set.
function applyVerdict(s, event) {
  const ref = Number(event.ref_seq);
  const target = ref < Number(event.seq) ? s.bySeq.get(ref) : undefined;
  if (!target) return;
  const hold = s.holds.get(ref);
  if (hold?.open) {
    if (event.verdict === "FRAUD") credit(s, hold.source, hold.amount);
    else if (hold.destination !== null) credit(s, hold.destination, hold.amount);
    s.holds.set(ref, { ...hold, open: false });
  }
  const payee = target.type === "TRANSFER" ? target.counterparty?.account_id : null;
  if (event.verdict === "FRAUD" && typeof payee === "string") s.confirmedFraud.add(payee);
}

const failure = (result) => ({ status: 422, body: { error: "COMPILATION_FAILED" }, failures: result.failures });

// SESSION_START: a failed compile still creates the night, with the default and no rules.
export function startSession(event, compile) {
  const act = activateRuleset({ previous: null, ruleset: event.config.rules, isStart: true, ...(compile ? { compile } : {}) });
  const s = newSession(event.config, act.live);
  record(s, event);
  return act.response ? { state: s, ...failure(act.result) } : { state: s, status: 200, body: ack() };
}

export function transition(state, event, evalRules = defaultEval) {
  const s = fork(state);
  let status = 200;
  let body;
  if (isMoney(event.type)) body = moneyEvent(s, event, evalRules);
  else if (event.type === "RULES_UPDATE") {
    const act = activateRuleset({ previous: s.live, ruleset: event.rules, isStart: false });
    s.live = act.live;
    if (act.response) { status = 422; body = act.response.body; } else body = ack();
  } else {
    if (event.type === "ANALYST_VERDICT") applyVerdict(s, event);
    body = ack();
  }
  record(s, event); // every valid event, whatever its decision
  return { state: s, status, body };
}

// Official response schema (§8.1-8.3). Returns a list of problems; empty means valid.
export function checkResponse(body, { money = false } = {}) {
  const errors = [];
  const keys = new Set(["decision", "reason_codes", "matched_rules", "actions", "balance_after", "facts", "explanation"]);
  for (const k of Object.keys(body)) if (!keys.has(k)) errors.push(`unexpected field ${k}`);
  if (!["APPROVE", "HOLD", "DECLINE", "ACK"].includes(body.decision)) errors.push("bad decision");
  if (!Array.isArray(body.reason_codes) || body.reason_codes.length === 0 || !body.reason_codes.every((c) => ALL_REASONS.has(c))) errors.push("bad reason_codes");
  if (!Array.isArray(body.matched_rules) || !body.matched_rules.every((r) => typeof r === "string")) errors.push("bad matched_rules");
  if (!Array.isArray(body.actions) || body.actions.length > 1 || !body.actions.every((a) => a?.type === "FREEZE" && typeof a.account_id === "string" && Object.keys(a).length === 2)) errors.push("bad actions");
  if (money) {
    if (typeof body.balance_after !== "bigint" && !Number.isSafeInteger(body.balance_after)) errors.push("bad balance_after");
    if (typeof body.explanation !== "string" || !body.explanation) errors.push("bad explanation");
    if (body.decision === "ACK") errors.push("money event cannot ACK");
  } else {
    if (body.balance_after !== undefined && body.balance_after !== null) errors.push("balance_after on a non-money event");
    if (body.decision !== "ACK") errors.push("non-money event must ACK");
  }
  if (body.facts !== undefined && (body.facts === null || typeof body.facts !== "object" || Array.isArray(body.facts) || Object.keys(body.facts).some((k) => k.startsWith("event.")))) errors.push("bad facts");
  if (body.decision === "ACK" && (body.reason_codes?.[0] !== "NONE" || body.reason_codes.length !== 1 || body.matched_rules?.length || body.actions?.length)) errors.push("ACK must be exactly NONE / [] / []");
  return errors;
}
