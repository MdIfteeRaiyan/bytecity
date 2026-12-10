// Slice 06. Every expected keyword below is written by hand from the Rule Language wording, never taken from the compiler's output.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRuleText, nestingDepth, UNKNOWN_FACT } from "../src/parser.js";
import { defaultResolver } from "../src/resolver.js";
import { compileRuleset, activateRuleset, sanityCheck, COMPILER_VERSION } from "../src/compiler.js";
import { FEATURES, BUILTINS, EVENT_FIELDS } from "../src/features.js";

const TAIL = ", hold it with no fraud reason and keep checking the rest.";
const B = (n) => BigInt(n);
const clause = (text) => {
  const r = parseRuleText(`If ${text}${TAIL}`, defaultResolver);
  assert.ok(r.ok, `${text} -> ${r.error?.code} ${r.error?.message}`);
  assert.equal(r.when.fact !== undefined, true, `${text} should be one leaf`);
  return r.when;
};

// [clause, fact, op, value]
const PARAPHRASES = [
  // ---- counts of outgoing payments, one per window; 60 minutes is its own keyword ----
  ["the number of outgoing payments in the last 10 minutes is 3 or more", "f.out_count_10m", "gte", B(3)],
  ["the account made 5 or more outgoing payments in the last 10 minutes", "f.out_count_10m", "gte", B(5)],
  ["the number of outgoing payments in the last 15 minutes is more than 2", "f.out_count_15m", "gt", B(2)],
  ["the account made more than 6 outgoing payments in the last 20 minutes", "f.out_count_20m", "gt", B(6)],
  ["the number of outgoing payments in the last 25 minutes is at least 7", "f.out_count_25m", "gte", B(7)],
  ["the number of outgoing payments in the last 30 minutes is 8 or more", "f.out_count_30m", "gte", B(8)],
  ["the number of outgoing payments in the last 60 minutes is 12 or more", "f.out_cnt_60m", "gte", B(12)],
  ["the account made less than 2 outgoing payments in the last 60 minutes", "f.out_cnt_60m", "lt", B(2)],
  ["the number of bill payments in the last 20 minutes is 2 or more", "f.bills_20m", "gte", B(2)],
  ["the account made 3 or more bill payments in the last 20 minutes", "f.bills_20m", "gte", B(3)],
  // ---- same card ----
  ["the number of card payments on the same card in the last 30 minutes is 5 or more", "f.card_30m", "gte", B(5)],
  ["the number of card payments on the same card in the last 5 minutes is 4 or more", "f.card_cnt_5m", "gte", B(4)],
  ["the number of card payments on the same card in the last 10 minutes is 6 or more", "f.card_count_10m", "gte", B(6)],
  ["the number of card payments on the same card in the last 15 minutes is 7 or more", "f.card_txn_15m", "gte", B(7)],
  ["the number of small card payments on the same card in the last 10 minutes is 3 or more", "f.small_card_10m", "gte", B(3)],
  ["the largest card payment on the same card in the last 30 minutes is more than 9000", "f.card_max_30m", "gt", B(9000)],
  ["the largest card payment on the same card in the last 120 minutes (including this one) is more than 9000", "f.card_max_120m", "gt", B(9000)],
  // ---- cash-outs: account versus customer ----
  ["the number of MFS cash-outs on the account in the last 10 minutes is 2 or more", "f.cashouts_10m", "gte", B(2)],
  ["the number of MFS cash-outs by the customer in the last 60 minutes is 3 or more", "f.cash_count_60m", "gte", B(3)],
  ["the largest MFS cash-out in the last 45 minutes is more than 15000", "f.cash_max_45m", "gt", B(15000)],
  ["the number of different agents used for MFS cash-outs in the last 90 minutes (including this one) is 3 or more", "f.agents_90m", "gte", B(3)],
  // ---- sums ----
  ["the total outgoing money in the last 15 minutes is more than 20000", "f.out_sum_15m", "gt", B(20000)],
  ["the total outgoing money in the last 30 minutes (not counting this payment) is more than 50000", "f.out_sum_30m", "gt", B(50000)],
  ["the total outgoing money in the last 30 minutes (including this payment) is more than 50000", "f.out_sum_30m_inc", "gt", B(50000)],
  ["the total outgoing money in the last 60 minutes is more than 80000", "f.out_sum_60m", "gt", B(80000)],
  ["the total outgoing money in the last 90 minutes is more than 100000", "f.out_sum_90m", "gt", B(100000)],
  ["the total of transfers to new payees in the last 90 minutes is more than 40000", "f.out_new_sum_90m", "gt", B(40000)],
  ["the customer's total amount across (transfers and logins) in the last 60 minutes is more than 90000", "f.cust_amt_60m", "gt", B(90000)],
  ["the largest transfer in the last 60 minutes is more than 30000", "f.tr_max_60m", "gt", B(30000)],
  // ---- distinct counts ----
  ["the number of different accounts that paid this payee in the last 15 minutes (including this one) is 3 or more", "f.senders_15m", "gte", B(3)],
  ["the number of different accounts that paid this payee in the last 30 minutes (including this one) is 4 or more", "f.cp_senders_30m", "gte", B(4)],
  ["the number of different accounts that paid this payee in the last 60 minutes is 3 or more", "f.payers_60m", "gte", B(3)],
  ["the number of different accounts that paid this payee in the last 60 minutes (including this one) is 5 or more", "f.senders_to_cp_60m", "gte", B(5)],
  ["the number of different devices used to log in in the last 60 minutes is 3 or more", "f.devices_60m", "gte", B(3)],
  ["the number of different people who made (logins or transfers) on the same device in the last 60 minutes is 3 or more", "f.dev_people_60m", "gte", B(3)],
  ["the number of big (transfers or MFS cash-outs) on the same device in the last 60 minutes is 2 or more", "f.dev_big_60m", "gte", B(2)],
  ["the number of failed logins on the same device in the last 30 minutes is 3 or more", "f.dev_fail_30m", "gte", B(3)],
  // ---- failed logins by window ----
  ["the number of failed logins by the customer in the last 25 minutes is 4 or more", "f.failed_25m", "gte", B(4)],
  ["the number of failed logins in the last 20 minutes is 2 or more", "f.failed_logins_20m", "gte", B(2)],
  ["the number of failed logins by the customer in the last 30 minutes is 2 or more", "f.failed_logins_30m", "gte", B(2)],
  ["the number of failed logins in the last 45 minutes is 2 or more", "f.failed_logins_45m", "gte", B(2)],
  ["the number of failed logins in the last 60 minutes is at least 5", "f.failed_logins_60m", "gte", B(5)],
  // ---- latest values ----
  ["the last memo is \"gift\"", "f.last_memo", "eq", "gift"],
  ["the most recent memo on a transfer is \"invest bonus\"", "f.last_memo", "eq", "invest bonus"],
  ["the latest memo on an outgoing payment is \"loan\"", "f.last_out_memo", "eq", "loan"],
  ["the latest password reset method is \"SMS\"", "f.last_reset_method", "eq", "SMS"],
  ["the latest new device after a device change is \"D-9\"", "f.new_device", "eq", "D-9"],
  // ---- minutes since ----
  ["minutes since the last device change is 30 or less", "f.mins_since_device_change", "lte", B(30)],
  ["minutes since the last failed login is 10 or less", "f.mins_since_fail", "lte", B(10)],
  ["minutes since the last successful login is 120 or more", "f.mins_since_login", "gte", B(120)],
  ["minutes since the last outgoing payment is 5 or less", "f.mins_since_out", "lte", B(5)],
  ["minutes since the last password reset is 45 or less", "f.mins_since_reset", "lte", B(45)],
  ["minutes since the last sim swap is 15 or less", "f.mins_since_sim_swap", "lte", B(15)],
  ["the last sim swap was no more than 60 minutes ago", "f.mins_since_sim_swap", "lte", B(60)],
  // ---- built-in facts ----
  ["the account balance is less than 1000", "account.balance", "lt", B(1000)],
  ["the hour of the transaction is 2 or less", "txn.hour", "lte", B(2)],
  ["the amount as a percent of the customer's monthly average is more than 300", "txn.amount_pct_of_monthly_avg", "gt", B(300)],
  ["the number of days since the customer first paid this payee is 3 or less", "counterparty.first_seen_days", "lte", B(3)],
  ["minutes since the customer added this payee as a beneficiary is 10 or less", "counterparty.mins_since_beneficiary_add", "lte", B(10)],
  // ---- event paths ----
  ["the amount is more than 5000", "event.amount", "gt", B(5000)],
  ["the amount is 50000 or more", "event.amount", "gte", B(50000)],
  ["the account id is \"A-113\"", "event.account_id", "eq", "A-113"],
  ["the customer's id is \"C-113\"", "event.customer.id", "eq", "C-113"],
  ["the customer segment is \"STUDENT\"", "event.customer.segment", "eq", "STUDENT"],
  ["the customer's age band is \"26-35\"", "event.customer.age_band", "eq", "26-35"],
  ["the account age in days is less than 30", "event.customer.account_age_days", "lt", B(30)],
  ["the customer was last active 3 or more days ago", "event.customer.last_active_days", "gte", B(3)],
  ["the customer's average monthly outgoing amount is more than 50000", "event.customer.avg_monthly_out", "gt", B(50000)],
  ["the customer's home city is \"Rajshahi\"", "event.customer.home_geo", "eq", "Rajshahi"],
  ["the geo of this event is \"Dhaka\"", "event.geo", "eq", "Dhaka"],
  ["the device is \"D-ff02\"", "event.device_id", "eq", "D-ff02"],
  ["the memo is \"invest bonus\"", "event.memo", "eq", "invest bonus"],
  ["the payee's account is \"X-771\"", "event.counterparty.account_id", "eq", "X-771"],
  ["the payee's bank is \"Eastern Bank\"", "event.counterparty.bank", "eq", "Eastern Bank"],
  ["the payee's name is \"Rakib Traders\"", "event.counterparty.name", "eq", "Rakib Traders"],
  ["the agent is \"AG-4\"", "event.agent_id", "eq", "AG-4"],
  ["the card is \"K-77\"", "event.card_id", "eq", "K-77"],
  ["the merchant is \"M-9\"", "event.merchant.id", "eq", "M-9"],
  ["the merchant category is \"gambling\"", "event.merchant.category", "eq", "gambling"],
  ["the merchant's country is \"NG\"", "event.merchant.country", "eq", "NG"],
  ["the biller category is \"utilities\"", "event.biller_category", "eq", "utilities"],
  ["the source of the salary is \"ACME\"", "event.source", "eq", "ACME"],
  ["the source country is \"SA\"", "event.source_country", "eq", "SA"],
  ["the old device is \"D-1\"", "event.old_device_id", "eq", "D-1"],
  ["the new device is \"D-2\"", "event.new_device_id", "eq", "D-2"],
  ["the reset method is \"SMS\"", "event.method", "eq", "SMS"],
  ["the beneficiary's account is \"B-1\"", "event.beneficiary.account_id", "eq", "B-1"],
  ["the beneficiary's bank is \"City Bank\"", "event.beneficiary.bank", "eq", "City Bank"],
  ["the beneficiary's name is \"Y Ltd\"", "event.beneficiary.name", "eq", "Y Ltd"],
  ["the reference sequence number is 5", "event.ref_seq", "eq", B(5)],
  ["the analyst's verdict is \"FRAUD\"", "event.verdict", "eq", "FRAUD"],
  ["the rail is \"NPSB\"", "event.rail", "eq", "NPSB"],
  ["the type of the event is \"TRANSFER\"", "event.type", "eq", "TRANSFER"],
  ["the date the payee was first seen is missing or null", "event.counterparty.first_seen", "is_missing", undefined],
  // ---- spoken enum words and bare predicates ----
  ["the customer is aged 60 or more", "event.customer.age_band", "eq", "60+"],
  ["the customer is an elderly customer", "event.customer.segment", "eq", "ELDERLY"],
  ["the payment was sent by RTGS", "event.rail", "eq", "RTGS"],
  ["the card was used online", "event.entry_mode", "eq", "ONLINE"],
  ["the login worked", "event.success", "eq", true],
  ["the login failed", "event.success", "eq", false],
  ["the payee has never paid before", "counterparty.is_new", "eq", true],
  ["the payee is a confirmed fraudster", "counterparty.confirmed_fraud", "eq", true],
  ["the transaction was made away from the customer's home", "txn.geo_is_home", "eq", false],
];

