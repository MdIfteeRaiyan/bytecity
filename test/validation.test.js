import test from "node:test";
import assert from "node:assert/strict";
import { preAdmit, validateEvent, digestOf, canonicalJson, stateError, TYPE_FIELDS, DIGEST_VERSION } from "../src/validation.js";
import { stringifyJson, parseJson } from "../src/json.js";

const ACCOUNTS = new Set(["A-1", "A-2"]);
const lookup = (sid) => (sid === "S-1" ? ACCOUNTS : null);
const TS = "2026-12-10T23:00:00+06:00";
const env = (type, extra = {}) => ({ session_id: "S-1", seq: 2n, type, ts: TS, received_at: "2026-12-10T23:00:03+06:00", ...extra });
const customer = () => ({ id: "C-1", segment: "SALARIED", age_band: "26-35", account_age_days: 1460n, last_active_days: 1n, avg_monthly_out: 30000n, home_geo: "Rajshahi" });
const rules = () => ({ version: "R-1", default: { decision: "APPROVE", reason: "NONE" }, rules: [] });

const FIXTURES = {
  SESSION_START: env("SESSION_START", { seq: 1n, config: { night_start: TS, night_end: "2026-12-11T04:00:00+06:00", hold_capacity_per_hour: 5n, gap_timeout_ms: 1500n, accounts: [{ account_id: "A-1", customer_id: "C-1", balance: 80000n }], rules: rules() } }),
  SESSION_END: env("SESSION_END"),
  RULES_UPDATE: env("RULES_UPDATE", { rules: rules() }),
  LOGIN: env("LOGIN", { customer: customer(), device_id: "D-1", geo: "Dhaka", success: false }),
  DEVICE_CHANGE: env("DEVICE_CHANGE", { customer: customer(), old_device_id: "D-1", new_device_id: "D-2" }),
  SIM_SWAP: env("SIM_SWAP", { customer: customer() }),
  PASSWORD_RESET: env("PASSWORD_RESET", { customer: customer(), device_id: "D-1", method: "SMS_OTP" }),
  BENEFICIARY_ADD: env("BENEFICIARY_ADD", { customer: customer(), beneficiary: { account_id: "X-1", bank: "Eastern Bank", name: "Rakib" } }),
  TRANSFER: env("TRANSFER", { customer: customer(), account_id: "A-1", amount: 15000n, rail: "NPSB", device_id: "D-1", geo: "Dhaka", counterparty: { account_id: "X-771", bank: "Eastern Bank", name: "Rakib Traders", first_seen: "2026-12-01" }, memo: "invest bonus" }),
  MFS_CASHOUT: env("MFS_CASHOUT", { customer: customer(), account_id: "A-1", amount: 500n, agent_id: "AG-1", geo: "Dhaka", memo: "cash" }),
  CARD_TXN: env("CARD_TXN", { customer: customer(), account_id: "A-1", amount: 99n, card_id: "CD-1", merchant: { id: "M-1", category: "GROCERY", country: "BD" }, entry_mode: "ONLINE" }),
  BILL_PAY: env("BILL_PAY", { customer: customer(), account_id: "A-1", amount: 700n, biller_category: "ELECTRICITY" }),
  SALARY_CREDIT: env("SALARY_CREDIT", { customer: customer(), account_id: "A-1", amount: 50000n, source: "ACME Ltd" }),
  REMITTANCE_IN: env("REMITTANCE_IN", { customer: customer(), account_id: "A-1", amount: 20000n, source_country: "MY" }),
  ANALYST_VERDICT: env("ANALYST_VERDICT", { ref_seq: 6n, verdict: "FRAUD" }),
};

const send = (event) => preAdmit(stringifyJson(event), lookup);
const errorOf = (event) => {
  const r = send(event);
  return r.ok ? null : r.body.error;
};
const mutate = (base, path, fn) => {
  const e = structuredClone(base);
  let parent = e;
  for (const k of path.slice(0, -1)) parent = parent[k];
  fn(parent, path.at(-1));
  return e;
};
// Leaf paths; rulesets are leaves because their shape is the grader's guarantee.
function* leaves(obj, prefix = []) {
  for (const [k, v] of Object.entries(obj)) {
    const path = [...prefix, k];
    const dotted = path.join(".");
    if (dotted === "rules" || dotted === "config.rules" || v === null || typeof v !== "object") yield path;
    else yield* leaves(v, path);
  }
}
const NULL_OK = new Set(["memo", "counterparty.first_seen"]);
const ABSENT_OK = new Set(["memo"]);
const wrongType = (v) => (typeof v === "bigint" ? "x" : 5n);
const edit = (type, fn) => {
  const e = structuredClone(FIXTURES[type]);
  fn(e);
  return e;
};

