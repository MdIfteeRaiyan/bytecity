// Slice 08 integration: the real HTTP service, real sockets, real monotonic timing, a real SQLite file for restarts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { createServer } from "../src/server.js";
import { createEngine } from "../src/engine.js";
import { parseJson } from "../src/json.js";
import { startText, transferText, loginText, updateText, endText, GOOD_RULE, BAD_RULE, mulberry32, shuffled } from "./support.js";

async function boot(dbPath = ":memory:") {
  const server = createServer({ engine: createEngine({ dbPath }) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const agent = new http.Agent({ keepAlive: true }); // node:http client; fetch adds ~15 ms of client-side timer latency on Windows
  const post = (text, signal) => new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/decide", agent, signal, headers: { "content-length": Buffer.byteLength(text) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8"), ms: performance.now() - t0 }));
    });
    req.on("error", reject);
    req.end(text);
  });
  const close = () => new Promise((r) => { agent.destroy(); server.closeAllConnections(); server.close(r); });
  return { server, engine: server.engine, base, post, close };
}
const json = (r) => parseJson(r.body);
const hist = (engine, sid) => engine.sessions.get(sid).state.history.map((e) => Number(e.seq));
const pct = (xs, p) => xs.slice().sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("out of order over the wire: 4 then 3 within 100 ms executes 3,4 and answers both", async (t) => {
  const s = await boot();
  try {
    await s.post(startText("S-1"));
    await s.post(loginText("S-1", 2));
    const p4 = s.post(transferText("S-1", 4, 1000));
    await sleep(60);
    const p3 = s.post(transferText("S-1", 3, 5000));
    const [r4, r3] = await Promise.all([p4, p3]);
    t.diagnostic(`[4,3]: seq4 answered after ${r4.ms.toFixed(0)} ms, seq3 after ${r3.ms.toFixed(0)} ms`);
    assert.deepEqual([json(r3).balance_after, json(r4).balance_after], [95000n, 94000n]);
    assert.deepEqual(hist(s.engine, "S-1"), [1, 2, 3, 4]);
    assert.ok(r4.ms < 500);
  } finally { await s.close(); }
});

test("[2,2] concurrent copies with different received_at share one mutation; changed amount in flight is PAYLOAD_MISMATCH", async () => {
  const s = await boot();
  try {
    await s.post(startText("S-1"));
    const copies = [s.post(transferText("S-1", 3, 700, { receivedAt: "2026-12-10T22:30:05+06:00" })), s.post(transferText("S-1", 3, 700, { receivedAt: "2026-12-10T22:45:00+06:00" }))];
    await sleep(30);
    const mismatch = await s.post(transferText("S-1", 3, 701));
    assert.deepEqual([mismatch.status, json(mismatch)], [409, { error: "PAYLOAD_MISMATCH" }]);
    await s.post(loginText("S-1", 2));
    const [a, b] = await Promise.all(copies);
    assert.deepEqual([a.status, a.body], [b.status, b.body]);
    assert.equal(s.engine.sessions.get("S-1").state.balances.get("A-1"), 99300n);
    assert.deepEqual(hist(s.engine, "S-1"), [1, 2, 3]);
  } finally { await s.close(); }
});

test("a lost seq: 5 is released after about 1.5 s; late 4 is stale; duplicate 5 replays exactly", async (t) => {
  const s = await boot();
  try {
    await s.post(startText("S-1"));
    await s.post(loginText("S-1", 2));
    await s.post(loginText("S-1", 3));
    const r5 = await s.post(transferText("S-1", 5, 1000));
    t.diagnostic(`gap wait for seq 5 (4 lost): ${r5.ms.toFixed(0)} ms`);
    assert.ok(r5.ms >= 1450 && r5.ms < 2200, `${r5.ms}`);
    assert.equal(r5.status, 200);
    const late = await s.post(transferText("S-1", 4, 10));
    assert.deepEqual([late.status, json(late)], [409, { error: "STALE_SEQ" }]);
    const dup = await s.post(transferText("S-1", 5, 1000, { receivedAt: "2026-12-10T23:00:00+06:00" }));
    assert.deepEqual([dup.status, dup.body], [r5.status, r5.body]);
    assert.equal(s.engine.sessions.get("S-1").state.balances.get("A-1"), 99000n);
  } finally { await s.close(); }
});