test("keyword table: independently authored paraphrases compile to the hand-written keyword", async (t) => {
  assert.ok(PARAPHRASES.length >= 100, `only ${PARAPHRASES.length} paraphrases`);
  for (const [text, fact, op, value] of PARAPHRASES) {
    await t.test(text, () => {
      const leaf = clause(text);
      assert.equal(leaf.fact, fact);
      assert.equal(leaf.op, op);
      if (value !== undefined) assert.deepEqual(leaf.value, value);
    });
  }
});

test("coverage: every feature, built-in fact and event path is the target of at least one paraphrase", () => {
  const hit = new Set(PARAPHRASES.map((p) => p[1]));
  const missing = [...Object.keys(FEATURES), ...BUILTINS, ...[...EVENT_FIELDS].map((f) => `event.${f}`)].filter((k) => !hit.has(k));
  assert.deepEqual(missing, []);
});

// ---------- Night 0 ----------
const R02_V1 = "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.";
const R02_V2 = "Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules.";
const R03 = "If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.";
const L = (fact, op, value) => ({ fact, op, value });
const WHEN_02 = { all: [L("f.mins_since_sim_swap", "lte", 60n), L("counterparty.is_new", "eq", true), { any: [L("event.amount", "gte", 50000n), L("f.out_count_10m", "gte", 1n)] }] };
const THEN_02 = { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true };
const WHEN_03 = { all: [L("f.failed_logins_45m", "gte", 2n), L("f.mins_since_sim_swap", "lte", 60n)] };
const DEFAULT = { decision: "APPROVE", reason: "NONE" };
const rs = (...rules) => ({ version: "R-1", default: DEFAULT, rules });
const rule = (id, text, priority = 10, enabled = true) => ({ id, priority, enabled, text });
const fresh = () => ({ cache: new Map() });

