// Slice 07: ledger transitions. Expected balances, decisions and holds are hand-computed from PS §8-10.
import { test } from "node:test";
import assert from "node:assert/strict";
import { newSession, transition, startSession, checkResponse } from "../src/ledger.js";
import { prepareRuleset } from "../src/rules.js";
import { stringifyJson } from "../src/json.js";

const DEFAULT = { decision: "APPROVE", reason: "NONE" };
const CFG = (cap = 2n, extra = []) => ({ hold_capacity_per_hour: cap, accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 100000n }, { account_id: "A-2", customer_id: "C-2", balance: 5000n }, ...extra] });
const live = (rules = [], dflt = DEFAULT) => prepareRuleset({ default: dflt, rules });
const rule = (id, priority, when, decision, reason, { freeze = false, stop = false, enabled = true } = {}) => ({ id, priority, enabled, when, then: { decision, reason, freeze }, stop });
const ALWAYS = { all: [] };
const NEVER = { any: [] };
const session = (cap = 2n, rules = []) => newSession(CFG(cap), live(rules));

const ev = (seq, type, extra = {}) => ({ session_id: "S", seq: BigInt(seq), ts: "2026-12-10T22:30:00+06:00", received_at: "2026-12-10T22:30:01+06:00", type, ...extra });
const transfer = (seq, amount, o = {}) => ev(seq, "TRANSFER", { account_id: "A-1", customer: { id: "C-1" }, rail: "NPSB", counterparty: { account_id: "X-1", first_seen: null }, amount: BigInt(amount), ...o });
const internal = (seq, amount, o = {}) => transfer(seq, amount, { rail: "INTERNAL", counterparty: { account_id: "A-2", first_seen: null }, ...o });
const verdict = (seq, ref, v, o = {}) => ev(seq, "ANALYST_VERDICT", { ref_seq: BigInt(ref), verdict: v, ...o });
const salary = (seq, amount, o = {}) => ev(seq, "SALARY_CREDIT", { account_id: "A-1", customer: { id: "C-1" }, amount: BigInt(amount), ...o });
const stub = (decision, reasons = ["NONE"], { freeze = false, matched = [], facts = {} } = {}) => () => ({ decision, reason_codes: reasons, freeze, matched_rules: matched, facts });
const run = (s, event, evalRules) => transition(s, event, evalRules);
const bal = (s, a) => s.balances.get(a);
const HOLD = stub("HOLD", ["ACCOUNT_TAKEOVER"], { matched: ["R-H"] });
const APPROVE = stub("APPROVE");
const DECLINE_FREEZE = stub("DECLINE", ["ACCOUNT_TAKEOVER"], { freeze: true, matched: ["R-D"] });
const never = () => { throw new Error("rules must not run"); };

test("money in: credited even when frozen, APPROVE/NONE, no rules, no facts", () => {
  let s = session();
  s = run(s, transfer(2, 1000), DECLINE_FREEZE).state;
  assert.ok(s.frozen.has("A-1"));
  const r = run(s, salary(3, 700), never);
  assert.deepEqual(r.body, { decision: "APPROVE", reason_codes: ["NONE"], matched_rules: [], actions: [], balance_after: 100700n, facts: {}, explanation: r.body.explanation });
  assert.equal(bal(r.state, "A-1"), 100700n);
  assert.deepEqual(checkResponse(r.body, { money: true }), []);
  assert.equal(run(s, ev(4, "REMITTANCE_IN", { account_id: "A-1", amount: 5n }), never).body.balance_after, 100005n);
});

test("frozen money-out: DECLINE/ACCOUNT_FROZEN, rules skipped, balance unchanged", () => {
  const s = run(session(), transfer(2, 1), DECLINE_FREEZE).state;
  const r = run(s, transfer(3, 10), never);
  assert.deepEqual([r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.actions, r.body.balance_after], ["DECLINE", ["ACCOUNT_FROZEN"], [], [], 100000n]);
  assert.deepEqual(checkResponse(r.body, { money: true }), []);
});

