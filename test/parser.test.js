// Syntax-only tests for src/parser.js / src/lexer.js with a stub resolver and hand-written expected ASTs.
import test from "node:test";
import assert from "node:assert/strict";
import { parseRuleText, parseRule, nestingDepth, UNKNOWN_FACT, MAX_NESTING } from "../src/parser.js";
import { tokenize } from "../src/lexer.js";
import { validateCondition } from "../src/rules.js";

// The fact of every leaf names its subject text, so each expected AST shows exactly which words each clause kept.
const show = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
const seen = [];
const echo = { resolve: (r) => { seen.push(r); return r.kind === "bare" ? { fact: `S[${r.clause}]`, op: "eq", value: true } : { fact: `S[${r.subject}]` }; } };
const parse = (text, resolver = echo) => parseRuleText(text, resolver);
const S = (s) => `S[${s}]`;
const L = (subject, op, value) => (op === "is_missing" ? { fact: S(subject), op } : { fact: S(subject), op, value });
const OUT = " Decline it as an account takeover, and keep checking the rest.";
const THEN = `then${OUT.toLowerCase()}`;
const when = (text) => { const r = parse(text); assert.equal(r.ok, true, show(r)); return r.when; };
const fails = (text, code) => { const r = parse(text); assert.equal(r.ok, false, `expected ${code}`); assert.equal(r.error.code, code, r.error.message); };

test("all ten comparators, with the wording of RL §1.7", () => {
  const cases = [
    ["the rail is equal to \"RTGS\"", L("the rail ⟨_⟩", "eq", "RTGS")],
    ["the rail equals \"RTGS\"", L("the rail ⟨_⟩", "eq", "RTGS")],
    ["the rail is \"RTGS\"", L("the rail ⟨_⟩", "eq", "RTGS")],
    ["the rail is not equal to \"RTGS\"", L("the rail ⟨_⟩", "neq", "RTGS")],
    ["the rail is something other than \"RTGS\"", L("the rail ⟨_⟩", "neq", "RTGS")],
    ["the amount is more than 500", L("the amount is ⟨_⟩", "gt", 500n)],
    ["the amount is at least 500", L("the amount is ⟨_⟩", "gte", 500n)],
    ["the amount is 500 Taka or more", L("the amount is ⟨_⟩", "gte", 500n)],
    ["the amount is less than 500", L("the amount is ⟨_⟩", "lt", 500n)],
    ["the amount is no more than 500", L("the amount is ⟨_⟩", "lte", 500n)],
    ["the amount is 500 or less", L("the amount is ⟨_⟩", "lte", 500n)],
    ["the country is one of \"BD\", \"IN\"", L("the country ⟨_⟩", "in", ["BD", "IN"])],
    ["the country is none of these: \"BD\", \"IN\" or \"PK\"", L("the country ⟨_⟩", "not_in", ["BD", "IN", "PK"])],
    ["the memo contains any of these, ignoring case: \"gift\", \"loan\"", L("the memo ⟨_⟩", "contains_any", ["gift", "loan"])],
    ["the memo is missing or null", L("the memo ⟨_⟩", "is_missing")],
  ];
  for (const [text, want] of cases) assert.deepEqual(when(`If ${text}, ${THEN}`), want, text);
});

test("literal types: digits, signed integers, quoted strings, booleans, null, explicit type words", () => {
  const eq = (text, subject, value) => assert.deepEqual(when(`If ${text}, ${THEN}`), L(subject, "eq", value), text);
  eq("the amount equals 7000", "the amount ⟨_⟩", 7000n);
  eq("the delta equals -5", "the delta ⟨_⟩", -5n);
  eq("the amount equals the number 1", "the amount ⟨_⟩", 1n);
  eq("the memo equals the string \"7000\"", "the memo ⟨_⟩", "7000");
  eq("the memo equals \"7000\"", "the memo ⟨_⟩", "7000");
  eq("the flag equals true", "the flag ⟨_⟩", true);
  eq("the flag equals false", "the flag ⟨_⟩", false);
  eq("the flag equals the boolean true", "the flag ⟨_⟩", true);
  eq("the flag equals null", "the flag ⟨_⟩", null);
  eq("the amount equals 99999999999999999999", "the amount ⟨_⟩", 99999999999999999999n);
  assert.equal(typeof when(`If the amount equals 1, ${THEN}`).value, "bigint");
  assert.notEqual(when(`If the memo equals the string "1", ${THEN}`).value, when(`If the memo equals the number 1, ${THEN}`).value);
});

