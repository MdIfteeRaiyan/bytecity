// Ruleset compiler (Rule Language §1.8, master §6B). English -> validated AST, once per start/update.
// Deterministic only: no model fallback exists in this build, so nothing here can reach the network.
import { parseRule, nestingDepth, MAX_NESTING, UNKNOWN_FACT, ParseError } from "./parser.js";
import { tokenize } from "./lexer.js";
import { defaultResolver } from "./resolver.js";
import { validateCondition, prepareRuleset, DECISIONS, RuleError } from "./rules.js";

export const COMPILER_VERSION = "1";
export const FRAUD_REASONS = Object.freeze(["ACCOUNT_TAKEOVER", "MULE_ACTIVITY", "SOCIAL_ENGINEERING_SCAM", "CARD_TESTING", "DORMANT_REACTIVATION", "NONE"]);
const ENUM_VALUES = new Set(["STUDENT", "SALARIED", "BUSINESS", "ELDERLY", "EXPAT_FAMILY", "GENERAL", "18-25", "26-35", "36-45", "46-59", "60+", "NPSB", "BEFTN", "RTGS", "INTERNAL", "ONLINE", "POS", "FRAUD", "LEGIT",
  "LOGIN", "DEVICE_CHANGE", "SIM_SWAP", "PASSWORD_RESET", "BENEFICIARY_ADD", "TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY", "SALARY_CREDIT", "REMITTANCE_IN", "ANALYST_VERDICT"]);

export const defaultCache = new Map(); // key: compiler version + exact text; value: frozen { when, then, stop }

const fail = (code, message, id = null, kind = "syntax") => ({ id, code, message, kind });

function leaves(node, out = []) {
  if (node.not) leaves(node.not, out);
  else if (node.all || node.any) for (const c of node.all ?? node.any) leaves(c, out);
  else out.push(node);
  return out;
}

// Source-token check: every number and quoted value in the AST is in the text, and every number in the text is
// accounted for (value, window in the keyword name, or digits of an enum value). Skipped for unknown keywords,
// whose windows are not part of any keyword name.
export function sanityCheck(text, when) {
  const all = leaves(when);
  const plain = text.replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  const ints = new Set();
  const strings = [];
  for (const leaf of all) for (const v of Array.isArray(leaf.value) ? leaf.value : [leaf.value]) {
    if (typeof v === "bigint") ints.add(v);
    else if (typeof v === "string") strings.push(v);
  }
  for (const n of ints) if (!new RegExp(`(?<!\\d)${n}(?!\\d)`).test(text)) throw new ParseError("SANITY_NUMBER", `number ${n} is not in the text`);
  for (const s of strings) if (!plain.includes(s) && !ENUM_VALUES.has(s)) throw new ParseError("SANITY_STRING", `value "${s}" is not in the text`);
  if (all.some((l) => l.fact === UNKNOWN_FACT)) return;
  const accounted = new Set([...ints].map(String));
  for (const leaf of all) {
    for (const m of leaf.fact.matchAll(/\d+/g)) accounted.add(m[0]);
    for (const s of strings) for (const m of s.matchAll(/\d+/g)) accounted.add(m[0]);
  }
  for (const tok of tokenize(text)) if (tok.t === "N" && !accounted.has(tok.value.toString())) throw new ParseError("SANITY_UNUSED_NUMBER", `number ${tok.lexeme} in the text is not used`);
}

function checkCompiled(rule, text) {
  validateCondition(rule.when);
  if (nestingDepth(rule.when) > MAX_NESTING) throw new ParseError("NESTING_TOO_DEEP", `more than ${MAX_NESTING} nested groups`);
  const t = rule.then;
  if (!DECISIONS.includes(t.decision) || !FRAUD_REASONS.includes(t.reason) || typeof t.freeze !== "boolean" || typeof rule.stop !== "boolean") throw new ParseError("BAD_OUTCOME", "outcome fields are invalid");
  if (t.freeze && t.decision !== "DECLINE") throw new ParseError("FREEZE_ON_NON_DECLINE", "freeze only goes with decline");
  sanityCheck(text, rule.when);
}