test("every fixture is valid and covers all 15 event types", () => {
  assert.equal(Object.keys(FIXTURES).length, 15);
  assert.deepEqual(Object.keys(FIXTURES).sort(), Object.keys(TYPE_FIELDS).sort());
  for (const [type, ev] of Object.entries(FIXTURES)) assert.equal(errorOf(ev), null, type);
});

for (const [type, base] of Object.entries(FIXTURES)) {
  test(`${type}: every field missing / null / wrong type`, (t) => {
    let checks = 0;
    let fields = 0;
    for (const path of leaves(base)) {
      fields++;
      const dotted = path.join(".");
      const cases = [
        ["absent", mutate(base, path, (p, k) => delete p[k]), ABSENT_OK.has(dotted) ? null : "MISSING_FIELD"],
        ["null", mutate(base, path, (p, k) => { p[k] = null; }), NULL_OK.has(dotted) ? null : "MISSING_FIELD"],
        ["wrong type", mutate(base, path, (p, k) => { p[k] = wrongType(p[k]); }), "INVALID_FIELD"],
      ];
      for (const [label, event, expected] of cases) {
        assert.equal(errorOf(event), expected, `${type}.${dotted} ${label}`);
        checks++;
      }
    }
    t.diagnostic(`${type}: ${fields} fields, ${checks} checks`);
  });
}

