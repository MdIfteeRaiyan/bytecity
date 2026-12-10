// Independent oracle for Rule Language §1.5, §1.6 and §2. ROWS is typed by hand from the PDF keyword
// table; expectations are written out as literals, never derived from src/features.js.
import test from "node:test";
import assert from "node:assert/strict";
import { FEATURES, EVENT_FIELDS, BUILTINS, KEYWORDS, computeFeature, readFact } from "../src/features.js";

const BASE_MS = Date.parse("2026-12-10T23:00:00+06:00");
const T = (sec) => new Date(BASE_MS + sec * 1000 + 6 * 3600 * 1000).toISOString().slice(0, 19) + "+06:00";

const OUT_T = ["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY"];
const ALL_T = ["LOGIN", "DEVICE_CHANGE", "SIM_SWAP", "PASSWORD_RESET", "BENEFICIARY_ADD", ...OUT_T, "SALARY_CREDIT", "REMITTANCE_IN", "ANALYST_VERDICT"];
const row = (kw, key, types, mode, win, cur, o = {}) => ({ kw: `f.${kw}`, key, types, mode, win, cur, ...o });

// key: A account_id, C customer.id, D device_id, Card card_id, P counterparty.account_id
const ROWS = [
  row("agents_90m", "A", ["MFS_CASHOUT"], "distinct", 90, true, { field: "agent" }),
  row("bills_20m", "A", ["BILL_PAY"], "count", 20, false),
  row("card_30m", "Card", ["CARD_TXN"], "count", 30, false),
  row("card_cnt_5m", "Card", ["CARD_TXN"], "count", 5, false),
  row("card_count_10m", "Card", ["CARD_TXN"], "count", 10, false),
  row("card_max_120m", "Card", ["CARD_TXN"], "max", 120, true, { field: "amount" }),
  row("card_max_30m", "Card", ["CARD_TXN"], "max", 30, false, { field: "amount" }),
  row("card_txn_15m", "Card", ["CARD_TXN"], "count", 15, false),
  row("cash_count_60m", "C", ["MFS_CASHOUT"], "count", 60, false),
  row("cash_max_45m", "A", ["MFS_CASHOUT"], "max", 45, false, { field: "amount" }),
  row("cashouts_10m", "A", ["MFS_CASHOUT"], "count", 10, false),
  row("cp_senders_30m", "P", ["TRANSFER"], "distinct", 30, true, { field: "account" }),
  row("cust_amt_60m", "C", ["TRANSFER", "LOGIN"], "sum", 60, false, { field: "amount" }),
  row("dev_big_60m", "D", ["TRANSFER", "MFS_CASHOUT"], "count", 60, false, { filter: "big" }),
  row("dev_fail_30m", "D", ["LOGIN"], "count", 30, false, { filter: "failed" }),
  row("dev_people_60m", "D", ["LOGIN", "TRANSFER"], "distinct", 60, false, { field: "customer" }),
  row("devices_60m", "C", ["LOGIN"], "distinct", 60, false, { field: "device" }),
  row("failed_25m", "C", ["LOGIN"], "count", 25, false, { filter: "failed" }),
  ...[20, 30, 45, 60].map((n) => row(`failed_logins_${n}m`, "C", ["LOGIN"], "count", n, false, { filter: "failed" })),
  row("last_memo", "A", ["TRANSFER"], "latest", undefined, false, { field: "memo" }),
  row("last_out_memo", "A", ["TRANSFER", "MFS_CASHOUT"], "latest", undefined, false, { field: "memo" }),
  row("last_reset_method", "C", ["PASSWORD_RESET"], "latest", undefined, false, { field: "method" }),
  row("mins_since_device_change", "C", ["DEVICE_CHANGE"], "since", undefined, false),
  row("mins_since_fail", "C", ["LOGIN"], "since", undefined, false, { filter: "failed" }),
  row("mins_since_login", "C", ["LOGIN"], "since", undefined, false, { filter: "success" }),
  row("mins_since_out", "A", OUT_T, "since", undefined, false),
  row("mins_since_reset", "C", ["PASSWORD_RESET"], "since", undefined, false),
  row("mins_since_sim_swap", "C", ["SIM_SWAP"], "since", undefined, false),
  row("new_device", "C", ["DEVICE_CHANGE"], "latest", undefined, false, { field: "newDevice" }),
  row("out_cnt_60m", "A", OUT_T, "count", 60, false),
  ...[10, 15, 20, 25, 30].map((n) => row(`out_count_${n}m`, "A", OUT_T, "count", n, false)),
  row("out_new_sum_90m", "A", ["TRANSFER"], "sum", 90, false, { field: "amount", filter: "newPayee" }),
  row("out_sum_30m_inc", "A", OUT_T, "sum", 30, true, { field: "amount" }),
  ...[15, 30, 60, 90].map((n) => row(`out_sum_${n}m`, "A", OUT_T, "sum", n, false, { field: "amount" })),
  row("payers_60m", "P", ["TRANSFER"], "distinct", 60, false, { field: "account" }),
  row("senders_15m", "P", ["TRANSFER"], "distinct", 15, true, { field: "account" }),
  row("senders_to_cp_60m", "P", ["TRANSFER"], "distinct", 60, true, { field: "account" }),
  row("small_card_10m", "Card", ["CARD_TXN"], "count", 10, false, { filter: "small" }),
  row("tr_max_60m", "A", ["TRANSFER"], "max", 60, false, { field: "amount" }),
];
const INCLUSIVE = ["f.agents_90m", "f.card_max_120m", "f.cp_senders_30m", "f.out_sum_30m_inc", "f.senders_15m", "f.senders_to_cp_60m"];

