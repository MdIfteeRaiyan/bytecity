// Manual-AST tests for src/rules.js. No compiler involved: every ruleset is hand-written.
import test from "node:test";
import assert from "node:assert/strict";
import { prepareRuleset, runRules, aggregate, compareRules, compareCodePoints, validateCondition, RuleError } from "../src/rules.js";
import { evalLeaf } from "../src/conditions.js";

const leaf = (fact, op, value) => (value === undefined ? { fact, op } : { fact, op, value });
const rule = (id, priority, when, decision = "HOLD", reason = "MULE_ACTIVITY", o = {}) => ({
  id, priority, enabled: o.enabled ?? true, when, then: { decision, reason, freeze: o.freeze ?? false }, stop: o.stop ?? false,
});
const ALWAYS = { all: [] };
const NEVER = { any: [] };
const DEFAULT = { decision: "APPROVE", reason: "NONE" };
const ruleset = (...rules) => ({ default: DEFAULT, rules });
const EVENT = { type: "TRANSFER", ts: "2026-12-10T10:00:00+06:00", account_id: "A-1", amount: 15000n, memo: "Rent", geo: "Dhaka", success: true, customer: { id: "C-1" }, counterparty: { account_id: "X-9", first_seen: null } };
const state = { history: [], balances: new Map([["A-1", 80000n]]), confirmedFraud: new Set() };
const run = (rs, event = EVENT) => runRules(prepareRuleset(rs), event, state);

test("rules run in numeric priority order, then id by code point, not JS string order", () => {
  const ids = (rules) => [...rules].sort(compareRules).map((r) => r.id);
  const mk = (id, p) => rule(id, p, ALWAYS);
  assert.deepEqual(ids([mk("a", 100), mk("b", 9), mk("c", 10)]), ["b", "c", "a"]); // "100" < "9" as strings
  assert.deepEqual(ids([mk("a", 5n), mk("b", -3), mk("c", 2n ** 70n), mk("d", 2n ** 70n - 1n)]), ["b", "a", "d", "c"]);
  assert.deepEqual(ids([mk("b", 1), mk("a", 1), mk("B", 1)]), ["B", "a", "b"]);
  // U+FF5E (BMP) vs U+1F600 (astral): UTF-16 units say the emoji is smaller, code points say FF5E is.
  const wide = "R-～", emoji = "R-\u{1F600}";
  assert.deepEqual([wide, emoji].sort(), [emoji, wide]); // JS default order disagrees with code points
  assert.deepEqual(ids([mk(emoji, 1), mk(wide, 1)]), [wide, emoji]);
  assert.equal(compareCodePoints("ab", "abc"), -1);
  assert.equal(compareCodePoints("abc", "abc"), 0);
  const out = run(ruleset(mk(emoji, 1), mk(wide, 1)));
  assert.deepEqual(out.matched_rules, [wide, emoji]);
});

test("matched rule ids keep evaluation order; disabled rules are skipped completely", () => {
  const out = run(ruleset(rule("R3", 30, ALWAYS), rule("R1", 10, ALWAYS), rule("RX", 15, ALWAYS, "DECLINE", "CARD_TESTING", { enabled: false }), rule("R2", 20, NEVER)));
  assert.deepEqual(out.matched_rules, ["R1", "R3"]);
  assert.equal(out.decision, "HOLD");
});

test("stop: a matched stop ends evaluation; a stop rule that misses does nothing", () => {
  const stopHit = run(ruleset(rule("R1", 1, ALWAYS, "HOLD", "A", { stop: true }), rule("R2", 2, ALWAYS, "DECLINE", "B")));
  assert.deepEqual(stopHit.matched_rules, ["R1"]);
  assert.equal(stopHit.decision, "HOLD");
  const stopMiss = run(ruleset(rule("R1", 1, NEVER, "HOLD", "A", { stop: true }), rule("R2", 2, ALWAYS, "DECLINE", "B")));
  assert.deepEqual(stopMiss.matched_rules, ["R2"]);
  const stopsLater = run(ruleset(rule("R1", 1, ALWAYS, "HOLD", "A"), rule("R2", 2, ALWAYS, "HOLD", "B", { stop: true }), rule("R3", 3, ALWAYS, "DECLINE", "C")));
  assert.deepEqual(stopsLater.matched_rules, ["R1", "R2"]);
  assert.deepEqual(stopsLater.reason_codes, ["A", "B"]);
});