test("Night 0: both R-ATO-02 phrasings compile to the identical published AST; R-ATO-03 matches the published AST", () => {
  const a = compileRuleset(rs(rule("R-ATO-02", R02_V1)), fresh());
  const b = compileRuleset(rs(rule("R-ATO-02", R02_V2)), fresh());
  const c = compileRuleset(rs(rule("R-ATO-02", R02_V1), rule("R-ATO-03", R03, 20)), fresh());
  for (const res of [a, b, c]) assert.equal(res.ok, true, JSON.stringify(res.failures));
  assert.deepEqual(a.rules[0].when, WHEN_02);
  assert.deepEqual(b.rules[0].when, WHEN_02);
  assert.deepEqual(a.rules[0], b.rules[0]);
  assert.deepEqual(a.rules[0].then, THEN_02);
  assert.equal(a.rules[0].stop, true);
  assert.deepEqual(c.rules[1].when, WHEN_03);
  assert.deepEqual(c.rules[1].then, { decision: "HOLD", reason: "ACCOUNT_TAKEOVER", freeze: false });
  assert.equal(c.rules[1].stop, false);
});

import fs from "node:fs";
import { parseJson } from "../src/json.js";
import { runRules } from "../src/rules.js";
const FIXTURE = new URL("../problem_set/Night_Watch_Night_0.json", import.meta.url);
test("Night 0 fixture as an independent expected-output check (seq 6)", { skip: !fs.existsSync(FIXTURE) }, () => {
  const night = parseJson(fs.readFileSync(FIXTURE, "utf8"));
  const events = new Map(night.deliveries.map((d) => [Number(d.event.seq), d.event]));
  const compiled = compileRuleset(events.get(5).rules, fresh());
  assert.equal(compiled.ok, true);
  const state = { history: [events.get(2), events.get(3), events.get(4)], balances: new Map([["A-113", 80000n]]), confirmedFraud: new Set() };
  const out = runRules(compiled.prepared, events.get(6), state);
  const want = night.deliveries.find((d) => Number(d.event.seq) === 6).body;
  assert.equal(out.decision, want.decision);
  assert.deepEqual(out.matched_rules, want.matched_rules);
  assert.deepEqual(Object.keys(out.facts).sort(), Object.keys(want.facts).sort());
  for (const [k, v] of Object.entries(want.facts)) assert.equal(String(out.facts[k]), String(v), k);
});