// ---- event builder: "fat" events carry every field; defaults never equal the key value "K1" ----
const KEY_PARAM = { A: "account", C: "customer", D: "device", Card: "card", P: "payee" };
const KEY_PATH = { A: "account_id", C: "customer.id", D: "device_id", Card: "card_id", P: "counterparty.account_id" };
const OMIT = {
  account: (e) => delete e.account_id, customer: (e) => delete e.customer.id, device: (e) => delete e.device_id,
  card: (e) => delete e.card_id, payee: (e) => delete e.counterparty.account_id, amount: (e) => delete e.amount,
  success: (e) => delete e.success, firstSeen: (e) => delete e.counterparty.first_seen, memo: (e) => delete e.memo,
  method: (e) => delete e.method, newDevice: (e) => delete e.new_device_id,
};
function ev(type, sec, p = {}) {
  const v = { account: "OTHER-A", customer: "OTHER-C", device: "OTHER-D", card: "OTHER-K", payee: "OTHER-P", agent: "OTHER-G", amount: 1n, success: true, firstSeen: "2026-12-01", ...p };
  const e = {
    type, ts: T(sec), customer: { id: v.customer }, account_id: v.account, device_id: v.device, card_id: v.card,
    counterparty: { account_id: v.payee, first_seen: v.firstSeen }, agent_id: v.agent, amount: v.amount, success: v.success,
  };
  if ("memo" in p) e.memo = p.memo;
  if ("method" in p) e.method = p.method;
  if ("newDevice" in p) e.new_device_id = p.newDevice;
  for (const name of p.omit ?? []) OMIT[name](e);
  return Object.assign(e, p.extra);
}
const baseAmount = (r) => (r.filter === "big" ? 10000n : r.filter === "small" ? 100n : 1n);
const qual = (r) => ({ success: r.filter !== "failed", firstSeen: r.filter === "newPayee" ? null : "2026-12-01" });
const unqual = (r) => ({
  success: r.filter === "failed", firstSeen: "2026-12-01",
  ...(r.filter === "big" ? { amount: 9999n } : r.filter === "small" ? { amount: 101n } : {}),
});
const q = (r, sec, p = {}, type = r.types[0]) => ev(type, sec, { [KEY_PARAM[r.key]]: "K1", amount: baseAmount(r), ...qual(r), ...p });
const kp = (r) => KEY_PARAM[r.key];
const V = (r, n) => (r.mode === "distinct" ? `v-${n}` : BigInt(n));
const val = (r, v) => (r.field ? { [r.field]: v } : {});
const F = (r, cur, hist) => computeFeature(r.kw, cur, hist);