function compileRule(rule, resolver, cache) {
  const key = `${COMPILER_VERSION}\u0000${rule.text}`;
  const hit = cache.get(key);
  if (hit) return { ast: hit, cached: true };
  const res = parseRule(rule, resolver);
  if (!res.ok) throw new ParseError(res.error.code, res.error.message, res.error.kind);
  checkCompiled(res.rule, rule.text);
  const ast = Object.freeze({ when: res.rule.when, then: res.rule.then, stop: res.rule.stop });
  cache.set(key, ast);
  return { ast, cached: false };
}

const validDefault = (d) => d && typeof d === "object" && DECISIONS.includes(d.decision) && FRAUD_REASONS.includes(d.reason) ? { decision: d.decision, reason: d.reason } : null;

// Returns { ok:true, prepared, rules, stats } or { ok:false, code:"COMPILATION_FAILED", failures:[...] }.
export function compileRuleset(ruleset, { resolver = defaultResolver, cache = defaultCache } = {}) {
  const failures = [];
  const dflt = validDefault(ruleset?.default);
  if (!ruleset || typeof ruleset !== "object" || !Array.isArray(ruleset.rules) || !dflt) {
    return { ok: false, code: "COMPILATION_FAILED", failures: [fail("BAD_RULESET", "ruleset envelope is malformed")] };
  }
  const rules = [];
  const ids = new Set();
  const stats = { enabled: 0, disabled: 0, cached: 0 };
  for (const r of ruleset.rules) {
    if (!r || typeof r !== "object" || typeof r.id !== "string" || typeof r.enabled !== "boolean") { failures.push(fail("BAD_RULE", "rule metadata is malformed", r?.id ?? null)); continue; }
    if (!r.enabled) { stats.disabled++; continue; } // skipped completely: not parsed, not checked
    if (ids.has(r.id)) { failures.push(fail("DUPLICATE_ID", "rule id repeated", r.id)); continue; }
    ids.add(r.id);
    if (typeof r.priority !== "bigint" && !Number.isSafeInteger(r.priority)) { failures.push(fail("BAD_PRIORITY", "priority must be an integer", r.id)); continue; }
    try {
      const { ast, cached } = compileRule(r, resolver, cache);
      stats.enabled++;
      if (cached) stats.cached++;
      rules.push({ id: r.id, priority: r.priority, enabled: true, when: ast.when, then: ast.then, stop: ast.stop });
    } catch (e) {
      if (!(e instanceof ParseError || e instanceof RuleError)) throw e;
      failures.push(fail(e.code ?? "RULE_ERROR", e.message, r.id, e.kind ?? "syntax"));
    }
  }
  if (failures.length) return { ok: false, code: "COMPILATION_FAILED", failures };
  try {
    return { ok: true, prepared: prepareRuleset({ default: dflt, rules }), rules, stats };
  } catch (e) {
    if (!(e instanceof RuleError)) throw e;
    return { ok: false, code: "COMPILATION_FAILED", failures: [fail("RULESET_INVALID", e.message)] };
  }
}

// Ruleset activation (RL §1.8). start: a failed compile leaves a night with the ruleset's default and no rules.
// update: a failed compile keeps `previous`. Either way the 422 is returned for the caller to cache and replay.
export function activateRuleset({ previous = null, ruleset, isStart, compile = compileRuleset }) {
  const res = compile(ruleset);
  if (res.ok) return { live: res.prepared, response: null, result: res };
  const live = isStart ? prepareRuleset({ default: validDefault(ruleset?.default) ?? { decision: "APPROVE", reason: "NONE" }, rules: [] }) : previous;
  return { live, response: { status: 422, body: { error: "COMPILATION_FAILED" } }, result: res };
}