test("frozen beats insufficient funds", () => {
  const s = run(session(), transfer(2, 1), DECLINE_FREEZE).state;
  assert.deepEqual(run(s, transfer(3, 999999), never).body.reason_codes, ["ACCOUNT_FROZEN"]);
});

test("insufficient funds declines even though a rule would match; equality is sufficient", () => {
  const s = session();
  const r = run(s, transfer(2, 100001), never);
  assert.deepEqual([r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.balance_after], ["DECLINE", ["INSUFFICIENT_FUNDS"], [], 100000n]);
  const eq = run(s, transfer(2, 100000), APPROVE);
  assert.equal(eq.body.decision, "APPROVE");
  assert.equal(eq.body.balance_after, 0n);
});

test("APPROVE debits; DECLINE changes nothing", () => {
  const a = run(session(), transfer(2, 40000), APPROVE);
  assert.equal(a.body.balance_after, 60000n);
  const d = run(session(), transfer(2, 40000), stub("DECLINE", ["MULE_ACTIVITY"], { matched: ["R-M"] }));
  assert.deepEqual([d.body.decision, d.body.balance_after, d.body.actions], ["DECLINE", 100000n, []]);
});

test("HOLD reserves the amount, opens a hold and charges capacity", () => {
  const r = run(session(), transfer(2, 15000), HOLD);
  assert.equal(r.body.balance_after, 85000n);
  assert.deepEqual(r.state.holds.get(2), { source: "A-1", destination: null, amount: 15000n, open: true });
  assert.equal(r.state.holdUsage.get("2026-12-10T22"), 1);
});

test("zero capacity: HOLD becomes APPROVE/HOLD_CAPACITY_EXCEEDED, matched ids and facts kept, no hold, money debited", () => {
  const r = run(session(0n), transfer(2, 1000), stub("HOLD", ["ACCOUNT_TAKEOVER"], { matched: ["R-H"], facts: { "f.out_count_10m": 0n } }));
  assert.deepEqual([r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.facts, r.body.balance_after], ["APPROVE", ["HOLD_CAPACITY_EXCEEDED"], ["R-H"], { "f.out_count_10m": 0n }, 99000n]);
  assert.equal(r.state.holds.size, 0);
  assert.equal(r.state.holdUsage.size, 0);
});

test("capacity exhausted: third HOLD in an hour is approved and consumes nothing", () => {
  let s = session(2n);
  for (const n of [2, 3]) s = run(s, transfer(n, 100), HOLD).state;
  const third = run(s, transfer(4, 100), HOLD);
  assert.equal(third.body.reason_codes[0], "HOLD_CAPACITY_EXCEEDED");
  assert.equal(third.state.holdUsage.get("2026-12-10T22"), 2);
  assert.equal(run(third.state, transfer(5, 100), HOLD).body.decision, "APPROVE");
});

test("capacity is not refunded when an analyst resolves a hold", () => {
  let s = session(1n);
  s = run(s, transfer(2, 100), HOLD).state;
  s = run(s, verdict(3, 2, "FRAUD"), never).state;
  assert.equal(run(s, transfer(4, 100), HOLD).body.reason_codes[0], "HOLD_CAPACITY_EXCEEDED");
});

test("hourly capacity resets by the ts Dhaka hour, midnight included, ignoring received_at", () => {
  let s = session(1n);
  const late = transfer(2, 100, { ts: "2026-12-10T23:59:59+06:00", received_at: "2026-12-11T00:00:09+06:00" });
  s = run(s, late, HOLD).state;
  const sameHour = transfer(3, 100, { ts: "2026-12-10T23:30:00+06:00", received_at: "2026-12-11T03:00:00+06:00" });
  assert.equal(run(s, sameHour, HOLD).body.decision, "APPROVE");
  const nextDay = transfer(4, 100, { ts: "2026-12-11T00:00:01+06:00", received_at: "2026-12-10T23:59:50+06:00" });
  const r = run(s, nextDay, HOLD);
  assert.equal(r.body.decision, "HOLD");
  assert.deepEqual([...r.state.holdUsage.keys()].sort(), ["2026-12-10T23", "2026-12-11T00"]);
  const sameHourNextDay = transfer(5, 100, { ts: "2026-12-11T23:10:00+06:00" });
  assert.equal(run(s, sameHourNextDay, HOLD).body.decision, "HOLD");
});