test("default applies only when nothing matched", () => {
  const d = { decision: "HOLD", reason: "MULE_ACTIVITY" };
  assert.deepEqual(runRules(prepareRuleset({ default: d, rules: [] }), EVENT, state), { decision: "HOLD", reason_codes: ["MULE_ACTIVITY"], freeze: false, matched_rules: [], facts: {} });
  const none = runRules(prepareRuleset({ default: d, rules: [rule("R1", 1, NEVER, "DECLINE", "X")] }), EVENT, state);
  assert.equal(none.decision, "HOLD");
  const matched = runRules(prepareRuleset({ default: d, rules: [rule("R1", 1, ALWAYS, "APPROVE", "NONE")] }), EVENT, state);
  assert.deepEqual([matched.decision, matched.reason_codes], ["APPROVE", ["NONE"]]); // a matching APPROVE rule beats a HOLD default
});

test("aggregate policy (organizer-confirmed): strongest decision wins; reasons only from matched rules with that decision", () => {
  const m = (decision, reason, freeze = false) => ({ id: reason, then: { decision, reason, freeze } });
  const pick = (...ms) => aggregate(ms, DEFAULT);
  assert.equal(pick(m("APPROVE", "A"), m("HOLD", "B")).decision, "HOLD");
  assert.equal(pick(m("HOLD", "B"), m("DECLINE", "C")).decision, "DECLINE");
  assert.equal(pick(m("DECLINE", "C"), m("HOLD", "B"), m("APPROVE", "A")).decision, "DECLINE");
  assert.deepEqual(pick(m("HOLD", "B"), m("DECLINE", "C"), m("HOLD", "B")).reason_codes, ["C"]); // only the winner's reasons
  assert.deepEqual(pick(m("DECLINE", "C"), m("DECLINE", "D"), m("DECLINE", "C")).reason_codes, ["C", "D"]); // evaluation order, repeats collapse
  assert.deepEqual(pick(m("APPROVE", "NONE"), m("HOLD", "B")).reason_codes, ["B"]); // NONE only when nothing to report
  assert.deepEqual(pick(m("APPROVE", "NONE")).reason_codes, ["NONE"]);
  assert.equal(pick(m("DECLINE", "C", true), m("HOLD", "B")).freeze, true);
  assert.equal(pick(m("DECLINE", "C", false), m("HOLD", "B", true)).freeze, false); // freeze only counts on a DECLINE rule
  assert.equal(pick(m("HOLD", "B", true)).freeze, false);
  assert.equal(pick(m("DECLINE", "C", false), m("DECLINE", "D", true)).freeze, true);
});

test("a conflicting-match ruleset flows through the policy end to end", () => {
  const out = run(ruleset(rule("R1", 1, ALWAYS, "HOLD", "MULE_ACTIVITY"), rule("R2", 2, ALWAYS, "DECLINE", "ACCOUNT_TAKEOVER", { freeze: true }), rule("R3", 3, ALWAYS, "HOLD", "MULE_ACTIVITY")));
  assert.deepEqual([out.decision, out.reason_codes, out.matched_rules, out.freeze], ["DECLINE", ["ACCOUNT_TAKEOVER"], ["R1", "R2", "R3"], true]);
});

test("rule selection ignores ledger concerns: balance only matters as a fact", () => {
  const out = run(ruleset(rule("R1", 1, leaf("account.balance", "gte", 90000n), "DECLINE", "X")));
  assert.deepEqual(out.matched_rules, []); // 80000 pre-event; no INSUFFICIENT_FUNDS logic in here
  assert.equal(out.facts["account.balance"], 80000n);
});

// ---- operators, strict types ----
const L = (fact, op, value) => evalLeaf(fact, op, value);

test("eq/neq need the same JSON type; booleans and integers never mix", () => {
  assert.equal(L(5n, "eq", 5n), true);
  assert.equal(L(5n, "eq", "5"), false);
  assert.equal(L(1n, "eq", true), false);
  assert.equal(L(true, "eq", 1n), false);
  assert.equal(L(0n, "eq", false), false);
  assert.equal(L("a", "eq", "a"), true);
  assert.equal(L(true, "eq", true), true);
  assert.equal(L(5n, "neq", 6n), true);
  assert.equal(L(5n, "neq", 5n), false);
  assert.equal(L(5n, "neq", "6"), false); // different type: neq is NOT true
  assert.equal(L(1n, "neq", true), false);
  assert.equal(L(true, "neq", false), true);
  assert.equal(L("x", "neq", null), false);
});