function windowedHistory(r) {
  const W = r.win * 60;
  const K = kp(r);
  return [
    q(r, -(W + 1), val(r, V(r, 1000))), //                      one second outside the window: excluded
    q(r, -W, val(r, V(r, 5))), //                               exactly W minutes: included
    q(r, -30, val(r, V(r, 7))),
    q(r, -29, val(r, V(r, 7))), //                              same value again (distinct counts once)
    q(r, -28, { ...val(r, V(r, 2000)), [K]: "K2" }), //         different key
    q(r, -27, val(r, V(r, 2000)), "SALARY_CREDIT"), //          non-qualifying type
    q(r, -26, { ...val(r, V(r, 2000)), omit: [K] }), //         past event without the key never counts
    ...(r.filter ? [q(r, -25, { ...val(r, V(r, 2000)), ...unqual(r) })] : []), // fails the filter
    q(r, -24, { ...val(r, V(r, 11)), extra: { decision: "DECLINE" } }), // declined history still counts
    { type: "RULES_UPDATE", ts: T(-23) }, //                    keyless events are harmless
  ];
}
const counted = { count: 4n, sum: 30n, max: 11n, distinct: 3n }; // 5,7,7,11 -> count 4, sum 30, max 11, distinct {5,7,11}
const withCurrent = { count: 5n, sum: 130n, max: 100n, distinct: 4n }; // current value 100 / "v-100"