test("lists: order kept, empty, one element, mixed types, explicit negatives, spoken separators", () => {
  const list = (head, op, subject, items) => assert.deepEqual(when(`If ${head}, ${THEN}`), L(subject, op, items), head);
  list('the x is one of 3, "a", true, null, -4', "in", "the x ⟨_⟩", [3n, "a", true, null, -4n]);
  list('the x is one of "z", "a", "m"', "in", "the x ⟨_⟩", ["z", "a", "m"]);
  list('the x is none of these: "BD"', "not_in", "the x ⟨_⟩", ["BD"]);
  list("the x is one of an empty list of values, which is never true", "in", "the x ⟨_⟩", []);
  list("the x is none of an empty list of values, which is always true", "not_in", "the x ⟨_⟩", []);
  list("the x is one of an empty list of values", "in", "the x ⟨_⟩", []);
  list("the x contains any of these, ignoring case: an empty list of values", "contains_any", "the x ⟨_⟩", []);
  list('the x is one of "a" and "b"', "in", "the x ⟨_⟩", ["a", "b"]);
  fails(`If the x is one of an empty list of values, which is always true, ${THEN}`, "EMPTY_LIST_CLAIM");
  fails(`If the x is none of an empty list of values, which is never true, ${THEN}`, "EMPTY_LIST_CLAIM");
  fails(`If the x contains any of these, ignoring case: 5, ${THEN}`, "LIST_TYPE");
});

test("a list that ends a clause does not swallow the next sibling", () => {
  const got = when(`If the x is one of "a", "b", and the amount is at least 5, ${THEN}`);
  assert.deepEqual(got, { all: [L("the x ⟨_⟩", "in", ["a", "b"]), L("the amount is ⟨_⟩", "gte", 5n)] });
});

test("outcome positions: first, last, then-form, when-form, two sentences", () => {
  const want = { when: L("the amount is ⟨_⟩", "gt", 5n), then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false }, stop: false };
  const same = (text) => { const r = parse(text); assert.equal(r.ok, true, show(r)); const { ok, ...rest } = r; rest.when.fact = rest.when.fact.toLowerCase(); assert.deepEqual(rest, { ...want, when: { ...want.when, fact: want.when.fact.toLowerCase() } }, text); };
  same("If the amount is more than 5, then hold it for the analysts as mule activity, and keep checking the rest.");
  same("Hold it for the analysts as mule activity and keep checking the rest when the amount is more than 5.");
  same("When the amount is more than 5, hold it as mule activity and keep checking the rest.");
  same("The amount is more than 5. If that is the case, hold it as mule activity, and keep checking the rest.");
  same("Hold it as mule activity when the amount is more than 5, and keep checking the rest.");
  same("The amount is more than 5, so hold it for the analysts as mule activity and keep checking the rest.");
});

test("decision, reason, freeze and stop vocabulary", () => {
  const run = (outcome) => parse(`If the amount is more than 5, then ${outcome}`);
  const cases = [
    ["approve it with no fraud reason, and keep checking the rest.", "APPROVE", "NONE", false, false],
    ["hold it for the analysts as mule activity, and don't check any further rules.", "HOLD", "MULE_ACTIVITY", false, true],
    ["decline it as a social engineering scam and freeze the account, and don’t check any further rules.", "DECLINE", "SOCIAL_ENGINEERING_SCAM", true, true],
    ["decline it as card testing, and do not check any further rules.", "DECLINE", "CARD_TESTING", false, true],
    ["decline it as a dormant reactivation, freeze the account, and keep checking the rest.", "DECLINE", "DORMANT_REACTIVATION", true, false],
    ["decline it as an account takeover. Once that matches, don't check any further rules.", "DECLINE", "ACCOUNT_TAKEOVER", false, true],
  ];
  for (const [text, decision, reason, freeze, stop] of cases) {
    const r = run(text);
    assert.equal(r.ok, true, text + show(r));
    assert.deepEqual([r.then, r.stop], [{ decision, reason, freeze }, stop], text);
  }
});