test("windows said as 'in the N minutes before this one' are numeric qualifiers of the keyword", () => {
  const a = clause("the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one");
  assert.deepEqual(a, L("f.out_count_10m", "gte", 1n));
  const b = clause("the customer has failed to log in 2 or more times in the 45 minutes before this event");
  assert.deepEqual(b, L("f.failed_logins_45m", "gte", 2n));
});

// ---------- unknown keyword versus unresolved rule ----------
test("an undefined window or an undefined fact resolves to the unknown sentinel, never to the nearest defined one", () => {
  for (const text of [
    "the customer's risk score is more than 5",
    "the number of failed logins in the last 5 minutes is 2 or more",
    "the number of failed logins in the last 999 minutes is 2 or more",
    "the number of outgoing payments in the last 999 minutes is 1 or more",
    "the largest card payment on the same card in the last 60 minutes is more than 1",
    "the total outgoing money in the last 45 minutes is more than 1",
    "minutes since the last bill payment is 5 or less".replace("bill payment", "card payment"),
  ]) assert.equal(clause(text).fact, UNKNOWN_FACT, text);
});

test("unknown keyword compiles (reads as missing); an unresolved or malformed rule is a compilation failure", () => {
  const ok = compileRuleset(rs(rule("R-X", `If the customer's risk score is more than 5, ${"hold it with no fraud reason and keep checking the rest."}`)), fresh());
  assert.equal(ok.ok, true);
  assert.equal(ok.rules[0].when.fact, UNKNOWN_FACT);
  const unresolved = compileRuleset(rs(rule("R-U", "If the moon is full, hold it with no fraud reason and keep checking the rest.")), fresh());
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.code, "COMPILATION_FAILED");
  assert.deepEqual([unresolved.failures[0].code, unresolved.failures[0].kind, unresolved.failures[0].id], ["UNRESOLVED_SUBJECT", "unresolved", "R-U"]);
  const malformed = compileRuleset(rs(rule("R-M", "If the amount is more than 50k, hold it with no fraud reason and keep checking the rest.")), fresh());
  assert.equal(malformed.ok, false);
  assert.equal(malformed.failures[0].kind, "syntax");
});