test("gt/gte/lt/lte are integer-only and exact beyond 2^53", () => {
  const big = 2n ** 70n;
  for (const [op, a, b, want] of [["gt", 5n, 4n, true], ["gt", 5n, 5n, false], ["gte", 5n, 5n, true], ["lt", 4n, 5n, true], ["lt", 5n, 5n, false], ["lte", 5n, 5n, true], ["lte", 6n, 5n, false],
    ["gt", big + 1n, big, true], ["lt", big, big + 1n, true], ["gte", 2n ** 32n, 2n ** 32n - 1n, true], ["gt", -1n, -2n, true]]) assert.equal(L(a, op, b), want, `${a} ${op} ${b}`);
  for (const op of ["gt", "gte", "lt", "lte"]) {
    for (const [a, b] of [["5", 4n], [5n, "4"], [true, 0n], [5n, false], [1.5, 1n], [5n, 1.5], ["b", "a"]]) assert.equal(L(a, op, b), false, `${String(a)} ${op} ${String(b)}`);
  }
});

test("in/not_in: same-type elements, mixed lists allowed, empty list rules", () => {
  assert.equal(L("a", "in", ["b", "a"]), true);
  assert.equal(L(5n, "in", ["5", 5n]), true); // mixed list; the integer element matches
  assert.equal(L(5n, "in", ["5", true]), false);
  assert.equal(L(1n, "in", [true]), false);
  assert.equal(L(true, "in", [1n, true]), true);
  assert.equal(L("a", "in", []), false);
  assert.equal(L("a", "not_in", []), true);
  assert.equal(L(5n, "not_in", ["5", true, null]), true);
  assert.equal(L(5n, "not_in", ["5", 5n]), false);
  assert.equal(L(1n, "not_in", [true]), true);
  assert.equal(L("a", "in", "a"), false); // value must be a list
  assert.equal(L("a", "not_in", "b"), false);
});

test("contains_any: NFC + lowercase on both sides, no trim, empty-string matches, empty list false", () => {
  assert.equal(L("Cash OUT now", "contains_any", ["out"]), true);
  assert.equal(L("café", "contains_any", ["café"]), true); // NFC composed vs decomposed
  assert.equal(L("café", "contains_any", ["CAFÉ"]), true);
  assert.equal(L("cafe", "contains_any", ["café"]), false);
  assert.equal(L("a b", "contains_any", ["a  b"]), false);
  assert.equal(L(" gift ", "contains_any", ["gift"]), true); // substring, input not trimmed
  assert.equal(L("gift", "contains_any", [" gift"]), false); // needle not trimmed
  assert.equal(L("anything", "contains_any", [""]), true);
  assert.equal(L("", "contains_any", [""]), true);
  assert.equal(L("anything", "contains_any", []), false);
  assert.equal(L(5n, "contains_any", ["5"]), false);
  assert.equal(L(true, "contains_any", ["true"]), false);
});

test("missing fact is false for every operator except is_missing", () => {
  for (const op of ["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains_any"]) {
    assert.equal(L(null, op, op.includes("in") || op === "contains_any" ? [] : 1n), false, op);
  }
  assert.equal(L(null, "is_missing"), true);
  assert.equal(L(undefined, "is_missing"), true);
  for (const present of [0n, false, "", "x", 1.5]) assert.equal(L(present, "is_missing"), false);
});

const cond = (c, event = EVENT) => run(ruleset(rule("R", 1, c)), event).matched_rules.length === 1;

test("all/any/not: empty groups, nesting, outer not inverts a missing-fact false", () => {
  assert.equal(cond({ all: [] }), true);
  assert.equal(cond({ any: [] }), false);
  assert.equal(cond({ not: { all: [] } }), false);
  assert.equal(cond({ not: { any: [] } }), true);
  assert.equal(cond({ not: leaf("event.nope", "eq", 1n) }), true); // missing -> false -> not -> true
  assert.equal(cond({ not: leaf("event.nope", "is_missing") }), false);
  assert.equal(cond({ not: leaf("event.amount", "gt", 100n) }), false);
  assert.equal(cond({ not: { not: leaf("event.amount", "gt", 100n) } }), true);
  assert.equal(cond({ all: [leaf("event.amount", "gte", 15000n), { any: [leaf("event.memo", "eq", "nope"), { not: leaf("event.geo", "eq", "Rajshahi") }] }] }), true);
  assert.equal(cond({ all: [leaf("event.amount", "gte", 15000n), { any: [leaf("event.memo", "eq", "nope"), leaf("event.geo", "eq", "Rajshahi")] }] }), false);
  assert.equal(cond({ any: [{ all: [] }, leaf("event.nope", "eq", 1n)] }), true);
  assert.equal(cond({ not: { all: [leaf("event.amount", "eq", 15000n), leaf("event.success", "eq", true)] } }), false);
});