for (const r of ROWS) {
  test(`${r.kw}`, async (t) => {
    const K = kp(r);
    const cur = q(r, 0, val(r, V(r, 100)));
    const nonIncl = (m) => (m === "max" ? null : 0n);

    if (["count", "sum", "max", "distinct"].includes(r.mode)) {
      await t.test("window boundary, key, type, filter, declined history", () => {
        assert.equal(F(r, cur, windowedHistory(r)), r.cur ? withCurrent[r.mode] : counted[r.mode]);
      });
      await t.test("empty history", () => {
        const incl = { count: 1n, sum: 100n, max: 100n, distinct: 1n };
        assert.equal(F(r, cur, []), r.cur ? incl[r.mode] : nonIncl(r.mode));
      });
      await t.test("current event of a non-qualifying type is never added", () => {
        const notQualifying = q(r, 0, val(r, V(r, 100)), "SALARY_CREDIT");
        assert.equal(F(r, notQualifying, windowedHistory(r)), counted[r.mode]);
      });
      if (r.mode === "sum" || r.mode === "max") {
        await t.test("integers beyond 2^53 stay exact", () => {
          const hist = [q(r, -2, { amount: 2n ** 70n + 1n }), q(r, -1, { amount: 2n ** 70n })];
          const c = q(r, 0, { amount: 1n });
          const want = r.mode === "sum" ? 2n ** 71n + 1n + (r.cur ? 1n : 0n) : 2n ** 70n + 1n;
          assert.equal(F(r, c, hist), want);
        });
      }
    } else {
      await t.test("no window: ancient events still count; current excluded; empty is missing", () => {
        const isLatest = r.mode === "latest";
        const mk = (sec, p = {}, type) => q(r, sec, { ...(isLatest ? { [r.field]: "old" } : {}), ...p }, type);
        assert.equal(F(r, mk(0, isLatest ? { [r.field]: "cur" } : {}), []), null);
        assert.equal(F(r, mk(0), [mk(-36000)]), isLatest ? "old" : 600n);
      });
    }

    await t.test("absent current key -> null for every mode, even count and sum", () => {
      const noKey = q(r, 0, { ...val(r, V(r, 100)), omit: [K] });
      const hist = r.mode === "latest" || r.mode === "since" ? [q(r, -10, val(r, "x"))] : windowedHistory(r);
      assert.equal(F(r, noKey, hist), null);
    });

    await t.test("keys compare strictly: 5 (integer) never equals \"5\"", () => {
      const c = q(r, 0, { ...val(r, V(r, 100)), [K]: "5" });
      const typed = q(r, -10, { ...val(r, V(r, 5)), [K]: 5n });
      assert.deepEqual(F(r, c, [typed]), F(r, c, []));
    });

    await t.test("each listed type contributes; every other event type is ignored", () => {
      const payload = r.mode === "latest" ? { [r.field]: "v" } : val(r, V(r, 5000)); // above the current's 100 so max rows differ
      for (const type of r.types) {
        assert.notDeepEqual(F(r, cur, [q(r, -10, payload, type)]), F(r, cur, []), `${r.kw} should count ${type}`);
      }
      for (const type of ALL_T.filter((x) => !r.types.includes(x))) {
        assert.deepEqual(F(r, cur, [q(r, -10, payload, type)]), F(r, cur, []), `${r.kw} must ignore ${type}`);
      }
    });

    if (r.mode === "latest") {
      await t.test("latest: newest wins; absent or null field does not fall back to older", () => {
        const L = (sec, v, p = {}, type) => q(r, sec, { [r.field]: v, ...p }, type);
        const hist = [L(-3600, "old"), L(-100, "new"), L(-50, "decoy", { [K]: "K2" }), L(-40, "decoy", {}, "SALARY_CREDIT"), L(-30, "decoy", { omit: [K] })];
        assert.equal(F(r, q(r, 0), hist), "new");
        for (const type of r.types) assert.equal(F(r, q(r, 0), [L(-100, "a", {}, r.types[0]), L(-10, "b", {}, type)]), "b");
        assert.equal(F(r, q(r, 0), [L(-100, "old"), q(r, -10, { omit: [r.field] })]), null);
        assert.equal(F(r, q(r, 0), [L(-100, "old"), L(-10, null)]), null);
        assert.equal(F(r, q(r, 0), [L(-10, "")]), "");
        assert.equal(F(r, q(r, 0), [L(-5, "d", { extra: { decision: "DECLINE" } })]), "d");
      });
    }

    if (r.mode === "since") {
      await t.test("since: whole minutes rounded down, latest event wins, decoys ignored", () => {
        const S = (sec, p = {}, type) => q(r, sec, p, type);
        const c = S(0);
        assert.equal(F(r, c, [S(-7200), S(-125)]), 2n);
        for (const [sec, want] of [[-59, 0n], [-60, 1n], [-119, 1n], [-120, 2n], [-36000, 600n]]) assert.equal(F(r, c, [S(sec)]), want, `${sec}s`);
        const decoys = [S(-125), S(-5, { [K]: "K2" }), S(-4, {}, "SALARY_CREDIT"), S(-3, { omit: [K] }), ...(r.filter ? [S(-2, unqual(r))] : [])];
        assert.equal(F(r, c, decoys), 2n);
        assert.equal(F(r, c, [S(-65, { extra: { decision: "DECLINE" } })]), 1n);
        for (const type of r.types) assert.equal(F(r, c, [S(-300, {}, r.types[0]), S(-65, {}, type)]), 1n);
      });
    }

    if (r.filter === "failed" || r.filter === "success") {
      await t.test(`${r.filter} filter is strict: 0, "false", null and absent never match`, () => {
        const want = r.mode === "count" ? 0n : null;
        const wrong = r.filter === "failed"
          ? [{ success: 0n }, { success: "false" }, { success: null }, { omit: ["success"] }, { success: true }]
          : [{ success: 1n }, { success: "true" }, { success: null }, { omit: ["success"] }, { success: false }];
        for (const p of wrong) assert.equal(F(r, q(r, 0), [q(r, -10, p)]), want, JSON.stringify(p, (_, x) => (typeof x === "bigint" ? `${x}n` : x)));
      });
    }
    if (r.filter === "big") {
      await t.test("big means amount >= 10000 (integers only)", () => {
        const c = q(r, 0);
        const cases = [[{ amount: 9999n }, 0n], [{ omit: ["amount"] }, 0n], [{ amount: "10000" }, 0n], [{ amount: 10000n }, 1n], [{ amount: 2n ** 70n }, 1n]];
        for (const [p, want] of cases) assert.equal(F(r, c, [q(r, -10, p)]), want);
      });
    }
    if (r.filter === "small") {
      await t.test("small means amount <= 100 (integers only)", () => {
        const c = q(r, 0);
        const cases = [[{ amount: 101n }, 0n], [{ omit: ["amount"] }, 0n], [{ amount: "50" }, 0n], [{ amount: 100n }, 1n], [{ amount: 1n }, 1n]];
        for (const [p, want] of cases) assert.equal(F(r, c, [q(r, -10, p)]), want);
      });
    }
    if (r.filter === "newPayee") {
      await t.test("new payee means first_seen null or absent", () => {
        const c = q(r, 0);
        const cases = [[{ firstSeen: "2026-12-01" }, 0n], [{ firstSeen: null }, 5n], [{ omit: ["firstSeen"] }, 5n]];
        for (const [p, want] of cases) assert.equal(F(r, c, [q(r, -10, { amount: 5n, ...p })]), want);
      });
    }
  });
}