test("freeze: DECLINE with a freeze rule emits exactly one action and freezes permanently; inbound still works", () => {
  const r = run(session(), transfer(2, 100), DECLINE_FREEZE);
  assert.deepEqual(r.body.actions, [{ type: "FREEZE", account_id: "A-1" }]);
  assert.ok(r.state.frozen.has("A-1"));
  assert.equal(run(r.state, salary(3, 5), never).body.decision, "APPROVE");
  assert.equal(run(r.state, transfer(4, 1), never).body.reason_codes[0], "ACCOUNT_FROZEN");
});

test("no freeze when the DECLINE rule lacks the flag, nor on HOLD or capacity-APPROVE even if a flag is present", () => {
  assert.deepEqual(run(session(), transfer(2, 1), stub("DECLINE", ["MULE_ACTIVITY"], { freeze: false })).body.actions, []);
  const h = run(session(), transfer(2, 1), stub("HOLD", ["ACCOUNT_TAKEOVER"], { freeze: true }));
  assert.deepEqual([h.body.actions, h.state.frozen.size], [[], 0]);
  const c = run(session(0n), transfer(2, 1), stub("HOLD", ["ACCOUNT_TAKEOVER"], { freeze: true }));
  assert.deepEqual([c.body.actions, c.state.frozen.size], [[], 0]);
});

test("INTERNAL APPROVE credits the receiver immediately", () => {
  const r = run(session(), internal(2, 3000), APPROVE);
  assert.deepEqual([bal(r.state, "A-1"), bal(r.state, "A-2")], [97000n, 8000n]);
});

test("INTERNAL into a frozen receiver is still credited", () => {
  let s = run(session(), transfer(2, 1, { account_id: "A-2" }), DECLINE_FREEZE).state;
  assert.ok(s.frozen.has("A-2"));
  s = run(s, internal(3, 100), APPROVE).state;
  assert.equal(bal(s, "A-2"), 5100n);
});

test("INTERNAL HOLD then LEGIT: both sides before and after; credited once", () => {
  let s = run(session(), internal(2, 3000), HOLD).state;
  assert.deepEqual([bal(s, "A-1"), bal(s, "A-2"), s.holds.get(2).open], [97000n, 5000n, true]);
  s = run(s, verdict(3, 2, "LEGIT"), never).state;
  assert.deepEqual([bal(s, "A-1"), bal(s, "A-2"), s.holds.get(2).open], [97000n, 8000n, false]);
  s = run(s, verdict(4, 2, "LEGIT"), never).state;
  assert.deepEqual([bal(s, "A-1"), bal(s, "A-2")], [97000n, 8000n]);
});

test("INTERNAL HOLD then FRAUD: sender released, receiver never credited", () => {
  let s = run(session(), internal(2, 3000), HOLD).state;
  s = run(s, verdict(3, 2, "FRAUD"), never).state;
  assert.deepEqual([bal(s, "A-1"), bal(s, "A-2")], [100000n, 5000n]);
  s = run(s, verdict(4, 2, "LEGIT"), never).state;
  assert.deepEqual([bal(s, "A-1"), bal(s, "A-2")], [100000n, 5000n]);
});

test("non-internal hold: FRAUD releases, LEGIT keeps the debit and credits nobody", () => {
  const held = run(session(), transfer(2, 4000), HOLD).state;
  assert.equal(bal(run(held, verdict(3, 2, "FRAUD"), never).state, "A-1"), 100000n);
  const legit = run(held, verdict(3, 2, "LEGIT"), never).state;
  assert.deepEqual([bal(legit, "A-1"), bal(legit, "A-2")], [96000n, 5000n]);
});