test("exact integer amounts above 32 bits and 2^53 evaluate exactly", () => {
  const e = { ...EVENT, amount: 2n ** 53n + 1n };
  assert.equal(cond(leaf("event.amount", "gt", 2n ** 53n), e), true);
  assert.equal(cond(leaf("event.amount", "eq", 2n ** 53n + 1n), e), true);
  assert.equal(cond(leaf("event.amount", "eq", 2n ** 53n), e), false);
  assert.equal(cond(leaf("event.amount", "gt", 2n ** 32n), { ...EVENT, amount: 2n ** 32n + 1n }), true);
});

test("data-type mismatches fail closed instead of coercing", () => {
  assert.equal(cond(leaf("event.amount", "eq", "15000")), false);
  assert.equal(cond(leaf("event.success", "eq", 1n)), false);
  assert.equal(cond(leaf("event.memo", "gt", 1n)), false);
  assert.equal(cond(leaf("event.success", "contains_any", ["true"])), false);
  assert.equal(cond(leaf("event.amount", "neq", "x")), false);
  assert.equal(cond(leaf("event.amount", "gt", 1.5)), false);
});

test("unknown keywords resolve as missing and appear as null in facts", () => {
  const out = run(ruleset(rule("R1", 1, leaf("f.risk_score", "is_missing"), "HOLD", "X"), rule("R2", 2, leaf("f.out_count_5m", "gt", 0n), "DECLINE", "Y")));
  assert.deepEqual(out.matched_rules, ["R1"]);
  assert.equal(out.facts["f.risk_score"], null);
  assert.equal(out.facts["f.out_count_5m"], null);
});

// ---- facts read-set ----
test("facts: every referenced keyword of every enabled rule, even after stop or short-circuit; never event.*", () => {
  const rs = ruleset(
    rule("R1", 1, { any: [ALWAYS, leaf("f.out_count_10m", "gt", 0n)] }, "DECLINE", "A", { stop: true }), // any short-circuits, rule stops
    rule("R2", 2, { all: [NEVER, leaf("counterparty.is_new", "eq", true), leaf("event.memo", "eq", "x")] }), // all short-circuits
    rule("R3", 3, { not: leaf("txn.hour", "gt", 5n) }), // after the stop
    rule("RD", 4, leaf("f.failed_logins_45m", "gt", 0n), "DECLINE", "B", { enabled: false }), // disabled
  );
  const out = run(rs);
  assert.deepEqual(out.matched_rules, ["R1"]);
  assert.deepEqual(Object.keys(out.facts).sort(), ["counterparty.is_new", "f.out_count_10m", "txn.hour"]);
  assert.deepEqual(out.facts, { "f.out_count_10m": 0n, "counterparty.is_new": true, "txn.hour": 10n });
  assert.ok(!("f.failed_logins_45m" in out.facts));
});

test("facts use pre-event ledger balance and history; known-missing values stay null", () => {
  const hist = [{ type: "TRANSFER", ts: "2026-12-10T09:55:00+06:00", account_id: "A-1", amount: 100n }];
  const rs = ruleset(rule("R1", 1, { all: [leaf("account.balance", "eq", 80000n), leaf("f.out_count_10m", "eq", 1n), leaf("counterparty.first_seen_days", "is_missing"), leaf("f.last_memo", "is_missing")] }));
  const out = runRules(prepareRuleset(rs), EVENT, { ...state, history: hist });
  assert.deepEqual(out.matched_rules, ["R1"]);
  assert.deepEqual(out.facts, { "account.balance": 80000n, "f.out_count_10m": 1n, "counterparty.first_seen_days": null, "f.last_memo": null });
});

test("duplicate facts across rules are reported once", () => {
  const out = run(ruleset(rule("R1", 1, leaf("txn.hour", "gt", 1n)), rule("R2", 2, leaf("txn.hour", "lt", 99n))));
  assert.deepEqual(Object.keys(out.facts), ["txn.hour"]);
});