const bad = (type, label, fn, code) => ({ type, label, fn, code });
const IMPOSSIBLE = [
  bad("TRANSFER", "amount 0", (e) => { e.amount = 0n; }, "INVALID_FIELD"),
  bad("TRANSFER", "amount negative", (e) => { e.amount = -5n; }, "INVALID_FIELD"),
  bad("TRANSFER", "amount float", (e) => { e.amount = 1.5; }, "INVALID_FIELD"),
  bad("TRANSFER", "amount boolean", (e) => { e.amount = true; }, "INVALID_FIELD"),
  bad("TRANSFER", "amount string", (e) => { e.amount = "100"; }, "INVALID_FIELD"),
  bad("TRANSFER", "unknown rail", (e) => { e.rail = "SWIFT"; }, "INVALID_FIELD"),
  bad("TRANSFER", "lowercase rail", (e) => { e.rail = "npsb"; }, "INVALID_FIELD"),
  bad("TRANSFER", "first_seen bad format", (e) => { e.counterparty.first_seen = "2026/12/01"; }, "INVALID_FIELD"),
  bad("TRANSFER", "first_seen bad calendar", (e) => { e.counterparty.first_seen = "2026-02-30"; }, "INVALID_FIELD"),
  bad("TRANSFER", "memo number", (e) => { e.memo = 5n; }, "INVALID_FIELD"),
  bad("TRANSFER", "bad segment", (e) => { e.customer.segment = "ROBOT"; }, "INVALID_FIELD"),
  bad("TRANSFER", "bad age_band", (e) => { e.customer.age_band = "99+"; }, "INVALID_FIELD"),
  bad("TRANSFER", "negative account_age_days", (e) => { e.customer.account_age_days = -1n; }, "INVALID_FIELD"),
  bad("TRANSFER", "customer not object", (e) => { e.customer = "C-1"; }, "INVALID_FIELD"),
  bad("TRANSFER", "counterparty is array", (e) => { e.counterparty = []; }, "INVALID_FIELD"),
  bad("CARD_TXN", "bad entry_mode", (e) => { e.entry_mode = "ATM"; }, "INVALID_FIELD"),
  bad("ANALYST_VERDICT", "bad verdict", (e) => { e.verdict = "MAYBE"; }, "INVALID_FIELD"),
  bad("ANALYST_VERDICT", "ref_seq 0", (e) => { e.ref_seq = 0n; }, "INVALID_FIELD"),
  bad("ANALYST_VERDICT", "ref_seq float", (e) => { e.ref_seq = 1.5; }, "INVALID_FIELD"),
  bad("LOGIN", "success is 0", (e) => { e.success = 0n; }, "INVALID_FIELD"),
  bad("LOGIN", "success is string", (e) => { e.success = "false"; }, "INVALID_FIELD"),
  bad("SESSION_START", "negative capacity", (e) => { e.config.hold_capacity_per_hour = -1n; }, "INVALID_FIELD"),
  bad("SESSION_START", "negative gap timeout", (e) => { e.config.gap_timeout_ms = -1n; }, "INVALID_FIELD"),
  bad("SESSION_START", "accounts not array", (e) => { e.config.accounts = {}; }, "INVALID_FIELD"),
  bad("SESSION_START", "accounts null", (e) => { e.config.accounts = null; }, "MISSING_FIELD"),
  bad("SESSION_START", "accounts absent", (e) => { delete e.config.accounts; }, "MISSING_FIELD"),
  bad("SESSION_START", "account entry null", (e) => { e.config.accounts = [null]; }, "INVALID_FIELD"),
  bad("SESSION_START", "balance boolean", (e) => { e.config.accounts[0].balance = true; }, "INVALID_FIELD"),
  bad("SESSION_START", "night_start malformed", (e) => { e.config.night_start = "tonight"; }, "INVALID_FIELD"),
  bad("RULES_UPDATE", "rules array", (e) => { e.rules = []; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "seq 0", (e) => { e.seq = 0n; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "seq negative", (e) => { e.seq = -1n; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "seq float", (e) => { e.seq = 1.5; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "seq string", (e) => { e.seq = "2"; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "session_id number", (e) => { e.session_id = 5n; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "ts space separator", (e) => { e.ts = "2026-12-10 23:00:00"; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "ts other offset", (e) => { e.ts = "2026-12-10T23:00:00+05:00"; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "ts Z", (e) => { e.ts = "2026-12-10T17:00:00Z"; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "ts fractional seconds", (e) => { e.ts = "2026-12-10T23:00:00.5+06:00"; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "ts 30 February", (e) => { e.ts = "2026-02-30T10:00:00+06:00"; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "ts hour 24", (e) => { e.ts = "2026-12-10T24:00:00+06:00"; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "ts second 60", (e) => { e.ts = "2026-12-10T23:00:60+06:00"; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "received_at before ts", (e) => { e.received_at = "2026-12-10T22:59:59+06:00"; }, "INVALID_FIELD"),
  bad("SIM_SWAP", "unknown type", (e) => { e.type = "REFUND"; }, "UNKNOWN_TYPE"),
  bad("SIM_SWAP", "lowercase type", (e) => { e.type = "sim_swap"; }, "UNKNOWN_TYPE"),
  bad("SIM_SWAP", "type __proto__", (e) => { e.type = "__proto__"; }, "UNKNOWN_TYPE"),
  bad("SIM_SWAP", "type constructor", (e) => { e.type = "constructor"; }, "UNKNOWN_TYPE"),
];
for (const { type, label, fn, code } of IMPOSSIBLE) {
  test(`impossible value: ${type} ${label} -> 400 ${code}`, () => {
    const r = send(edit(type, fn));
    assert.deepEqual([r.ok, r.status, r.body], [false, 400, { error: code }]);
  });
}

test("valid edge values accepted", () => {
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.amount = 2n ** 40n; })), null);
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.amount = 9007199254740993n; })), null);
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.customer.avg_monthly_out = 0n; })), null);
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.counterparty.first_seen = null; })), null);
  assert.equal(errorOf(edit("TRANSFER", (e) => { delete e.memo; })), null);
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.memo = null; })), null);
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.memo = ""; })), null);
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.received_at = e.ts; })), null);
  assert.equal(errorOf(edit("ANALYST_VERDICT", (e) => { e.ref_seq = 999999n; })), null); // future ref is fine
  assert.equal(errorOf(edit("SESSION_START", (e) => { e.config.hold_capacity_per_hour = 0n; })), null);
  assert.equal(errorOf(edit("SESSION_START", (e) => { e.config.accounts = []; })), null);
  assert.equal(errorOf(edit("PASSWORD_RESET", (e) => { e.method = "ANYTHING_AT_ALL"; })), null);
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.risk_score = 99n; e.counterparty.extra = [1, 2]; })), null);
});

test("float-looking tokens are not integers: 10.0 and 1e3 amounts -> INVALID_FIELD", () => {
  const text = stringifyJson(FIXTURES.TRANSFER);
  for (const token of ["10.0", "1e3", "1E3", "-0.0"]) {
    const r = preAdmit(text.replace("15000", token), lookup);
    assert.deepEqual([r.ok, r.status, r.body], [false, 400, { error: "INVALID_FIELD" }], token);
  }
});