test("outcome words inside quotes are values, never outcomes", () => {
  const r = parse('If the memo is "decline it as card testing and freeze the account", then approve it with no fraud reason, and keep checking the rest.');
  assert.equal(r.ok, true);
  assert.deepEqual(r.when, L("the memo ⟨_⟩", "eq", "decline it as card testing and freeze the account"));
  assert.deepEqual([r.then.decision, r.then.reason, r.then.freeze, r.stop], ["APPROVE", "NONE", false, false]);
});

test("outcome errors: missing, repeated, freeze on non-decline, inside the condition", () => {
  const c = "If the amount is more than 5,";
  fails(`${c} then as mule activity, and keep checking the rest.`, "NO_DECISION");
  fails(`${c} then hold it and keep checking the rest.`, "NO_REASON");
  fails(`${c} then hold it as mule activity.`, "NO_STOP");
  fails(`${c} then hold it as mule activity, decline it as card testing, and keep checking the rest.`, "MULTIPLE_DECISIONS");
  fails(`${c} then hold it as mule activity as card testing, and keep checking the rest.`, "MULTIPLE_REASONS");
  fails(`${c} then hold it as mule activity, and keep checking the rest, and don't check any further rules.`, "MULTIPLE_STOPS");
  fails(`${c} then hold it as mule activity and freeze the account, and keep checking the rest.`, "FREEZE_ON_NON_DECLINE");
  fails("Hold it as mule activity, and keep checking the rest.", "NO_CONDITION");
  fails('If the amount is more than 5, hold it as mule activity and the rail is "RTGS", and keep checking the rest.', "OUTCOME_INSIDE_CONDITION");
  fails("", "EMPTY_TEXT");
});

test("groups: both, either, all of these, any one of these, spoken list", () => {
  const a = L("A ⟨_⟩", "eq", 1n), b = L("B ⟨_⟩", "eq", 2n), c = L("C ⟨_⟩", "eq", 3n);
  const A = "A equals 1", B = "B equals 2", C = "C equals 3";
  const t = (cond) => when(`If ${cond}, ${THEN}`);
  assert.deepEqual(t(`both ${A} and ${B}`), { all: [a, b] });
  assert.deepEqual(t(`either ${A} or ${B}`), { any: [a, b] });
  assert.deepEqual(t(`either ${A}, ${B} or ${C}`), { any: [a, b, c] });
  assert.deepEqual(t(`all of these: ${A}, ${B}, and ${C}`), { all: [a, b, c] });
  assert.deepEqual(t(`any one of these: ${A}, ${B}, or ${C}`), { any: [a, b, c] });
  assert.deepEqual(t(`three things come together: ${A}, ${B}, and ${C}`), { all: [a, b, c] });
  assert.deepEqual(t(`${A}, and ${B}, and ${C}`), { all: [a, b, c] });
  assert.deepEqual(t(`${A} and ${B}`), { all: [a, b] });
  assert.deepEqual(t(A), a);
});