// ---- AST safety ----
test("validation: only allowlisted AST shapes, operators and depth", () => {
  const bad = [
    null, [], "x", 5, {}, { fact: "f.a" }, { fact: "f.a", op: "eq" }, { fact: "f.a", op: "like", value: 1n }, { fact: 3, op: "eq", value: 1n },
    { fact: "f.a", op: "eq", value: 1n, extra: 1 }, { all: [], any: [] }, { all: {} }, { any: "x" }, { not: [] }, { not: {} }, { all: [null] },
    JSON.parse('{"__proto__":{"fact":"a","op":"eq","value":1}}'), Object.create({ fact: "a", op: "is_missing" }),
    { code: "process.exit()" }, { eval: "1" },
  ];
  for (const c of bad) assert.throws(() => validateCondition(c), RuleError, JSON.stringify(c, (_, v) => (typeof v === "bigint" ? `${v}n` : v)));
  assert.doesNotThrow(() => validateCondition(leaf("f.a", "is_missing")));
  assert.doesNotThrow(() => validateCondition({ all: [{ any: [{ not: leaf("f.a", "in", [1n, "x", true]) }] }] }));
  let deep = leaf("f.a", "is_missing");
  for (let i = 0; i < 40; i++) deep = { not: deep };
  assert.throws(() => validateCondition(deep), /too deep/);
  let ok = leaf("f.a", "is_missing");
  for (let i = 0; i < 5; i++) ok = { not: ok };
  assert.doesNotThrow(() => validateCondition(ok));
});

test("validation: rule and ruleset fields", () => {
  const good = rule("R1", 1, ALWAYS);
  const cases = [
    { ...good, id: 1 }, { ...good, priority: 1.5 }, { ...good, priority: "1" }, { ...good, enabled: "yes" }, { ...good, stop: 0 },
    { ...good, then: { decision: "ALLOW", reason: "X", freeze: false } }, { ...good, then: { decision: "HOLD", reason: 1, freeze: false } },
    { ...good, then: { decision: "HOLD", reason: "X" } }, { ...good, when: { fact: "f.a", op: "nope", value: 1n } }, null,
  ];
  for (const r of cases) assert.throws(() => prepareRuleset(ruleset(r)), RuleError);
  assert.throws(() => prepareRuleset(ruleset(good, good)), /duplicate/);
  assert.throws(() => prepareRuleset({ default: { decision: "ACK", reason: "NONE" }, rules: [] }), RuleError);
  assert.throws(() => prepareRuleset({ default: DEFAULT }), RuleError);
  assert.throws(() => prepareRuleset(null), RuleError);
  assert.doesNotThrow(() => prepareRuleset(ruleset(good, rule("R2", 2n, ALWAYS, "HOLD", "X", { enabled: false }))));
});

test("no reason family depends on rule id or memo text", () => {
  const a = run(ruleset(rule("R-ATO-01", 1, ALWAYS, "HOLD", "CARD_TESTING")), { ...EVENT, memo: "ACCOUNT_TAKEOVER" });
  assert.deepEqual([a.decision, a.reason_codes], ["HOLD", ["CARD_TESTING"]]);
});

test("organizer policy: only the winning decision's reasons are reported, every matched id is kept", () => {
  const A = rule("R1", 1, ALWAYS, "APPROVE", "NONE");
  const H = rule("R2", 2, ALWAYS, "HOLD", "MULE_ACTIVITY");
  const D = rule("R3", 3, ALWAYS, "DECLINE", "ACCOUNT_TAKEOVER");
  const D2 = rule("R4", 4, ALWAYS, "DECLINE", "CARD_TESTING");
  const out = (...rs) => { const o = run(ruleset(...rs)); return [o.decision, o.reason_codes, o.matched_rules]; };
  assert.deepEqual(out(A, H, D), ["DECLINE", ["ACCOUNT_TAKEOVER"], ["R1", "R2", "R3"]]);
  assert.deepEqual(out(A, H, D, D2), ["DECLINE", ["ACCOUNT_TAKEOVER", "CARD_TESTING"], ["R1", "R2", "R3", "R4"]]); // evaluation order
  assert.deepEqual(out(D, D2), ["DECLINE", ["ACCOUNT_TAKEOVER", "CARD_TESTING"], ["R3", "R4"]]);
  assert.deepEqual(out(A, H), ["HOLD", ["MULE_ACTIVITY"], ["R1", "R2"]]); // HOLD beats APPROVE
  const stopHold = rule("R2", 2, ALWAYS, "HOLD", "MULE_ACTIVITY", { stop: true });
  assert.deepEqual(out(stopHold, D), ["HOLD", ["MULE_ACTIVITY"], ["R2"]]); // the stricter rule after a stop is never evaluated
});