test("1e400: top-level -> MALFORMED_JSON; as amount -> INVALID_FIELD; in unknown extra -> valid", () => {
  const valid = stringifyJson(FIXTURES.TRANSFER);

  const topLevel = preAdmit("1e400", lookup);
  assert.deepEqual([topLevel.ok, topLevel.status, topLevel.body], [false, 400, { error: "MALFORMED_JSON" }]);

  const asAmount = preAdmit(valid.replace("15000", "1e400"), lookup);
  assert.deepEqual([asAmount.ok, asAmount.status, asAmount.body], [false, 400, { error: "INVALID_FIELD" }]);

  const inExtra = preAdmit(valid.replace(/}$/, ',"risk_score":1e400}'), lookup);
  assert.equal(inExtra.ok, true);
  assert.equal(inExtra.event.amount, 15000n); // BigInt handling untouched
  assert.equal(inExtra.event.risk_score.source, "1e400"); // token kept, not Infinity
  assert.equal(typeof inExtra.digest, "string");
});

test("overflow tokens in extras never round or collapse in the payload digest", () => {
  const valid = stringifyJson(FIXTURES.TRANSFER);
  const digest = (extra) => {
    const r = preAdmit(valid.replace(/}$/, `,"x":${extra}}`), lookup);
    assert.ok(r.ok, extra);
    return r.digest;
  };
  const all = [digest("1e400"), digest("1e401"), digest("-1e400"), digest("1e309"), digest("1.7976931348623157e308"), digest('"1e400"'), digest("null"), digest("0")];
  assert.equal(new Set(all).size, all.length); // Infinity-collapse would merge the first four
  assert.equal(digest("1e400"), digest("1e400"));
  assert.equal(stringifyJson(parseJson('{"x":1e400}')), '{"x":1e400}'); // wire round trip is exact
});

test("10.0 and 1e3 keep their documented treatment: non-integer tokens, INVALID_FIELD as amount, valid as extras", () => {
  const valid = stringifyJson(FIXTURES.TRANSFER);
  for (const token of ["10.0", "1e3"]) {
    assert.equal(preAdmit(valid.replace("15000", token), lookup).body.error, "INVALID_FIELD", token);
    assert.equal(preAdmit(valid.replace(/}$/, `,"x":${token}}`), lookup).ok, true, token);
  }
});

test("body-level errors are MALFORMED_JSON 400", () => {
  for (const text of ["", "{", "[]", "[1]", "null", "42", '"str"', "true", "NaN", '{"a":NaN}', '{"a":Infinity}', "{'a':1}", '{"a":1,}']) {
    assert.deepEqual(preAdmit(text, lookup), { ok: false, status: 400, body: { error: "MALFORMED_JSON" } }, JSON.stringify(text));
  }
});

test("state checks: session and account membership", () => {
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.session_id = "S-9"; })), "UNKNOWN_SESSION");
  assert.equal(errorOf(edit("SESSION_END", (e) => { e.session_id = "S-9"; })), "UNKNOWN_SESSION");
  assert.equal(errorOf(edit("SESSION_START", (e) => { e.session_id = "S-9"; })), null); // START creates the session
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.account_id = "A-404"; })), "UNKNOWN_ACCOUNT");
  assert.equal(errorOf(edit("SALARY_CREDIT", (e) => { e.account_id = "A-404"; })), "UNKNOWN_ACCOUNT");
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.rail = "INTERNAL"; e.counterparty.account_id = "A-404"; })), "UNKNOWN_ACCOUNT");
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.rail = "INTERNAL"; e.counterparty.account_id = "A-2"; })), null);
  assert.equal(errorOf(edit("TRANSFER", (e) => { e.rail = "RTGS"; e.counterparty.account_id = "A-404"; })), null); // only INTERNAL is checked
  assert.equal(errorOf(edit("LOGIN", (e) => { e.customer.id = "C-404"; })), null); // non-money events carry no account
  assert.equal(stateError({ type: "TRANSFER" }, null), "UNKNOWN_SESSION");
});

test("syntactic errors never consult session state; state errors never precede them", () => {
  let lookups = 0;
  const spy = (sid) => { lookups++; return lookup(sid); };
  const broken = edit("TRANSFER", (e) => { e.session_id = "S-9"; e.amount = 0n; }); // also UNKNOWN_SESSION
  assert.equal(preAdmit(stringifyJson(broken), spy).body.error, "INVALID_FIELD");
  assert.equal(lookups, 0);
  assert.equal(preAdmit("{", spy).body.error, "MALFORMED_JSON");
  assert.equal(lookups, 0);
  assert.equal(preAdmit(stringifyJson(FIXTURES.TRANSFER), spy).ok, true);
  assert.equal(lookups, 1);
});