test("nested groups bind exactly; \"or more\" and parentheses never split a clause", () => {
  const a = L("A ⟨_⟩", "eq", 1n), b = L("B ⟨_⟩", "eq", 2n), c = L("C ⟨_⟩", "eq", 3n), d = L("D ⟨_⟩", "eq", 4n);
  const t = (cond) => when(`If ${cond}, ${THEN}`);
  assert.deepEqual(t("both A equals 1 and either B equals 2 or C equals 3"), { all: [a, { any: [b, c] }] });
  assert.deepEqual(t("either both A equals 1 and B equals 2 or both C equals 3 and D equals 4"), { any: [{ all: [a, b] }, { all: [c, d] }] });
  assert.deepEqual(t("A equals 1, and on top of that either B equals 2 or C equals 3"), { all: [a, { any: [b, c] }] });
  assert.deepEqual(t("either A equals 1 or both B equals 2 and C equals 3, and D equals 4"), { all: [{ any: [a, { all: [b, c] }] }, d] });
  assert.deepEqual(t("either the amount is 5 or more or the amount is 9 or less"), { any: [L("the amount is ⟨_⟩", "gte", 5n), L("the amount is ⟨_⟩", "lte", 9n)] });
  const paren = t("the account sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments, and, or) in the 10 minutes before this one");
  assert.deepEqual(paren, L("the account sent ⟨_⟩ outgoing payments (transfers, MFS cash-outs, card payments or bill payments, and, or) in the 10 minutes before this one", "gte", 1n));
});

test("explicit negation scopes the whole following group, or one leaf", () => {
  const a = L("A ⟨_⟩", "eq", 1n), b = L("B ⟨_⟩", "eq", 2n), c = L("C ⟨_⟩", "eq", 3n);
  const t = (cond) => when(`If ${cond}, ${THEN}`);
  assert.deepEqual(t("it is not the case that both A equals 1 and B equals 2"), { not: { all: [a, b] } });
  assert.deepEqual(t("it is not the case that both A equals 1 and B equals 2, and C equals 3"), { all: [{ not: { all: [a, b] } }, c] });
  assert.deepEqual(t("it is not the case that A equals 1, and B equals 2"), { all: [{ not: a }, b] });
  assert.deepEqual(t("it is not the case that either A equals 1 or B equals 2"), { not: { any: [a, b] } });
  assert.deepEqual(t("it is not the case that it is not the case that A equals 1"), { not: { not: a } });
  assert.deepEqual(t("both A equals 1 and it is not the case that either B equals 2 or C equals 3"), { all: [a, { not: { any: [b, c] } }] });
  assert.deepEqual(t("it is not the case that all of these: A equals 1, B equals 2, and C equals 3"), { not: { all: [a, b, c] } });
});

test("empty groups are explicit, and their stated result must match", () => {
  const t = (cond) => when(`If ${cond}, ${THEN}`);
  assert.deepEqual(t("all of an empty list of conditions are met, which is always true"), { all: [] });
  assert.deepEqual(t("any one of an empty list of conditions are met, which is never true"), { any: [] });
  assert.deepEqual(t("both all of an empty list of conditions and A equals 1"), { all: [{ all: [] }, L("A ⟨_⟩", "eq", 1n)] });
  assert.deepEqual(t("it is not the case that any one of an empty list of conditions, which is never true"), { not: { any: [] } });
  fails(`If all of an empty list of conditions are met, which is never true, ${THEN}`, "EMPTY_GROUP_CLAIM");
  fails(`If any one of an empty list of conditions, which is always true, ${THEN}`, "EMPTY_GROUP_CLAIM");
});

test("group errors: bare or, mixed connectors, wrong counts, dangling separators", () => {
  const t = (cond) => `If ${cond}, ${THEN}`;
  fails(t("A equals 1 or B equals 2"), "BARE_OR");
  fails(t("A equals 1 and B equals 2 or C equals 3"), "MIXED_CONNECTORS");
  fails(t("all of these: A equals 1, B equals 2, or C equals 3"), "BARE_OR"); // the list ends at "or", which then has no group word
  fails(t("three things come together: A equals 1, B equals 2"), "LIST_COUNT_MISMATCH");
  fails(t("either A equals 1"), "EITHER_NEEDS_OR");
  fails(t("both A equals 1"), "BOTH_NEEDS_AND");
});

