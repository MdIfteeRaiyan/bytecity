import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { FEATURES, computeFeature, readFact } from "../src/features.js";
import { evalLeaf, evaluate, referencedFacts } from "../src/conditions.js";
import { parseJson } from "../src/json.js";
import { createServer } from "../src/server.js";

const BASE = Date.parse("2026-12-10T23:00:00+06:00");
const iso = (min) => {
  const d = new Date(BASE + min * 60000 + 6 * 3600000); // shift to +06:00 wall clock
  return d.toISOString().slice(0, 19) + "+06:00";
};
const event = (type, minute, fields = {}) => ({ type, ts: iso(minute), ...fields });

test("registry has 49 features", () => assert.equal(Object.keys(FEATURES).length, 49));

test("inclusive current and window boundary", () => {
  const current = event("TRANSFER", 30, { account_id: "A", amount: 40n });
  const history = [
    event("TRANSFER", 0, { account_id: "A", amount: 10n }),
    event("TRANSFER", -1, { account_id: "A", amount: 20n }),
    event("TRANSFER", 20, { account_id: "B", amount: 99n }),
  ];
  assert.equal(computeFeature("f.out_sum_30m", current, history), 10n);
  assert.equal(computeFeature("f.out_sum_30m_inc", current, history), 50n);
  assert.equal(computeFeature("f.out_count_30m", current, history), 1n);
  assert.equal(computeFeature("f.card_30m", current, history), null);
  assert.equal(computeFeature("f.out_count_999m", current, history), null);
});

test("payee distinct", () => {
  const current = event("TRANSFER", 30, { account_id: "A", counterparty: { account_id: "X" } });
  const history = [
    event("TRANSFER", 10, { account_id: "B", counterparty: { account_id: "X" } }),
    event("TRANSFER", 11, { account_id: "B", counterparty: { account_id: "X" } }),
  ];
  assert.equal(computeFeature("f.cp_senders_30m", current, history), 2n);
  assert.equal(computeFeature("f.payers_60m", current, history), 1n);
});

test("latest with missing memo does not backtrack", () => {
  const current = event("TRANSFER", 30, { account_id: "A" });
  const history = [
    event("TRANSFER", 1, { account_id: "A", memo: "hello" }),
    event("TRANSFER", 2, { account_id: "A" }),
  ];
  assert.equal(computeFeature("f.last_memo", current, history), null);
});

test("official Night 0 facts", (t) => {
  const path = "problem_set/Night_Watch_Night_0.json";
  if (!existsSync(path)) return t.skip("extract official pack locally");
  const { deliveries } = parseJson(readFileSync(path, "utf8"));
  const history = deliveries.slice(0, 5).map((d) => d.event);
  const e = deliveries[5].event;
  const expected = deliveries[5].body.facts;
  const actual = Object.fromEntries(
    Object.keys(expected).map((k) => [k, readFact(k, e, history, new Map([["A-113", 80000n]]), new Set())]),
  );
  assert.deepEqual(actual, expected);
});

test("day count, integer width, hour", () => {
  const amount = 2n ** 40n;
  const e = event("TRANSFER", 61, {
    account_id: "A",
    amount,
    customer: { avg_monthly_out: 0n, id: "C" },
    counterparty: { account_id: "X", first_seen: "2026-12-10" },
  });
  assert.equal(readFact("txn.hour", e, [], new Map(), new Set()), 0n);
  assert.equal(readFact("counterparty.first_seen_days", e, [], new Map(), new Set()), 1n);
  assert.equal(readFact("txn.amount_pct_of_monthly_avg", e, [], new Map(), new Set()), amount * 100n);
});

test("operators", () => {
  for (const op of ["eq", "neq", "in", "not_in", "gt", "contains_any"]) assert.equal(evalLeaf(null, op, []), false);
  assert.equal(evalLeaf(true, "eq", 1n), false);
  assert.equal(evalLeaf(true, "neq", 1n), false);
  assert.equal(evalLeaf(true, "not_in", [1n]), true);
  assert.equal(evalLeaf(1n, "eq", 1.5), false); // integer vs non-integer number: type mismatch
  assert.equal(evalLeaf(2n ** 60n, "gt", 2n ** 60n - 1n), true);
  assert.equal(evalLeaf("CAFÉ", "contains_any", ["café"]), true);
  assert.equal(evalLeaf("", "contains_any", [""]), true);
  assert.equal(evalLeaf("x", "contains_any", []), false);
  assert.equal(evalLeaf(null, "is_missing"), true);
  assert.equal(evaluate({ not: { fact: "m", op: "eq", value: 1n } }, () => null), true);
  assert.equal(evaluate({ all: [] }, () => null), true);
  assert.equal(evaluate({ any: [] }, () => null), false);
  assert.deepEqual(referencedFacts({ all: [{ fact: "x" }, { not: { fact: "y" } }] }), new Set(["x", "y"]));
});

test("GET /health returns 200 {status:ok}; unknown path 404", async () => {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: "ok" });
    assert.equal((await fetch(`${base}/decide`, { method: "POST", body: "{}" })).status, 404);
  } finally {
    server.close();
  }
});