test("f.cust_amt_60m: events without amount are skipped; other money types are not added", () => {
  const r = ROWS.find((x) => x.kw === "f.cust_amt_60m");
  const hist = [
    q(r, -10, { amount: 5n }, "TRANSFER"), q(r, -9, { omit: ["amount"] }, "LOGIN"), q(r, -8, { amount: 7n }, "LOGIN"),
    q(r, -7, { omit: ["amount"] }, "TRANSFER"), q(r, -6, { amount: 100n }, "MFS_CASHOUT"),
  ];
  assert.equal(F(r, q(r, 0), hist), 12n);
});

test("registry equals the hand-typed table: 49 features, keys, types, modes, windows, inclusion", () => {
  assert.equal(ROWS.length, 49);
  assert.equal(new Set(ROWS.map((r) => r.kw)).size, 49);
  assert.deepEqual(Object.keys(FEATURES).sort(), ROWS.map((r) => r.kw).sort());
  for (const r of ROWS) {
    const f = FEATURES[r.kw];
    assert.equal(f.key, KEY_PATH[r.key], r.kw);
    assert.deepEqual([...f.types].sort(), [...r.types].sort(), r.kw);
    assert.equal(f.mode, r.mode, r.kw);
    assert.equal(f.window, r.win ?? null, r.kw);
    assert.equal(f.includeCurrent, r.cur, r.kw);
  }
});

test("exactly six features include the current event", () => {
  assert.deepEqual(ROWS.filter((r) => r.cur).map((r) => r.kw).sort(), [...INCLUSIVE].sort());
  assert.deepEqual(Object.entries(FEATURES).filter(([, f]) => f.includeCurrent).map(([k]) => k).sort(), [...INCLUSIVE].sort());
});

// ---- eight built-in facts ----
const out = (type, sec, p = {}) => ({ type, ts: T(sec), account_id: "A-1", amount: 100n, customer: { id: "C-1", home_geo: "Dhaka", avg_monthly_out: 30000n }, geo: "Dhaka", counterparty: { account_id: "X-9", first_seen: null }, ...p });
const bi = (name, e, hist = [], balances = new Map([["A-1", 80000n]]), fraud = new Set()) => readFact(name, e, hist, balances, fraud);