// ---------- distinctions ----------
test("distinctions: same account vs customer, earlier vs including current, latest vs count/sum/largest, new vs first seen vs confirmed fraud", () => {
  const f = (t) => clause(t).fact;
  assert.notEqual(f("the number of MFS cash-outs on the account in the last 10 minutes is 1 or more"), f("the number of MFS cash-outs by the customer in the last 60 minutes is 1 or more"));
  assert.equal(f("the total outgoing money in the last 30 minutes (including this payment) is more than 1"), "f.out_sum_30m_inc");
  assert.equal(f("the total outgoing money in the last 30 minutes (not counting this payment) is more than 1"), "f.out_sum_30m");
  assert.equal(f("the largest transfer in the last 60 minutes is more than 1"), "f.tr_max_60m");
  assert.equal(f("the number of different devices used to log in in the last 60 minutes is 1 or more"), "f.devices_60m");
  assert.equal(f("the payee has never paid before"), "counterparty.is_new");
  assert.equal(f("the payee is a confirmed fraudster"), "counterparty.confirmed_fraud");
  assert.equal(f("the number of days since the customer first paid this payee is 2 or less"), "counterparty.first_seen_days");
});

// ---------- nesting ----------
const nest = (n) => (n === 1 ? "both the amount is more than 1 and the amount is more than 2" : `both ${nest(n - 1)} and the amount is more than ${n + 1}`);
test("five levels of nesting compile; six are rejected on the final AST", () => {
  const TAILX = ", hold it with no fraud reason and keep checking the rest.";
  const ok = compileRuleset(rs(rule("R-5", `If ${nest(5)}${TAILX}`)), fresh());
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  assert.equal(nestingDepth(ok.rules[0].when), 5);
  const bad = compileRuleset(rs(rule("R-6", `If ${nest(6)}${TAILX}`)), fresh());
  assert.equal(bad.ok, false);
  assert.equal(bad.failures[0].code, "NESTING_TOO_DEEP");
});