test("repeated FRAUD verdict releases only once", () => {
  let s = run(session(), transfer(2, 4000), HOLD).state;
  s = run(s, verdict(3, 2, "FRAUD"), never).state;
  s = run(s, verdict(4, 2, "FRAUD"), never).state;
  assert.equal(bal(s, "A-1"), 100000n);
});

test("verdict on an approved or declined event has no money effect but FRAUD on a TRANSFER confirms the payee", () => {
  let s = run(session(), transfer(2, 4000, { counterparty: { account_id: "X-9", first_seen: null } }), APPROVE).state;
  s = run(s, transfer(3, 100, { counterparty: { account_id: "X-8", first_seen: null } }), stub("DECLINE", ["MULE_ACTIVITY"])).state;
  const before = bal(s, "A-1");
  s = run(s, verdict(4, 2, "FRAUD"), never).state;
  s = run(s, verdict(5, 3, "FRAUD"), never).state;
  s = run(s, verdict(6, 2, "FRAUD"), never).state;
  assert.equal(bal(s, "A-1"), before);
  assert.deepEqual([...s.confirmedFraud].sort(), ["X-8", "X-9"]);
});

test("verdicts that name nothing usable: future, missing, skipped, itself, non-money, LEGIT on approve", () => {
  let s = run(session(), ev(2, "LOGIN", { customer: { id: "C-1" }, device_id: "D", success: true }), never).state;
  s = run(s, transfer(5, 100), APPROVE).state; // seq 3 and 4 were skipped
  const snap = [bal(s, "A-1"), bal(s, "A-2")];
  for (const [seq, ref, v] of [[6, 9, "FRAUD"], [7, 3, "FRAUD"], [8, 8, "FRAUD"], [9, 2, "FRAUD"], [10, 5, "LEGIT"]]) {
    const r = run(s, verdict(seq, ref, v), never);
    assert.deepEqual(r.body, { decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] });
    assert.deepEqual([bal(r.state, "A-1"), bal(r.state, "A-2")], snap);
    assert.equal(r.state.confirmedFraud.size, 0);
  }
});

test("FRAUD on a held non-TRANSFER releases the money and confirms nobody", () => {
  const card = ev(2, "CARD_TXN", { account_id: "A-1", customer: { id: "C-1" }, card_id: "K", amount: 500n });
  let s = run(session(), card, HOLD).state;
  s = run(s, verdict(3, 2, "FRAUD"), never).state;
  assert.deepEqual([bal(s, "A-1"), s.confirmedFraud.size], [100000n, 0]);
});

const show = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? `${v}n` : v));
test("confirmed fraud feeds later transfers to that payee; the earlier stored response is untouched", () => {
  const confirmed = { all: [{ fact: "counterparty.confirmed_fraud", op: "eq", value: true }] };
  const s0 = newSession(CFG(), live([rule("R-CF", 1, confirmed, "DECLINE", "MULE_ACTIVITY")]));
  const first = run(s0, transfer(2, 100));
  assert.equal(first.body.decision, "APPROVE");
  const stored = show(first.body);
  const s1 = run(first.state, verdict(3, 2, "FRAUD")).state;
  assert.equal(show(first.body), stored);
  const later = run(s1, transfer(4, 100));
  assert.deepEqual([later.body.decision, later.body.matched_rules, later.body.facts], ["DECLINE", ["R-CF"], { "counterparty.confirmed_fraud": true }]);
});

test("non-money events: exact ACK, history grows, nothing else moves", () => {
  const s = session();
  for (const type of ["LOGIN", "SIM_SWAP", "DEVICE_CHANGE", "PASSWORD_RESET", "BENEFICIARY_ADD", "SESSION_END"]) {
    const r = run(s, ev(2, type), never);
    assert.deepEqual(r.body, { decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [] });
    assert.deepEqual(checkResponse(r.body), []);
    assert.equal(r.state.history.length, 1);
    assert.equal(Object.hasOwn(r.body, "balance_after"), false);
  }
});