test("built-ins are exactly the eight in the table", () => {
  assert.deepEqual([...BUILTINS].sort(), ["account.balance", "counterparty.confirmed_fraud", "counterparty.first_seen_days", "counterparty.is_new", "counterparty.mins_since_beneficiary_add", "txn.amount_pct_of_monthly_avg", "txn.geo_is_home", "txn.hour"]);
});

test("account.balance: pre-event available balance, money-out events only", () => {
  for (const type of OUT_T) assert.equal(bi("account.balance", out(type, 0)), 80000n, type);
  for (const type of ["SALARY_CREDIT", "REMITTANCE_IN", "LOGIN", "SIM_SWAP"]) assert.equal(bi("account.balance", out(type, 0)), null, type);
  assert.equal(bi("account.balance", out("TRANSFER", 0, { account_id: "A-404" })), null);
  assert.equal(bi("account.balance", out("TRANSFER", 0), [], new Map([["A-1", 0n]])), 0n);
});

test("txn.hour: Dhaka wall clock 0-23, money-out only", () => {
  for (const [ts, want] of [["2026-12-10T00:00:00+06:00", 0n], ["2026-12-10T05:59:59+06:00", 5n], ["2026-12-10T09:30:00+06:00", 9n], ["2026-12-10T23:59:59+06:00", 23n]]) {
    for (const type of OUT_T) assert.equal(bi("txn.hour", out(type, 0, { ts })), want, `${type} ${ts}`);
  }
  assert.equal(bi("txn.hour", out("SALARY_CREDIT", 0)), null);
  assert.equal(bi("txn.hour", out("LOGIN", 0)), null);
});

test("txn.geo_is_home: exact string match; missing when the event carries no geo", () => {
  assert.equal(bi("txn.geo_is_home", out("TRANSFER", 0)), true);
  assert.equal(bi("txn.geo_is_home", out("MFS_CASHOUT", 0, { geo: "Rajshahi" })), false);
  assert.equal(bi("txn.geo_is_home", out("TRANSFER", 0, { geo: "dhaka" })), false); // case-sensitive
  assert.equal(bi("txn.geo_is_home", out("TRANSFER", 0, { geo: "Dhaka " })), false); // no trimming
  assert.equal(bi("txn.geo_is_home", out("TRANSFER", 0, { geo: "", customer: { id: "C", home_geo: "" } })), true); // "" is present
  const noGeo = out("CARD_TXN", 0);
  delete noGeo.geo;
  assert.equal(bi("txn.geo_is_home", noGeo), null);
  assert.equal(bi("txn.geo_is_home", out("SALARY_CREDIT", 0)), null);
});

test("txn.amount_pct_of_monthly_avg: floor(amount*100/max(1,avg))", () => {
  const e = (amount, avg, type = "TRANSFER") => out(type, 0, { amount, customer: { id: "C", avg_monthly_out: avg } });
  assert.equal(bi("txn.amount_pct_of_monthly_avg", e(15000n, 30000n)), 50n);
  assert.equal(bi("txn.amount_pct_of_monthly_avg", e(100n, 30000n)), 0n);
  assert.equal(bi("txn.amount_pct_of_monthly_avg", e(10n, 7n)), 142n); // 1000/7 floors
  assert.equal(bi("txn.amount_pct_of_monthly_avg", e(250n, 100n)), 250n);
  assert.equal(bi("txn.amount_pct_of_monthly_avg", e(5n, 0n)), 500n); // avg 0 -> divisor 1
  assert.equal(bi("txn.amount_pct_of_monthly_avg", e(5n, 1n)), 500n);
  assert.equal(bi("txn.amount_pct_of_monthly_avg", e(2n ** 70n, 3n)), (2n ** 70n * 100n) / 3n);
  for (const type of OUT_T) assert.equal(bi("txn.amount_pct_of_monthly_avg", e(1n, 1n, type)), 100n, type);
  assert.equal(bi("txn.amount_pct_of_monthly_avg", e(1n, 1n, "SALARY_CREDIT")), null);
  assert.equal(bi("txn.amount_pct_of_monthly_avg", out("TRANSFER", 0, { customer: { id: "C" } })), null); // no avg_monthly_out
});