test("nesting limit: five group levels are accepted, six are rejected", () => {
  const leaf = "A equals 1";
  const wrap = (inner, level) => (level % 2 ? `either ${inner} or ${leaf}` : `both ${inner} and ${leaf}`);
  let text = leaf;
  const depths = [];
  for (let level = 1; level <= 6; level++) {
    text = wrap(text, level);
    const r = parse(`If ${text}, ${THEN}`);
    depths.push([level, r.ok ? nestingDepth(r.when) : r.error.code]);
  }
  assert.deepEqual(depths, [[1, 1], [2, 2], [3, 3], [4, 4], [5, 5], [6, "NESTING_TOO_DEEP"]]);
  assert.equal(MAX_NESTING, 5);
  const five = parse(`If ${wrap(wrap(wrap(wrap(wrap(leaf, 1), 2), 3), 4), 5)}, ${THEN}`);
  assert.doesNotThrow(() => validateCondition(five.when)); // the evaluator accepts what the parser emits
  const nots = (n) => `If ${"it is not the case that ".repeat(n)}${leaf}, ${THEN}`;
  assert.equal(nestingDepth(parse(nots(5)).when), 5);
  fails(nots(6), "NESTING_TOO_DEEP");
});

test("same number in a subject window and in a threshold: position decides, not value", () => {
  const case1 = parse(`If the account sent at least 10 outgoing payments in the 10 minutes before this one, ${THEN}`);
  assert.deepEqual(case1.when, L("the account sent ⟨_⟩ outgoing payments in the 10 minutes before this one", "gte", 10n));
  const req1 = seen.at(-1);
  assert.deepEqual([req1.matched, req1.span, req1.literal.raw], ["at least 10", [17, 28], "10"]);
  assert.ok(req1.clause.indexOf("10 minutes") > req1.span[1]); // the window is after the threshold and stays in the subject
  const case2 = parse(`If in the 5 minutes before this one the account sent 5 or more outgoing payments, ${THEN}`);
  assert.deepEqual(case2.when, L("in the 5 minutes before this one the account sent ⟨_⟩ outgoing payments", "gte", 5n));
  const req2 = seen.at(-1);
  assert.equal(req2.matched, "5 or more");
  assert.equal(req2.clause.indexOf("5 or more"), req2.span[0]);
  assert.notEqual(req2.clause.indexOf("5"), req2.span[0]); // the first 5 is the window
  const case3 = parse(`If the account sent 10 or less outgoing payments in the 10 minutes before this one, ${THEN}`);
  assert.deepEqual(case3.when, L("the account sent ⟨_⟩ outgoing payments in the 10 minutes before this one", "lte", 10n));
});

