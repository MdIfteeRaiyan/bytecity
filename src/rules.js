// Rule runtime (Rule Language §1.1–1.6, Problem Statement §10.2 step 4).
// Runs structured ASTs only: never evals compiler output, never reads rule ids or memos for meaning.
// Ledger overrides (frozen, funds, hold capacity) and the final freeze action live outside this file.
import { readFact } from "./features.js";
import { evaluate, referencedFacts } from "./conditions.js";

export const DECISIONS = Object.freeze(["APPROVE", "HOLD", "DECLINE"]);
export const OPERATORS = Object.freeze(["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains_any", "is_missing"]);
export const MAX_CONDITION_DEPTH = 32; // spec promises <= 5; the cap only bounds recursion on hostile ASTs

const SEVERITY = { APPROVE: 0, HOLD: 1, DECLINE: 2 };
const isPlain = (x) => x !== null && typeof x === "object" && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype;
const keysOf = (o) => Object.keys(o).sort().join(",");

export class RuleError extends Error {}

// ---- AST validation: allowlisted shapes only ----
export function validateCondition(cond, depth = 1) {
  if (depth > MAX_CONDITION_DEPTH) throw new RuleError("condition nested too deep");
  if (!isPlain(cond)) throw new RuleError("condition must be an object");
  const shape = keysOf(cond);
  if (shape === "all" || shape === "any") {
    if (!Array.isArray(cond[shape])) throw new RuleError(`${shape} must be an array`);
    for (const child of cond[shape]) validateCondition(child, depth + 1);
  } else if (shape === "not") {
    validateCondition(cond.not, depth + 1);
  } else if (shape === "fact,op,value" || shape === "fact,op") {
    if (typeof cond.fact !== "string") throw new RuleError("fact must be a string");
    if (!OPERATORS.includes(cond.op)) throw new RuleError(`unknown operator ${String(cond.op)}`);
    if (shape === "fact,op" && cond.op !== "is_missing") throw new RuleError("value required");
  } else {
    throw new RuleError(`unrecognised condition shape: ${shape}`);
  }
}

const toBigInt = (p) => {
  if (typeof p === "bigint") return p;
  if (Number.isSafeInteger(p)) return BigInt(p);
  throw new RuleError("priority must be an integer");
};

function validateRule(rule) {
  if (!isPlain(rule)) throw new RuleError("rule must be an object");
  if (typeof rule.id !== "string") throw new RuleError("rule id must be a string");
  if (typeof rule.enabled !== "boolean" || typeof rule.stop !== "boolean") throw new RuleError("enabled and stop must be booleans");
  toBigInt(rule.priority);
  validateCondition(rule.when);
  const t = rule.then;
  if (!isPlain(t) || !DECISIONS.includes(t.decision) || typeof t.reason !== "string" || typeof t.freeze !== "boolean") {
    throw new RuleError("then must be {decision, reason, freeze}");
  }
}

// Priority numeric ascending, then id by Unicode code point (JS default string order compares UTF-16 units).
export function compareCodePoints(a, b) {
  const x = Array.from(a, (c) => c.codePointAt(0));
  const y = Array.from(b, (c) => c.codePointAt(0));
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return Math.sign(x.length - y.length);
}
export function compareRules(a, b) {
  const pa = toBigInt(a.priority), pb = toBigInt(b.priority);
  return pa < pb ? -1 : pa > pb ? 1 : compareCodePoints(a.id, b.id);
}

// Validate once per ruleset; reuse for every event.
export function prepareRuleset(ruleset) {
  const d = ruleset?.default;
  if (!isPlain(d) || !DECISIONS.includes(d.decision) || typeof d.reason !== "string") throw new RuleError("default must be {decision, reason}");
  if (!Array.isArray(ruleset.rules)) throw new RuleError("rules must be an array");
  const ids = new Set();
  for (const r of ruleset.rules) {
    validateRule(r);
    if (ids.has(r.id)) throw new RuleError(`duplicate rule id ${r.id}`);
    ids.add(r.id);
  }
  const order = ruleset.rules.filter((r) => r.enabled).sort(compareRules);
  const readSet = new Set(order.flatMap((r) => [...referencedFacts(r.when)]));
  return Object.freeze({ default: d, order, readSet: [...readSet].sort() });
}

// Organizer-confirmed policy: the strongest decision among the matched rules wins (DECLINE > HOLD > APPROVE).
// Reason codes come only from matched rules with that same decision, distinct, in evaluation order, with NONE
// dropped when a real code exists. Every matched id still goes to matched_rules (done by the caller).
// Default applies only when nothing matched. Freeze = any matched DECLINE rule with freeze.
export function aggregate(matched, dflt) {
  if (matched.length === 0) return { decision: dflt.decision, reason_codes: [dflt.reason], freeze: false };
  const decision = matched.reduce((best, m) => (SEVERITY[m.then.decision] > SEVERITY[best] ? m.then.decision : best), "APPROVE");
  const reasons = [...new Set(matched.filter((m) => m.then.decision === decision).map((m) => m.then.reason))];
  const real = reasons.filter((r) => r !== "NONE");
  return {
    decision,
    reason_codes: real.length ? real : ["NONE"],
    freeze: matched.some((m) => m.then.decision === "DECLINE" && m.then.freeze),
  };
}

// state = { history (pre-event, seq order), balances: Map<string,bigint> (pre-event), confirmedFraud: Set }
export function runRules(prepared, event, state) {
  const cache = new Map();
  const read = (name) => {
    if (!cache.has(name)) cache.set(name, readFact(name, event, state.history, state.balances, state.confirmedFraud));
    return cache.get(name);
  };
  // Whole read-set first: rules after a stop and short-circuited groups still report their facts.
  const facts = {};
  for (const name of prepared.readSet) {
    const v = read(name);
    if (!name.startsWith("event.")) facts[name] = v;
  }
  const matched = [];
  for (const rule of prepared.order) {
    if (!evaluate(rule.when, read)) continue;
    matched.push(rule);
    if (rule.stop) break;
  }
  const outcome = aggregate(matched, prepared.default);
  return { ...outcome, matched_rules: matched.map((r) => r.id), facts };
}