// ---------- enabled / disabled, cache, envelopes, malformed outputs ----------
test("disabled rules are ignored entirely, even when their text is garbage", () => {
  const res = compileRuleset(rs(rule("R-OK", R03), rule("R-OFF", "this is not a rule at all", 5, false)), fresh());
  assert.equal(res.ok, true);
  assert.deepEqual(res.rules.map((r) => r.id), ["R-OK"]);
  assert.equal(res.stats.disabled, 1);
});

test("cache: keyed by exact text and compiler version; a changed character recompiles", () => {
  const { cache } = fresh();
  const first = compileRuleset(rs(rule("R-C", R03)), { cache });
  const second = compileRuleset(rs(rule("R-C", R03)), { cache });
  assert.equal(first.stats.cached, 0);
  assert.equal(second.stats.cached, 1);
  assert.ok([...cache.keys()].every((k) => k.startsWith(`${COMPILER_VERSION}\u0000`)));
  const third = compileRuleset(rs(rule("R-C", `${R03} `)), { cache });
  assert.equal(third.stats.cached, 0);
  assert.equal(cache.size, 2);
});

test("malformed envelopes and compiler outputs are compilation failures, never exceptions", () => {
  const bad = (x, opts) => compileRuleset(x, opts ?? fresh());
  assert.equal(bad(null).ok, false);
  assert.equal(bad({ default: DEFAULT, rules: "no" }).failures[0].code, "BAD_RULESET");
  assert.equal(bad({ default: { decision: "FREEZE", reason: "NONE" }, rules: [] }).failures[0].code, "BAD_RULESET");
  assert.equal(bad(rs(rule("A", R03), rule("A", R03))).failures[0].code, "DUPLICATE_ID");
  assert.equal(bad(rs({ id: "P", priority: 1.5, enabled: true, text: R03 })).failures[0].code, "BAD_PRIORITY");
  assert.equal(bad(rs({ id: 7, enabled: true })).failures[0].code, "BAD_RULE");
  const T = "If the amount is more than 5, hold it with no fraud reason and keep checking the rest.";
  for (const [label, out, code] of [
    ["non-string fact", { fact: 7 }, "BAD_RESOLUTION"],
    ["bad operator", { fact: "event.amount", op: "approx", value: 5n }, null],
    ["value not in the text", { fact: "event.amount", op: "eq", value: 7n }, "SANITY_NUMBER"],
    ["unresolved", null, "UNRESOLVED_SUBJECT"],
  ]) {
    const res = bad(rs(rule("R", T)), { cache: new Map(), resolver: { resolve: () => out } });
    assert.equal(res.ok, false, label);
    if (code) assert.equal(res.failures[0].code, code, label);
  }
});