test("30 simultaneous withdrawals, several shuffles: no overdraw, exact per-seq replies", async (t) => {
  for (const seed of [11, 12, 13]) {
    const s = await boot();
    try {
      await s.post(startText("S-1", { balance: 70000n }));
      const order = shuffled([...Array(30).keys()].map((i) => i + 2), mulberry32(seed));
      const t0 = performance.now();
      const replies = new Map(await Promise.all(order.map(async (seq) => [seq, await s.post(transferText("S-1", seq, 3000))])));
      const total = performance.now() - t0;
      let approved = 0;
      for (let seq = 2; seq <= 31; seq++) {
        const r = json(replies.get(seq));
        if (seq <= 24) { approved++; assert.equal(r.balance_after, 70000n - 3000n * BigInt(seq - 1)); assert.equal(r.decision, "APPROVE"); } else assert.deepEqual([r.decision, r.reason_codes, r.balance_after], ["DECLINE", ["INSUFFICIENT_FUNDS"], 1000n]);
      }
      t.diagnostic(`seed ${seed}: 30 concurrent withdrawals in ${total.toFixed(0)} ms, approved ${approved}, final balance ${s.engine.sessions.get("S-1").state.balances.get("A-1")}, history entries ${hist(s.engine, "S-1").length}`);
      assert.deepEqual(hist(s.engine, "S-1"), [...Array(31).keys()].map((i) => i + 1));
    } finally { await s.close(); }
  }
});

test("a gap in one night does not delay another; three nights with identical ids interleave", async (t) => {
  const s = await boot();
  try {
    for (const sid of ["S-A", "S-B", "S-C"]) await s.post(startText(sid, { balance: sid === "S-C" ? 3000n : 100000n, rules: sid === "S-B" ? [GOOD_RULE] : [] }));
    const aGap = s.post(transferText("S-A", 3, 100)); // seq 2 lost in night A
    await sleep(20);
    const lat = [];
    for (let seq = 2; seq <= 6; seq++) { const r = await s.post(transferText("S-B", seq, 1000)); lat.push(r.ms); assert.equal(json(r).decision, "APPROVE"); }
    assert.equal(json(await s.post(transferText("S-B", 7, 60000))).decision, "HOLD"); // night B has the big-transfer rule; night A does not
    const c = await s.post(transferText("S-C", 2, 4000));
    assert.equal(json(c).reason_codes[0], "INSUFFICIENT_FUNDS");
    t.diagnostic(`night B latencies while night A waits: max ${Math.max(...lat).toFixed(1)} ms`);
    assert.ok(Math.max(...lat) < 300);
    const a = await aGap;
    assert.ok(a.ms >= 1400);
    const end = await s.post(endText("S-B", 8));
    assert.deepEqual(await s.post(endText("S-B", 8)).then((r) => [r.status, r.body]), [end.status, end.body]);
  } finally { await s.close(); }
});

test("dropping the connection does not cancel the shared work: the retry gets the original reply", async () => {
  const s = await boot();
  try {
    await s.post(startText("S-1"));
    const ac = new AbortController();
    const dropped = s.post(transferText("S-1", 3, 250), ac.signal).catch((e) => e.name);
    const other = s.post(transferText("S-1", 3, 250, { receivedAt: "2026-12-10T23:00:00+06:00" })); // a second waiter, same payload
    await sleep(40);
    ac.abort();
    assert.equal(await dropped, "AbortError");
    await s.post(loginText("S-1", 2));
    const first = await other;
    const retry = await s.post(transferText("S-1", 3, 250));
    assert.deepEqual([retry.status, retry.body], [first.status, first.body]);
    assert.equal(s.engine.sessions.get("S-1").state.balances.get("A-1"), 99750n);
    assert.deepEqual(hist(s.engine, "S-1"), [1, 2, 3]);
  } finally { await s.close(); }
});