test("every valid money event enters history, whatever its outcome", () => {
  let s = session(0n);
  s = run(s, transfer(2, 100), HOLD).state;
  s = run(s, transfer(3, 999999), never).state;
  s = run(s, transfer(4, 100), stub("DECLINE")).state;
  s = run(s, salary(5, 1), never).state;
  assert.equal(s.history.length, 4);
});

test("transition does not mutate the committed state", () => {
  const s = session();
  const before = [show([...s.balances]), s.history.length, s.holds.size];
  run(s, transfer(2, 100), HOLD);
  assert.deepEqual([show([...s.balances]), s.history.length, s.holds.size], before);
});

// ---- session start / update ----
const textRule = (id, text, priority = 1) => ({ id, priority, enabled: true, text });
const GOOD = "If the amount is more than 5, hold it as an account takeover and keep checking the rest.";
const BAD = "If the moon is full, hold it with no fraud reason and keep checking the rest.";
const startEvent = (rules, cap = 2n) => ev(1, "SESSION_START", { config: { ...CFG(cap), rules: { version: "R-1", default: DEFAULT, rules } } });

test("failed SESSION_START: 422, night exists with default, no rules and initial balances", () => {
  const r = startSession(startEvent([textRule("R-A", GOOD), textRule("R-B", BAD, 2)]));
  assert.deepEqual([r.status, r.body], [422, { error: "COMPILATION_FAILED" }]);
  assert.deepEqual(r.state.live.order, []);
  assert.equal(bal(r.state, "A-1"), 100000n);
  assert.equal(run(r.state, transfer(2, 10)).body.decision, "APPROVE");
  assert.equal(r.state.history.length, 1);
});

test("successful start then failed update keeps the old rules; a good update replaces the whole set", () => {
  const started = startSession(startEvent([textRule("R-A", GOOD)]));
  assert.equal(started.status, 200);
  assert.equal(run(started.state, transfer(2, 10)).body.decision, "HOLD");
  const upd = (seq, rules) => ev(seq, "RULES_UPDATE", { rules: { version: "R-2", default: DEFAULT, rules } });
  const failed = run(started.state, upd(2, [textRule("R-A", GOOD), textRule("R-B", BAD, 2)]));
  assert.deepEqual([failed.status, failed.body], [422, { error: "COMPILATION_FAILED" }]);
  assert.equal(failed.state.live, started.state.live);
  assert.equal(failed.state.history.length, 2);
  const none = run(failed.state, upd(3, []));
  assert.equal(none.status, 200);
  assert.equal(run(none.state, transfer(4, 10)).body.decision, "APPROVE");
});

// ---- rule pipeline through the real engine ----
const AMOUNT_GT = (n) => ({ fact: "event.amount", op: "gt", value: BigInt(n) });
test("priority ties break by id code point; matched ids stay in evaluation order", () => {
  const rs = [rule("b", 5, ALWAYS, "HOLD", "MULE_ACTIVITY"), rule("Z", 5, ALWAYS, "HOLD", "MULE_ACTIVITY"), rule("A", 5, ALWAYS, "HOLD", "MULE_ACTIVITY"), rule("first", 1, ALWAYS, "HOLD", "MULE_ACTIVITY")];
  assert.deepEqual(run(newSession(CFG(), live(rs)), transfer(2, 1)).body.matched_rules, ["first", "A", "Z", "b"]);
});

test("a stop rule that does not match does not stop; one that matches does", () => {
  const rs = [rule("R1", 1, NEVER, "DECLINE", "MULE_ACTIVITY", { stop: true }), rule("R2", 2, ALWAYS, "HOLD", "MULE_ACTIVITY", { stop: true }), rule("R3", 3, ALWAYS, "HOLD", "MULE_ACTIVITY")];
  assert.deepEqual(run(newSession(CFG(), live(rs)), transfer(2, 1)).body.matched_rules, ["R2"]);
});