test("counterparty.is_new: first_seen null, transfers only", () => {
  assert.equal(bi("counterparty.is_new", out("TRANSFER", 0)), true);
  assert.equal(bi("counterparty.is_new", out("TRANSFER", 0, { counterparty: { account_id: "X", first_seen: "2026-12-01" } })), false);
  for (const type of ["MFS_CASHOUT", "CARD_TXN", "BILL_PAY", "SALARY_CREDIT", "LOGIN"]) assert.equal(bi("counterparty.is_new", out(type, 0)), null, type);
});

test("counterparty.first_seen_days: calendar days in Dhaka, not elapsed time", () => {
  const e = (ts, first_seen, type = "TRANSFER") => out(type, 0, { ts, counterparty: { account_id: "X", first_seen } });
  assert.equal(bi("counterparty.first_seen_days", e("2026-12-10T23:59:59+06:00", "2026-12-10")), 0n);
  assert.equal(bi("counterparty.first_seen_days", e("2026-12-10T00:00:01+06:00", "2026-12-09")), 1n); // one second past midnight is still 1 day
  assert.equal(bi("counterparty.first_seen_days", e("2026-12-10T12:00:00+06:00", "2026-11-10")), 30n);
  assert.equal(bi("counterparty.first_seen_days", e("2027-01-02T10:00:00+06:00", "2026-12-31")), 2n);
  assert.equal(bi("counterparty.first_seen_days", e("2028-03-01T10:00:00+06:00", "2028-02-28")), 2n); // leap year
  assert.equal(bi("counterparty.first_seen_days", e("2026-12-10T10:00:00+06:00", null)), null);
  assert.equal(bi("counterparty.first_seen_days", e("2026-12-10T10:00:00+06:00", "2026-12-01", "CARD_TXN")), null);
});

test("counterparty.confirmed_fraud: session payee set, transfers only", () => {
  const fraud = new Set(["X-9"]);
  assert.equal(bi("counterparty.confirmed_fraud", out("TRANSFER", 0), [], new Map(), fraud), true);
  assert.equal(bi("counterparty.confirmed_fraud", out("TRANSFER", 0, { counterparty: { account_id: "X-1", first_seen: null } }), [], new Map(), fraud), false);
  assert.equal(bi("counterparty.confirmed_fraud", out("TRANSFER", 0), [], new Map(), new Set()), false);
  assert.equal(bi("counterparty.confirmed_fraud", out("MFS_CASHOUT", 0), [], new Map(), fraud), null);
});

test("counterparty.mins_since_beneficiary_add: latest add by same customer for same payee", () => {
  const add = (sec, cust, acct) => ({ type: "BENEFICIARY_ADD", ts: T(sec), customer: { id: cust }, beneficiary: { account_id: acct } });
  const cur = out("TRANSFER", 0);
  const hist = [add(-7200, "C-1", "X-9"), add(-185, "C-1", "X-9"), add(-100, "C-2", "X-9"), add(-90, "C-1", "X-8"), out("TRANSFER", -50)];
  assert.equal(bi("counterparty.mins_since_beneficiary_add", cur, hist), 3n); // 185s, the latest matching add
  assert.equal(bi("counterparty.mins_since_beneficiary_add", cur, [add(-60, "C-1", "X-9")]), 1n);
  assert.equal(bi("counterparty.mins_since_beneficiary_add", cur, [add(-59, "C-1", "X-9")]), 0n);
  assert.equal(bi("counterparty.mins_since_beneficiary_add", cur, [add(-100, "C-2", "X-9"), add(-90, "C-1", "X-8")]), null);
  assert.equal(bi("counterparty.mins_since_beneficiary_add", cur, [add(-100, "C-1", 9n)]), null); // strict types
  assert.equal(bi("counterparty.mins_since_beneficiary_add", cur, []), null);
  assert.equal(bi("counterparty.mins_since_beneficiary_add", out("MFS_CASHOUT", 0), hist), null);
});

