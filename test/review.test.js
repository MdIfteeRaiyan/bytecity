// Slice 10: independent reviewer tests. Expectations are hand-authored from the Problem Statement and Rule Language
// text (not from the implementation) and run through the real HTTP service. No official fixture is used.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createServer } from "../src/server.js";
import { createEngine } from "../src/engine.js";
import { parseJson } from "../src/json.js";
import { startText, transferText, salaryText, loginText, updateText, verdictText, BAD_RULE, TS } from "./support.js";

async function boot() {
  const server = createServer({ engine: createEngine({ dbPath: ":memory:" }) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const agent = new http.Agent({ keepAlive: true });
  const post = (text) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server.address().port, method: "POST", path: "/decide", agent, headers: { "content-length": Buffer.byteLength(text) } }, (res) => {
      const c = [];
      res.on("data", (x) => c.push(x));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(c).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(text);
  });
  const json = async (text) => { const r = await post(text); return { status: r.status, ...parseJson(r.body) }; };
  return { post, json, close: () => new Promise((r) => { agent.destroy(); server.closeAllConnections(); server.close(r); }) };
}
const at = (min, sec = 0) => `2026-12-10T${String(22 + Math.floor((30 + min) / 60)).padStart(2, "0")}:${String((30 + min) % 60).padStart(2, "0")}:${String(sec).padStart(2, "0")}+06:00`;
const rule = (id, text, priority = 1, enabled = true) => ({ id, priority, enabled, text });
const R_CNT = rule("R-CNT", "If this account already made 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, hold it for the analysts as mule activity, and keep checking the rest.");

test("window is [ts-10min, ts] inclusive, current event excluded, facts echo the count", async () => {
  const s = await boot();
  try {
    await s.post(startText("W-1", { rules: [R_CNT] }));
    const first = await s.json(transferText("W-1", 2, 10, { ts: at(0, 0) }));
    assert.deepEqual([first.decision, first.facts], ["APPROVE", { "f.out_count_10m": 0n }]); // current event does not count
    const edge = await s.json(transferText("W-1", 3, 10, { ts: at(10, 0) })); // exactly 10 min later: included
    assert.deepEqual([edge.decision, edge.matched_rules, edge.facts], ["HOLD", ["R-CNT"], { "f.out_count_10m": 1n }]);
    await s.post(startText("W-2", { rules: [R_CNT] }));
    await s.json(transferText("W-2", 2, 10, { ts: at(0, 0) }));
    const late = await s.json(transferText("W-2", 3, 10, { ts: at(10, 1) })); // 10 min 1 s later: outside
    assert.deepEqual([late.decision, late.facts], ["APPROVE", { "f.out_count_10m": 0n }]);
  } finally { await s.close(); }
});

test("history counts events whatever their decision, and only valid events", async () => {
  const s = await boot();
  try {
    await s.post(startText("H-1", { balance: 100n, rules: [R_CNT] }));
    assert.equal((await s.json(transferText("H-1", 2, 500, { ts: at(0) }))).reason_codes[0], "INSUFFICIENT_FUNDS");
    assert.equal((await s.post(transferText("H-1", 3, 0, { ts: at(1) }))).status, 400); // invalid: stores nothing
    const next = await s.json(transferText("H-1", 3, 10, { ts: at(2) })); // same seq reused by a valid event
    assert.deepEqual([next.status, next.decision, next.facts], [200, "HOLD", { "f.out_count_10m": 1n }]); // only the declined one counts
  } finally { await s.close(); }
});

test("rules replaced by RULES_UPDATE read the earlier history; disabled rules' facts are not echoed", async () => {
  const s = await boot();
  try {
    await s.post(startText("U-1", { rules: [] }));
    await s.json(transferText("U-1", 2, 10, { ts: at(0) }));
    assert.equal((await s.json(updateText("U-1", 3, [R_CNT, rule("R-OFF", "If f.out_sum_30m is more than 0, decline it as card testing and keep checking the rest.", 2, false)]))).decision, "ACK");
    const r = await s.json(transferText("U-1", 4, 10, { ts: at(3) }));
    assert.deepEqual([r.decision, r.matched_rules, r.facts], ["HOLD", ["R-CNT"], { "f.out_count_10m": 1n }]);
  } finally { await s.close(); }
});

test("422 START: the night exists without rules and answers the default; its duplicate replays the 422", async () => {
  const s = await boot();
  try {
    const start = startText("F-1", { rules: [BAD_RULE] }).replace('"default":{"decision":"APPROVE","reason":"NONE"}', '"default":{"decision":"HOLD","reason":"MULE_ACTIVITY"}');
    const a = await s.post(start);
    assert.deepEqual([a.status, a.body], [422, '{"error":"COMPILATION_FAILED"}']);
    assert.deepEqual(await s.post(start), a); // exact replay of the 422
    const t = await s.json(transferText("F-1", 2, 10));
    assert.deepEqual([t.status, t.decision, t.reason_codes, t.matched_rules], [200, "HOLD", ["MULE_ACTIVITY"], []]);
  } finally { await s.close(); }
});

test("422 RULES_UPDATE takes its seq and keeps the previous ruleset", async () => {
  const s = await boot();
  try {
    await s.post(startText("F-2", { rules: [rule("R-BIG", "If the amount is more than 50000, hold it as an account takeover and keep checking the rest.")] }));
    const bad = await s.post(updateText("F-2", 2, [BAD_RULE]));
    assert.equal(bad.status, 422);
    assert.deepEqual(await s.post(updateText("F-2", 2, [BAD_RULE])), bad);
    const t = await s.json(transferText("F-2", 3, 60000));
    assert.deepEqual([t.decision, t.matched_rules], ["HOLD", ["R-BIG"]]);
  } finally { await s.close(); }
});