test("disabled rules never match and their facts are not reported", () => {
  const rs = [rule("OFF", 1, { all: [{ fact: "f.out_count_10m", op: "gte", value: 0n }] }, "DECLINE", "MULE_ACTIVITY", { enabled: false }), rule("ON", 2, NEVER, "HOLD", "MULE_ACTIVITY")];
  const r = run(newSession(CFG(), live(rs)), transfer(2, 1));
  assert.deepEqual([r.body.matched_rules, r.body.facts, r.body.decision], [[], {}, "APPROVE"]);
});

test("the facts read-set covers enabled rules after a matched stop and short-circuited conditions", () => {
  const rs = [rule("R1", 1, ALWAYS, "DECLINE", "MULE_ACTIVITY", { stop: true }), rule("R2", 2, { all: [AMOUNT_GT(10 ** 9), { fact: "f.out_count_10m", op: "gte", value: 1n }] }, "HOLD", "MULE_ACTIVITY")];
  const r = run(newSession(CFG(), live(rs)), transfer(2, 1));
  assert.deepEqual(r.body.facts, { "f.out_count_10m": 0n });
  assert.deepEqual(r.body.matched_rules, ["R1"]);
});

test("no rule matches: the default decision applies; no rule reads anything: facts is empty", () => {
  const dflt = { decision: "HOLD", reason: "MULE_ACTIVITY" };
  const r = run(newSession(CFG(), live([rule("R", 1, NEVER, "DECLINE", "MULE_ACTIVITY")], dflt)), transfer(2, 1));
  assert.deepEqual([r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.facts], ["HOLD", ["MULE_ACTIVITY"], [], {}]);
});

test("strict types: a string value never matches an integer amount", () => {
  const rs = [rule("S", 1, { all: [{ fact: "event.amount", op: "eq", value: "5000" }] }, "DECLINE", "MULE_ACTIVITY"), rule("G", 2, { all: [{ fact: "event.amount", op: "gte", value: "1" }] }, "DECLINE", "MULE_ACTIVITY"), rule("OK", 3, { all: [{ fact: "event.amount", op: "eq", value: 5000n }] }, "HOLD", "MULE_ACTIVITY")];
  assert.deepEqual(run(newSession(CFG(), live(rs)), transfer(2, 5000)).body.matched_rules, ["OK"]);
});

test("facts keep pre-event values after the debit (balance fact is the balance before the event)", () => {
  const rs = [rule("B", 1, { all: [{ fact: "account.balance", op: "gte", value: 0n }] }, "APPROVE", "NONE")];
  const r = run(newSession(CFG(), live(rs)), transfer(2, 40000));
  assert.deepEqual([r.body.facts["account.balance"], r.body.balance_after], [100000n, 60000n]);
});