test("rejected requests are never admitted; corrected delivery of same seq is accepted", () => {
  const admitted = [];
  const gate = (event) => {
    const r = send(event);
    if (r.ok) admitted.push(r.event.seq);
    return r;
  };
  const broken = structuredClone(FIXTURES.TRANSFER);
  broken.account_id = "A-404";
  assert.equal(gate(broken).body.error, "UNKNOWN_ACCOUNT");
  broken.amount = 0n;
  assert.equal(gate(broken).body.error, "INVALID_FIELD");
  assert.deepEqual(admitted, []);
  assert.equal(gate(FIXTURES.TRANSFER).ok, true); // same seq, corrected
  assert.deepEqual(admitted, [2n]);
});

test("payload identity: key order and whitespace do not matter; content does", () => {
  const a = `{"session_id":"S-1","seq":2,"type":"SIM_SWAP","ts":"${TS}","received_at":"${TS}","customer":${stringifyJson(customer())}}`;
  const b = a.replace(/,/g, " ,\n  ").replace(/\{/g, "{\n  ").replace(/\}/g, "\n}"); // whitespace outside strings only
  const reversed = stringifyJson(Object.fromEntries(Object.entries(parseJson(a)).reverse()));
  const ra = preAdmit(a, lookup);
  const rb = preAdmit(b, lookup);
  const rc = preAdmit(reversed, lookup);
  assert.ok(ra.ok && rb.ok && rc.ok);
  assert.equal(ra.digest, rb.digest);
  assert.equal(ra.digest, rc.digest);
  const withExtra = parseJson(a);
  withExtra.extra = "x";
  assert.notEqual(digestOf(withExtra), ra.digest); // extras ignored by banking, kept by identity
  const edited = parseJson(a);
  edited.customer.home_geo = "Dhaka";
  assert.notEqual(digestOf(edited), ra.digest);
});

test("payload identity: null/absent/empty memo differ; 1, 1.5, true, '1' differ", () => {
  const base = structuredClone(FIXTURES.TRANSFER);
  const absent = structuredClone(base);
  delete absent.memo;
  const digests = new Set([digestOf(absent), digestOf({ ...base, memo: null }), digestOf({ ...base, memo: "" })]);
  assert.equal(digests.size, 3);
  const withX = (x) => digestOf({ ...base, x });
  assert.equal(new Set([withX(1n), withX(1.5), withX(true), withX("1")]).size, 4);
  assert.notEqual(canonicalJson({ a: [1n, 2n] }), canonicalJson({ a: [2n, 1n] })); // array order is identity
  assert.equal(canonicalJson({ b: 1n, a: 2n }), canonicalJson({ a: 2n, b: 1n }));
});

test("hostile identifiers: prototype keys are not fields", () => {
  const text = `{"__proto__":{"seq":1},"session_id":"S-1","type":"SESSION_END","ts":"${TS}","received_at":"${TS}"}`;
  assert.equal(preAdmit(text, lookup).body?.error, "MISSING_FIELD"); // seq comes only from own properties
  assert.equal(validateEvent(Object.create({ seq: 1n })), "MISSING_FIELD");
});

test("identity ignores only the top-level received_at (organizer clarification 3)", () => {
  const body = (o = {}) => stringifyJson({ session_id: "S-1", seq: 2n, type: "SIM_SWAP", ts: TS, received_at: "2026-12-10T23:00:03+06:00", customer: customer(), ...o });
  const id = (text) => { const r = preAdmit(text, lookup); assert.ok(r.ok, text); return r.digest; };
  const base = id(body());
  assert.equal(id(body({ received_at: "2026-12-11T09:00:00+06:00" })), base); // only received_at differs
  assert.notEqual(id(body({ ts: "2026-12-10T22:59:59+06:00" })), base);
  assert.notEqual(id(body({ customer: { ...customer(), received_at: "x" } })), base); // nested received_at is data
  const nestedA = id(body({ customer: { ...customer(), received_at: "x" } }));
  const nestedB = id(body({ customer: { ...customer(), received_at: "y" } }));
  assert.notEqual(nestedA, nestedB);
  assert.notEqual(id(body({ extra: 9007199254740993n })), id(body({ extra: 9007199254740992n }))); // exact large integers
  assert.notEqual(id(body({ extra: 1n })), base); // extras still count
  assert.equal(DIGEST_VERSION, 2);
});