test("FRAUD on an approved transfer marks the payee for later transfers; repeated verdict adds nothing", async () => {
  const s = await boot();
  try {
    const cf = rule("R-CF", "If the payee is a confirmed fraudster, decline it as mule activity and keep checking the rest.");
    await s.post(startText("P-1", { rules: [cf] }));
    assert.equal((await s.json(transferText("P-1", 2, 10, { payee: "X-9" }))).decision, "APPROVE");
    assert.equal((await s.json(verdictText("P-1", 3, 2, "FRAUD"))).decision, "ACK");
    assert.equal((await s.json(verdictText("P-1", 4, 2, "FRAUD"))).decision, "ACK");
    const later = await s.json(transferText("P-1", 5, 10, { payee: "X-9" }));
    assert.deepEqual([later.decision, later.matched_rules, later.balance_after], ["DECLINE", ["R-CF"], 99990n]);
    assert.equal((await s.json(transferText("P-1", 6, 10, { payee: "X-8" }))).decision, "APPROVE"); // other payees unaffected
  } finally { await s.close(); }
});

test("held INTERNAL transfer: FRAUD returns the money, LEGIT captures it and credits the receiver", async () => {
  const s = await boot();
  try {
    const hold = rule("R-H", "If the amount is more than 1000, hold it as mule activity and keep checking the rest.");
    for (const [sid, verdict, a1, a2] of [["I-F", "FRAUD", 99999n, 4999n], ["I-L", "LEGIT", 94999n, 9999n]]) {
      await s.post(startText(sid, { rules: [hold], cap: 5n }));
      assert.equal((await s.json(transferText(sid, 2, 5000, { rail: "INTERNAL", payee: "A-2" }))).balance_after, 95000n); // reserved
      await s.json(verdictText(sid, 3, 2, verdict));
      assert.equal((await s.json(transferText(sid, 4, 1))).balance_after, a1);
      assert.equal((await s.json(transferText(sid, 5, 1, { account: "A-2" }))).balance_after, a2);
    }
  } finally { await s.close(); }
});

test("freeze: inbound money still credited, outbound declined, other accounts unaffected", async () => {
  const s = await boot();
  try {
    const fr = rule("R-F", "If the amount is more than 100, decline it as an account takeover, freeze the account, and keep checking the rest.");
    await s.post(startText("Z-1", { balance: 1000n, rules: [fr] }));
    const d = await s.json(transferText("Z-1", 2, 500));
    assert.deepEqual([d.decision, d.actions], ["DECLINE", [{ type: "FREEZE", account_id: "A-1" }]]);
    assert.equal((await s.json(salaryText("Z-1", 3, 200))).balance_after, 1200n);
    assert.deepEqual((await s.json(transferText("Z-1", 4, 1))).reason_codes, ["ACCOUNT_FROZEN"]);
    assert.equal((await s.json(transferText("Z-1", 5, 1, { account: "A-2" }))).decision, "APPROVE");
  } finally { await s.close(); }
});

test("invalid events are slot-neutral: no gap timer, the valid event for the same seq answers at once", async () => {
  const s = await boot();
  try {
    await s.post(startText("N-1"));
    const t0 = performance.now();
    assert.equal((await s.post(transferText("N-1", 2, -1))).status, 400);
    assert.equal((await s.post(loginText("N-1", 3).replace('"success":true', '"success":"yes"'))).status, 400);
    assert.equal((await s.json(transferText("N-1", 2, 10))).status, 200);
    assert.equal((await s.json(loginText("N-1", 3))).decision, "ACK");
    assert.ok(performance.now() - t0 < 300);
  } finally { await s.close(); }
});

test("same ids in separate sessions never leak state, rules or confirmed payees", async () => {
  const s = await boot();
  try {
    const cf = rule("R-X", "If the payee is a confirmed fraudster, decline it as mule activity and keep checking the rest.");
    await s.post(startText("Q-1", { rules: [cf] }));
    await s.post(startText("Q-2", { rules: [cf] }));
    await s.json(transferText("Q-1", 2, 10, { payee: "X-1" }));
    await s.json(verdictText("Q-1", 3, 2, "FRAUD"));
    assert.equal((await s.json(transferText("Q-1", 4, 10, { payee: "X-1" }))).decision, "DECLINE");
    const other = await s.json(transferText("Q-2", 2, 10, { payee: "X-1" }));
    assert.deepEqual([other.decision, other.balance_after], ["APPROVE", 99990n]);
  } finally { await s.close(); }
});

test("timestamps must be exactly YYYY-MM-DDTHH:MM:SS+06:00 (PS 7.2): UTC, Z and fractional forms are malformed", async () => {
  const s = await boot();
  try {
    await s.post(startText("T-1", { rules: [R_CNT] }));
    for (const ts of ["2026-12-10T16:35:00+00:00", "2026-12-10T16:35:00Z", "2026-12-10T22:35:00.500+06:00", "2026-12-10 22:35:00+06:00", "2026-13-10T22:35:00+06:00", "2026-12-10T25:35:00+06:00"]) {
      const r = await s.post(transferText("T-1", 2, 10, { ts }));
      assert.deepEqual([r.status, r.body], [400, "{\"error\":\"INVALID_FIELD\"}"], ts);
    }
    assert.equal((await s.json(transferText("T-1", 2, 10, { ts: TS }))).status, 200); // none of the invalid ones took seq 2
  } finally { await s.close(); }
});