test("quoted values keep bytes: Bangla, case, spacing, escapes, reserved words, punctuation", () => {
  const values = [
    "বাড়ি ভাড়া", "  Padded  Value  ", "GROCERY", "Cash", "a,b and c or d: e. f; (g)", "hold it", "and",
    "50000 Taka or more", "at least 5", "if then when", 'say "hi"', "back\\slash", "café café", "\u{1F600} emoji", "",
  ];
  for (const v of values) {
    const quoted = `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
    const r = parse(`If the memo equals ${quoted}, ${THEN}`);
    assert.equal(r.ok, true, quoted);
    assert.deepEqual(r.when, L("the memo ⟨_⟩", "eq", v), quoted);
    assert.equal(r.when.value, v); // byte-for-byte, not normalised
  }
  const inList = parse(`If the memo contains any of these, ignoring case: "Cash, out", "a and b", "or more", "পাঠাও", ${THEN}`);
  assert.deepEqual(inList.when, L("the memo ⟨_⟩", "contains_any", ["Cash, out", "a and b", "or more", "পাঠাও"]));
  const curly = parse(`If the memo equals “Cash অ”, ${THEN}`);
  assert.equal(curly.when.value, "Cash অ");
});

test("curly and straight apostrophes are the same syntax; quotes keep theirs", () => {
  const a = parse("If the customer's SIM was swapped 60 minutes ago or less, then decline it as an account takeover, and don't check any further rules.");
  const b = parse("If the customer’s SIM was swapped 60 minutes ago or less, then decline it as an account takeover, and don’t check any further rules.");
  assert.equal(a.stop, true);
  assert.equal(b.stop, true);
  assert.equal(a.when.value, b.when.value);
  assert.equal(b.when.fact, S("the customer’s SIM was swapped ⟨_⟩")); // subject text stays untouched
  assert.equal(parse(`If the memo equals "it’s", ${THEN}`).when.value, "it’s");
});

test("number lexemes are exact; separators, fractions and abbreviations are refused", () => {
  const t = (n) => `If the amount equals ${n}, ${THEN}`;
  fails(t("50,000"), "NUMBER_FORMAT");
  fails(t("1.5"), "NUMBER_FORMAT");
  fails(t("50k"), "ABBREVIATED_NUMBER");
  fails(`If the memo equals "abc, ${THEN}`, "UNTERMINATED_QUOTE");
  fails(`If the account sent (a transfer, ${THEN}`, "UNTERMINATED_PAREN");
  assert.equal(tokenize("007")[0].lexeme, "007");
  assert.equal(tokenize("-5")[0].value, -5n);
  assert.equal(tokenize("x-5")[1]?.t, undefined); // a hyphen inside a word stays in the word
});

test("comparison errors: two comparisons in one clause, vague wording, unresolved subject", () => {
  const t = (c) => `If ${c}, ${THEN}`;
  fails(t("the amount is at least 5 less than 9"), "MULTIPLE_COMPARATORS");
  fails(t("the amount is over 5000"), "UNSUPPORTED_COMPARATOR");
  fails(t("the amount is between 5 and 9"), "UNSUPPORTED_COMPARATOR");
  const none = parse(t("the mood is calm"), { resolve: () => null });
  assert.deepEqual(none, { ok: false, error: { code: "UNRESOLVED_SUBJECT", message: 'no keyword for "the mood is calm"', kind: "unresolved" } });
  assert.equal(parse(t("the mood is calm"), { resolve: () => ({ fact: 5 }) }).error.code, "BAD_RESOLUTION");
});

test("resolver contract: request fields, overrides, unknown sentinel", () => {
  seen.length = 0;
  parse("If the customer is aged 60 or more, and it's a transfer to a payee they have never paid before, then decline it as mule activity, and keep checking the rest.");
  assert.deepEqual(seen[0], {
    kind: "compare", clause: "the customer is aged 60 or more", subject: "the customer is aged ⟨_⟩", matched: "60 or more", span: [21, 31], comparator: "gte",
    literal: { type: "integer", value: 60n, raw: "60", items: undefined },
  });
  assert.deepEqual(seen[1], { kind: "bare", clause: "it's a transfer to a payee they have never paid before" });
  const over = parse("If the customer is aged 60 or more, then decline it as mule activity, and keep checking the rest.", { resolve: () => ({ fact: "event.customer.age_band", op: "eq", value: "60+" }) });
  assert.deepEqual(over.when, { fact: "event.customer.age_band", op: "eq", value: "60+" });
  const unknown = parse("If the risk score is missing or null, then hold it as mule activity, and keep checking the rest.", { resolve: () => ({ unknown: true }) });
  assert.deepEqual(unknown.when, { fact: UNKNOWN_FACT, op: "is_missing" });
  const list = parse('If the x is one of "a", 3, then hold it as mule activity, and keep checking the rest.', { resolve: (r) => { assert.deepEqual(r.literal.items.map((i) => i.type), ["string", "integer"]); return { fact: "event.x" }; } });
  assert.deepEqual(list.when, { fact: "event.x", op: "in", value: ["a", 3n] });
});

test("rule metadata comes from the JSON, never from the text", () => {
  const rule = { id: "R-১", priority: 2n ** 40n, enabled: false, text: 'If the memo equals "priority 5, id R-9, enabled true", then hold it as mule activity, and keep checking the rest.' };
  const r = parseRule(rule, echo);
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.rule), ["id", "priority", "enabled", "when", "then", "stop"]);
  assert.deepEqual([r.rule.id, r.rule.priority, r.rule.enabled], ["R-১", 2n ** 40n, false]);
  assert.equal(parseRule({ id: "x", priority: 1, enabled: true, text: 5 }, echo).error.code, "EMPTY_TEXT");
});