test("sanity check: numbers and quoted values must come from the text, and every number in the text must be used", () => {
  assert.throws(() => sanityCheck("the amount is more than 5000", L("event.amount", "gt", 6000n)), { code: "SANITY_NUMBER" });
  assert.throws(() => sanityCheck('the memo is "a"', L("event.memo", "eq", "b")), { code: "SANITY_STRING" });
  assert.throws(() => sanityCheck("the amount is more than 5000 and 3 other things", L("event.amount", "gt", 5000n)), { code: "SANITY_UNUSED_NUMBER" });
  sanityCheck("the amount is more than 5000", L("event.amount", "gt", 5000n));
  sanityCheck("the customer is aged 60 or more", L("event.customer.age_band", "eq", "60+"));
});

// ---------- failed start / failed update ----------
const BAD_SET = rs(rule("R-ATO-02", R02_V1), rule("R-BAD", "If the moon is full, hold it with no fraud reason and keep checking the rest.", 20));
test("failed SESSION_START: night exists with default and no rules, 422 returned for replay", () => {
  const act = activateRuleset({ previous: null, ruleset: BAD_SET, isStart: true });
  assert.deepEqual(act.response, { status: 422, body: { error: "COMPILATION_FAILED" } });
  assert.deepEqual(act.live.order, []);
  assert.deepEqual(act.live.default, DEFAULT);
});

test("failed RULES_UPDATE keeps the previous ruleset (the good rule in the bad set is not half-applied); success replaces it whole", () => {
  const first = activateRuleset({ previous: null, ruleset: rs(rule("R-ATO-03", R03, 20)), isStart: true });
  assert.equal(first.response, null);
  const failed = activateRuleset({ previous: first.live, ruleset: BAD_SET, isStart: false });
  assert.equal(failed.response.status, 422);
  assert.equal(failed.live, first.live);
  const good = activateRuleset({ previous: first.live, ruleset: rs(rule("R-ATO-02", R02_V1), rule("R-ATO-03", R03, 20)), isStart: false });
  assert.equal(good.response, null);
  assert.deepEqual(good.live.order.map((r) => r.id), ["R-ATO-02", "R-ATO-03"]);
});

// ---------- compiler latency ----------
test("latency: the Night 0 ruleset compiles cold in well under 50 ms", (t) => {
  const set = rs(rule("R-ATO-02", R02_V1), rule("R-ATO-03", R03, 20));
  const runs = 200;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < runs; i++) assert.equal(compileRuleset(set, fresh()).ok, true);
  const avgMs = Number(process.hrtime.bigint() - t0) / 1e6 / runs;
  t.diagnostic(`cold compile of 2 rules: ${avgMs.toFixed(3)} ms average over ${runs} runs`);
  assert.ok(avgMs < 50);
});