test("Night 0 seq 6 end to end through compiled text rules", () => {
  const R03 = "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.";
  const R02 = "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.";
  const start = startSession(ev(1, "SESSION_START", { config: { hold_capacity_per_hour: 5n, accounts: [{ account_id: "A-113", customer_id: "C-113", balance: 80000n }], rules: { version: "R-2", default: DEFAULT, rules: [textRule("R-ATO-03", R03, 20), textRule("R-ATO-02", R02, 10)] } } }));
  assert.equal(start.status, 200);
  const cust = { id: "C-113" };
  let s = start.state;
  s = run(s, ev(2, "LOGIN", { ts: "2026-12-10T22:40:00+06:00", customer: cust, device_id: "D", success: false })).state;
  s = run(s, ev(3, "LOGIN", { ts: "2026-12-10T23:03:00+06:00", customer: cust, device_id: "D", success: false })).state;
  s = run(s, ev(4, "SIM_SWAP", { ts: "2026-12-10T23:05:00+06:00", customer: cust })).state;
  const r = run(s, transfer(6, 15000, { ts: "2026-12-10T23:20:00+06:00", account_id: "A-113", customer: cust, counterparty: { account_id: "X-771", first_seen: null } }));
  assert.deepEqual([r.body.decision, r.body.reason_codes, r.body.matched_rules, r.body.actions, r.body.balance_after], ["HOLD", ["ACCOUNT_TAKEOVER"], ["R-ATO-03"], [], 65000n]);
  assert.deepEqual(r.body.facts, { "f.mins_since_sim_swap": 15n, "counterparty.is_new": true, "f.out_count_10m": 0n, "f.failed_logins_45m": 2n });
  assert.deepEqual(checkResponse(r.body, { money: true }), []);
  assert.equal(stringifyJson({ ...r.body, explanation: "x" }), `{"decision":"HOLD","reason_codes":["ACCOUNT_TAKEOVER"],"matched_rules":["R-ATO-03"],"actions":[],"balance_after":65000,"facts":${stringifyJson(r.body.facts)},"explanation":"x"}`);
});

// ---- response schema, separate from the internal structures ----
test("schema: every emitted response validates; bad shapes are caught", () => {
  const bodies = [
    [run(session(), salary(2, 1)).body, true], [run(session(), transfer(2, 1), HOLD).body, true], [run(session(), transfer(2, 1), DECLINE_FREEZE).body, true],
    [run(session(0n), transfer(2, 1), HOLD).body, true], [run(session(), transfer(2, 10 ** 9)).body, true], [run(session(), ev(2, "LOGIN")).body, false],
  ];
  for (const [b, money] of bodies) assert.deepEqual(checkResponse(b, { money }), [], show(b));
  const ok = run(session(), transfer(2, 1), APPROVE).body;
  assert.ok(checkResponse({ ...ok, decision: "ALLOW" }, { money: true }).length);
  assert.ok(checkResponse({ ...ok, reason_codes: ["BANANA"] }, { money: true }).length);
  assert.ok(checkResponse({ ...ok, actions: [{ type: "FREEZE" }] }, { money: true }).length);
  assert.ok(checkResponse({ ...ok, actions: [{ type: "FREEZE", account_id: "A" }, { type: "FREEZE", account_id: "B" }] }, { money: true }).length);
  assert.ok(checkResponse({ ...ok, facts: { "event.amount": 1n } }, { money: true }).length);
  assert.ok(checkResponse({ decision: "ACK", reason_codes: ["NONE"], matched_rules: [], actions: [], balance_after: 5n }).length);
  assert.ok(checkResponse({ ...ok, explanation: "" }, { money: true }).length);
});

test("exact JSON of a salary credit", () => {
  const b = run(session(), salary(2, 700)).body;
  assert.equal(stringifyJson({ ...b, explanation: "x" }), '{"decision":"APPROVE","reason_codes":["NONE"],"matched_rules":[],"actions":[],"balance_after":100700,"facts":{},"explanation":"x"}');
});

test("organizer policy + capacity override: HOLD winner over APPROVE; override gives only HOLD_CAPACITY_EXCEEDED and keeps all matched ids", () => {
  const rs = [rule("R1", 1, ALWAYS, "APPROVE", "NONE"), rule("R2", 2, ALWAYS, "HOLD", "MULE_ACTIVITY")];
  const open = run(newSession(CFG(1n), live(rs)), transfer(2, 100));
  assert.deepEqual([open.body.decision, open.body.reason_codes, open.body.matched_rules], ["HOLD", ["MULE_ACTIVITY"], ["R1", "R2"]]);
  const full = run(newSession(CFG(0n), live(rs)), transfer(2, 100));
  assert.deepEqual([full.body.decision, full.body.reason_codes, full.body.matched_rules, full.body.balance_after], ["APPROVE", ["HOLD_CAPACITY_EXCEEDED"], ["R1", "R2"], 99900n]);
});