// ---- 36 event paths ----
const PATHS = `type amount account_id customer.id customer.segment customer.age_band
customer.account_age_days customer.last_active_days customer.avg_monthly_out
customer.home_geo geo device_id rail memo counterparty.account_id
counterparty.bank counterparty.name counterparty.first_seen agent_id card_id
merchant.id merchant.category merchant.country entry_mode biller_category
source source_country success old_device_id new_device_id method
beneficiary.account_id beneficiary.bank beneficiary.name ref_seq verdict`.split(/\s+/);
const SPECIAL = { amount: 7n, "customer.account_age_days": 0n, "customer.last_active_days": 0n, "customer.avg_monthly_out": 0n, success: false, ref_seq: 9n };
function fatEvent() {
  const e = { ts: T(0) };
  for (const p of PATHS) {
    const parts = p.split(".");
    let o = e;
    for (const part of parts.slice(0, -1)) o = o[part] ??= {};
    o[parts.at(-1)] = p in SPECIAL ? SPECIAL[p] : `${p}-value`;
  }
  return e;
}
const read = (name, e) => readFact(name, e, [], new Map(), new Set());

test("there are exactly 36 event paths and the registry matches the table", () => {
  assert.equal(PATHS.length, 36);
  assert.deepEqual([...EVENT_FIELDS].sort(), [...PATHS].sort());
  assert.equal(KEYWORDS.size, 36 + 8 + 49);
});

test("every event.<path> reads the field; absent and null are missing; falsy values and \"\" are present", () => {
  for (const p of PATHS) {
    const e = fatEvent();
    assert.equal(read(`event.${p}`, e), p in SPECIAL ? SPECIAL[p] : `${p}-value`, p);
    const parts = p.split(".");
    const parent = parts.slice(0, -1).reduce((o, k) => o[k], e);
    parent[parts.at(-1)] = null;
    assert.equal(read(`event.${p}`, e), null, `${p} null`);
    delete parent[parts.at(-1)];
    assert.equal(read(`event.${p}`, e), null, `${p} absent`);
    parent[parts.at(-1)] = "";
    assert.equal(read(`event.${p}`, e), "", `${p} empty string`);
  }
});

test("event reads are per event type: fields the event lacks are missing", () => {
  const login = { type: "LOGIN", ts: T(0), customer: { id: "C-1" }, device_id: "D-1", geo: "Dhaka", success: false };
  assert.equal(read("event.success", login), false);
  assert.equal(read("event.amount", login), null);
  assert.equal(read("event.merchant.country", login), null);
  assert.equal(read("event.type", login), "LOGIN");
});

test("anything the table does not define is missing, never computed", () => {
  const e = fatEvent();
  e.type = "TRANSFER";
  const names = ["f.out_count_5m", "f.out_count_999m", "f.failed_logins_15m", "f.out_sum_45m", "f.card_30", "f.risk_score", "f.", "f", "account.risk", "txn.minute", "counterparty.name", "event.", "event.foo", "event.customer", "event.counterparty", "event.merchant", "event.memo.length", "event.customer.id.x", "event.tags.0", "", "constructor", "toString", "__proto__", "event.__proto__", "event.constructor", "f.__proto__", "f.constructor"];
  for (const name of names) assert.equal(read(name, e), null, name);
});