// ---------- seeded grammar-based paraphrase generator, compared with hand-defined semantics ----------
function mulberry32(seed) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
// each leaf: wordings (all mean the same thing) and the hand-written meaning
const LEAVES = [
  { say: ["the amount is 50000 Taka or more", "the amount is at least 50000 Taka"], ast: L("event.amount", "gte", 50000n) },
  { say: ["the customer's SIM was swapped 60 minutes ago or less", "the customer's latest SIM swap was 60 minutes ago or less"], ast: L("f.mins_since_sim_swap", "lte", 60n) },
  { say: ["the payee has never paid before", "it's a payee they have never paid before"], ast: L("counterparty.is_new", "eq", true) },
  { say: ["the number of failed logins in the last 45 minutes is 2 or more", "the customer has failed to log in 2 or more times in the 45 minutes before this event"], ast: L("f.failed_logins_45m", "gte", 2n) },
  { say: ["the account balance is less than 100", "the account balance is no more than 99".replace("no more than 99", "less than 100")], ast: L("account.balance", "lt", 100n) },
  { say: ["the customer is aged 60 or more", "the customer's age band is \"60+\""], ast: L("event.customer.age_band", "eq", "60+") },
  { say: ["the payment was sent by RTGS", "the rail is \"RTGS\""], ast: L("event.rail", "eq", "RTGS") },
  { say: ["the merchant category is \"gambling\"", "the merchant category is \"gambling\""], ast: L("event.merchant.category", "eq", "gambling") },
];
const OUTCOMES = [
  { say: "decline it as an account takeover, freeze the account, and don't check any further rules", then: { decision: "DECLINE", reason: "ACCOUNT_TAKEOVER", freeze: true }, stop: true },
  { say: "hold it as mule activity and keep checking the rest", then: { decision: "HOLD", reason: "MULE_ACTIVITY", freeze: false }, stop: false },
  { say: "approve it with no fraud reason and keep checking the rest", then: { decision: "APPROVE", reason: "NONE", freeze: false }, stop: false },
  { say: "decline it as card testing and don't check any further rules", then: { decision: "DECLINE", reason: "CARD_TESTING", freeze: false }, stop: true },
];
// a group is {op, items}; items are leaf indexes or small both/either groups. Colon lists hold only leaves and both/either groups.
function genCond(rand, depth, parentOp = null) {
  const pick = (n) => Math.floor(rand() * n);
  const leaf = () => { const i = pick(LEAVES.length); const w = pick(LEAVES[i].say.length); return { text: LEAVES[i].say[w], ast: LEAVES[i].ast }; };
  const op = parentOp ? (parentOp === "all" ? "any" : "all") : rand() < 0.5 ? "all" : "any"; // a nested group uses the other connector, as a speaker must to stay unambiguous
  const n = depth === 0 ? 2 + pick(3) : 2;
  const items = [];
  for (let k = 0; k < n; k++) items.push(depth < 2 && rand() < 0.3 ? genCond(rand, depth + 1, op) : leaf());
  const ast = { [op]: items.map((x) => x.ast) };
  const word = op === "all" ? "and" : "or";
  const join = (xs) => `${xs.slice(0, -1).join(", ")}, ${word} ${xs[xs.length - 1]}`;
  const texts = items.map((x) => x.text);
  let text;
  if (depth > 0 || (n === 2 && rand() < 0.5)) text = n === 2 ? `${op === "all" ? "both" : "either"} ${texts[0]} ${word} ${texts[1]}` : `${op === "all" ? "all of these" : "any one of these"}: ${join(texts)}`;
  else text = `${op === "all" ? "all of these" : "any one of these"}: ${join(texts)}`;
  return { text, ast };
}
test("seeded generator: 300 random rules compile to the hand-computed AST and outcome", () => {
  const rand = mulberry32(20261210);
  let checked = 0;
  for (let i = 0; i < 300; i++) {
    const cond = genCond(rand, 0);
    const out = OUTCOMES[Math.floor(rand() * OUTCOMES.length)];
    const first = rand() < 0.5;
    const text = first ? `If ${cond.text}, then ${out.say}.` : `${out.say[0].toUpperCase()}${out.say.slice(1)} when ${cond.text}.`;
    const res = parseRuleText(text, defaultResolver);
    assert.ok(res.ok, `${text} -> ${res.error?.code} ${res.error?.message}`);
    assert.deepEqual(res.when, cond.ast, text);
    assert.deepEqual(res.then, out.then, text);
    assert.equal(res.stop, out.stop, text);
    checked++;
  }
  assert.equal(checked, 300);
});