test("restart: 200 and cached 422 replies are byte-identical, uncommitted requests simply retry, no duplicate effects", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-http-"));
  const dbPath = path.join(dir, "night.db");
  try {
    const one = await boot(dbPath);
    const sent = [startText("S-1", { rules: [GOOD_RULE], balance: 300000n, cap: 2n }), transferText("S-1", 2, 60000), updateText("S-1", 3, [GOOD_RULE, BAD_RULE]), transferText("S-1", 4, 1500), transferText("S-1", 5, 61000)];
    const originals = [];
    for (const text of sent) originals.push(await one.post(text));
    assert.deepEqual(originals.map((r) => r.status), [200, 200, 422, 200, 200]);
    const uncommitted = one.post(transferText("S-1", 8, 10)); // 6 and 7 lost, never committed
    await sleep(100);
    const balanceBefore = one.engine.sessions.get("S-1").state.balances.get("A-1");
    const holdsBefore = [...one.engine.sessions.get("S-1").state.holds];
    await one.close();
    await uncommitted.catch(() => {});

    const two = await boot(dbPath);
    const t0 = performance.now();
    for (let i = 0; i < sent.length; i++) {
      const again = await two.post(sent[i]);
      assert.deepEqual([again.status, again.body], [originals[i].status, originals[i].body], `request ${i + 1}`);
    }
    t.diagnostic(`restart replay of ${sent.length} committed requests took ${(performance.now() - t0).toFixed(0)} ms; recovered balance ${balanceBefore}; holds ${holdsBefore.length}`);
    assert.equal(two.engine.sessions.get("S-1").state.balances.get("A-1"), balanceBefore);
    assert.deepEqual([...two.engine.sessions.get("S-1").state.holds], holdsBefore);
    assert.deepEqual(hist(two.engine, "S-1"), [1, 2, 3, 4, 5]); // duplicates added nothing
    const retried = await two.post(transferText("S-1", 8, 10)); // the uncommitted request, retried: waits out its gap, then runs once
    assert.equal(retried.status, 200);
    assert.deepEqual(hist(two.engine, "S-1"), [1, 2, 3, 4, 5, 8]);
    await two.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("latency: /decide percentiles on a warm service (sequential, then 10 nights x 20 in flight)", async (t) => {
  const s = await boot();
  try {
    await s.post(startText("S-1", { balance: 10n ** 12n }));
    const seq = [];
    for (let i = 2; i <= 801; i++) seq.push((await s.post(transferText("S-1", i, 10))).ms);
    t.diagnostic(`sequential n=${seq.length}: p50 ${pct(seq, 50).toFixed(2)} p95 ${pct(seq, 95).toFixed(2)} p99 ${pct(seq, 99).toFixed(2)} max ${Math.max(...seq).toFixed(2)} ms`);
    const sids = Array.from({ length: 10 }, (_, i) => `L-${i}`);
    for (const sid of sids) await s.post(startText(sid, { balance: 10n ** 12n }));
    const par = [];
    const t0 = performance.now();
    await Promise.all(sids.map(async (sid) => { for (let i = 2; i <= 201; i += 20) await Promise.all(Array.from({ length: 20 }, async (_, k) => { par.push((await s.post(transferText(sid, i + k, 10))).ms); })); }));
    t.diagnostic(`parallel n=${par.length} in ${(performance.now() - t0).toFixed(0)} ms: p50 ${pct(par, 50).toFixed(2)} p95 ${pct(par, 95).toFixed(2)} p99 ${pct(par, 99).toFixed(2)} max ${Math.max(...par).toFixed(2)} ms`);
    assert.ok(pct(seq, 99) < 100, "engineering target: p99 under 100 ms for non-gap requests");
    assert.ok(Math.max(...par) < 8000);
  } finally { await s.close(); }
});