// ---- Night 0 with a stubbed resolver (the real keyword proof is Slice 06) ----
const night0 = {
  resolve(r) {
    const c = r.clause.toLowerCase();
    if (c.includes("never paid before")) return { fact: "counterparty.is_new", op: "eq", value: true };
    if (c.includes("sim")) return { fact: "f.mins_since_sim_swap" };
    if (c.includes("amount")) return { fact: "event.amount" };
    if (c.includes("outgoing payment") && c.includes("10 minutes")) return { fact: "f.out_count_10m" };
    if (c.includes("log in") && c.includes("45 minutes")) return { fact: "f.failed_logins_45m" };
    return null;
  },
};
const RULE_02 = {
  when: { all: [{ fact: "f.mins_since_sim_swap", op: "lte", value: 60n }, { fact: "counterparty.is_new", op: "eq", value: true },
    { any: [{ fact: "event.amount", op: "gte", value: 50000n }, { fact: "f.out_count_10m", op: "gte", value: 1n }] }] },
  then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true }, stop: true,
};
const RULE_03 = {
  when: { all: [{ fact: "f.failed_logins_45m", op: "gte", value: 2n }, { fact: "f.mins_since_sim_swap", op: "lte", value: 60n }] },
  then: { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false }, stop: false,
};
const N0 = [
  "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.",
  "Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules.",
  "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.",
];

test("Night 0: both phrasings of R-ATO-02 give the same AST; R-ATO-03 matches the published rule", () => {
  const [v1, v2, r3] = N0.map((text) => parse(text, night0));
  for (const r of [v1, v2, r3]) assert.equal(r.ok, true, show(r));
  const strip = ({ ok, ...rest }) => rest;
  assert.deepEqual(strip(v1), RULE_02);
  assert.deepEqual(strip(v2), RULE_02);
  assert.deepEqual(strip(r3), RULE_03);
  for (const r of [v1, v2, r3]) assert.doesNotThrow(() => validateCondition(r.when));
});

test("a colon list followed by a sibling clause: semicolon, other connector and counted lists all close the list", () => {
  const a = L("A ⟨_⟩", "eq", 1n), b = L("B ⟨_⟩", "eq", 2n), c = L("C ⟨_⟩", "eq", 3n), d = L("D ⟨_⟩", "eq", 4n);
  const t = (cond) => when(`If ${cond}, ${THEN}`);
  assert.deepEqual(t("all of these: A equals 1, B equals 2, and C equals 3; and D equals 4"), { all: [{ all: [a, b, c] }, d] });
  assert.deepEqual(t("any one of these: A equals 1, B equals 2, or C equals 3; and D equals 4"), { all: [{ any: [a, b, c] }, d] });
  assert.deepEqual(t("either all of these: A equals 1, B equals 2, and C equals 3 or D equals 4"), { any: [{ all: [a, b, c] }, d] });
  assert.deepEqual(t("both any one of these: A equals 1, B equals 2, or C equals 3 and D equals 4"), { all: [{ any: [a, b, c] }, d] });
  assert.deepEqual(t("three things come together: A equals 1, B equals 2, and C equals 3, and D equals 4"), { all: [{ all: [a, b, c] }, d] });
  assert.deepEqual(t("D equals 4; and all of these: A equals 1, B equals 2, and C equals 3"), { all: [d, { all: [a, b, c] }] });
  assert.deepEqual(t("all of these: A equals 1, B equals 2, and C equals 3"), { all: [a, b, c] });
});

test("an either-list closed by an explicit or leaves the enclosing colon list its commas", () => {
  const a = L("A ⟨_⟩", "eq", 1n), b = L("B ⟨_⟩", "eq", 2n), c = L("C ⟨_⟩", "eq", 3n), d = L("D ⟨_⟩", "eq", 4n), e = L("E ⟨_⟩", "eq", 5n);
  assert.deepEqual(when(`If any one of these: either A equals 1 or B equals 2, C equals 3, D equals 4, or E equals 5, ${THEN}`), { any: [{ any: [a, b] }, c, d, e] });
});
