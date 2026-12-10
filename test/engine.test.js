// Slice 08 unit tests: sequencer with a fake monotonic clock and an in-memory or temp-file store.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEngine } from "../src/engine.js";
import { Store } from "../src/store.js";
import { parseJson } from "../src/json.js";
import { digestOf, DIGEST_VERSION } from "../src/validation.js";
import { startText, transferText, salaryText, loginText, endText, updateText, verdictText, GOOD_RULE, BAD_RULE, fakeClock, settle, mulberry32, shuffled } from "./support.js";

const S = "S-1";
const make = (opts = {}) => { const clock = fakeClock(); const engine = createEngine({ clock, onError: (e) => { throw e; }, ...opts }); return { clock, engine }; };
const body = (r) => parseJson(r.body);
const track = (p) => { const o = { done: false }; p.then((r) => { o.done = true; o.r = r; }); return o; };
const histSeqs = (e, sid = S) => e.sessions.get(sid).state.history.map((x) => Number(x.seq));
const balance = (e, account, sid = S) => e.sessions.get(sid).state.balances.get(account);
async function started(opts, startOpts) { const t = make(opts); const r = await t.engine.decide(startText(S, startOpts)); assert.equal(r.status, 200); return t; }

test("out of order [4,3]: executed 3 then 4, both answered correctly, no timer left", async () => {
  const { engine, clock } = await started();
  assert.equal((await engine.decide(loginText(S, 2))).status, 200);
  const p4 = track(engine.decide(transferText(S, 4, 1000)));
  await settle();
  assert.equal(p4.done, false); // 4 waits for 3
  const r3 = await engine.decide(transferText(S, 3, 5000));
  await settle();
  assert.equal(body(r3).balance_after, 95000n);
  assert.equal(body(p4.r).balance_after, 94000n);
  assert.deepEqual(histSeqs(engine), [1, 2, 3, 4]);
  assert.equal(clock.timers(), 0);
});

test("two concurrent copies differing only in received_at share one mutation and the exact same reply", async () => {
  const { engine } = await started();
  const a = engine.decide(transferText(S, 3, 1000, { receivedAt: "2026-12-10T22:30:05+06:00" })); // seq 2 missing: stays in flight
  const b = engine.decide(transferText(S, 3, 1000, { receivedAt: "2026-12-10T22:31:00+06:00" }));
  const mismatch = await engine.decide(transferText(S, 3, 2000)); // amount changed while in flight
  assert.deepEqual([mismatch.status, body(mismatch)], [409, { error: "PAYLOAD_MISMATCH" }]);
  await engine.decide(loginText(S, 2));
  const [ra, rb] = await Promise.all([a, b]);
  assert.deepEqual(ra, rb);
  assert.equal(balance(engine, "A-1"), 99000n);
  assert.deepEqual(histSeqs(engine), [1, 2, 3]); // one history entry, one debit
});

test("completed replay: same payload (even other received_at) returns the original reply; any other change is PAYLOAD_MISMATCH", async () => {
  const { engine } = await started();
  const first = await engine.decide(transferText(S, 2, 700));
  const again = await engine.decide(transferText(S, 2, 700, { receivedAt: "2026-12-10T23:59:00+06:00" }));
  assert.deepEqual(again, first);
  for (const changed of [transferText(S, 2, 701), transferText(S, 2, 700, { ts: "2026-12-10T22:31:00+06:00" }), transferText(S, 2, 700, { payee: "X-2" }), transferText(S, 2, 700, { extra: { memo: "m" } })]) {
    assert.deepEqual([(await engine.decide(changed)).status, body(await engine.decide(changed))], [409, { error: "PAYLOAD_MISMATCH" }]);
  }
  assert.equal(balance(engine, "A-1"), 99300n);
  assert.deepEqual(histSeqs(engine), [1, 2]);
});

test("cached 422 is replayed exactly, consumes its seq, keeps the previous rules, and mismatches are detected", async () => {
  const { engine } = await started({}, { rules: [GOOD_RULE] });
  const upd = updateText(S, 2, [GOOD_RULE, BAD_RULE]);
  const first = await engine.decide(upd);
  assert.deepEqual([first.status, body(first)], [422, { error: "COMPILATION_FAILED" }]);
  assert.deepEqual(await engine.decide(upd), first);
  assert.equal((await engine.decide(updateText(S, 2, []))).status, 409);
  const next = await engine.decide(transferText(S, 3, 60000)); // old rule (amount > 50000 -> HOLD) is still live
  assert.equal(body(next).decision, "HOLD");
  assert.deepEqual(histSeqs(engine), [1, 2, 3]);
});

test("a gap: 4 waits exactly 1500 ms on the monotonic clock, then runs; late 3 is stale; duplicate 4 replays", async () => {
  const { engine, clock } = await started();
  const p4 = track(engine.decide(transferText(S, 3, 1000))); // seq 2 is lost
  await settle();
  clock.advance(1499);
  await settle();
  assert.equal(p4.done, false);
  clock.advance(1);
  await settle();
  assert.equal(p4.done, true);
  assert.equal(body(p4.r).balance_after, 99000n);
  const late = await engine.decide(transferText(S, 2, 10));
  assert.deepEqual([late.status, body(late)], [409, { error: "STALE_SEQ" }]);
  assert.deepEqual(await engine.decide(transferText(S, 3, 1000)), p4.r);
  assert.deepEqual(engine.sessions.get(S).skipped, [[2, 2]]);
  assert.equal(balance(engine, "A-1"), 99000n);
});

test("the missing slot arriving before the deadline is processed normally, boundary included", async () => {
  const { engine, clock } = await started();
  const p3 = track(engine.decide(transferText(S, 3, 100)));
  await settle();
  clock.advance(1499);
  const r2 = await engine.decide(transferText(S, 2, 200));
  await settle();
  assert.equal(r2.status, 200);
  assert.equal(body(p3.r).balance_after, 99700n);
  assert.deepEqual(engine.sessions.get(S).skipped, []);
});

test("consecutive gaps: each contiguous missing range gets its own 1500 ms; the whole range is skipped at once", async () => {
  const { engine, clock } = await started();
  const p4 = track(engine.decide(transferText(S, 4, 10))); // 2 and 3 missing (one range)
  const p6 = track(engine.decide(transferText(S, 6, 10))); // 5 missing (second range)
  await settle();
  clock.advance(1500);
  await settle();
  assert.deepEqual([p4.done, p6.done], [true, false]);
  assert.deepEqual(engine.sessions.get(S).skipped, [[2, 3]]);
  clock.advance(1499);
  await settle();
  assert.equal(p6.done, false);
  clock.advance(1);
  await settle();
  assert.equal(p6.done, true);
  assert.deepEqual(engine.sessions.get(S).skipped, [[2, 3], [5, 5]]);
  assert.deepEqual(histSeqs(engine), [1, 4, 6]);
  assert.equal((await engine.decide(transferText(S, 3, 1))).status, 409);
});

test("the gap budget caps total waiting however many gaps precede an event", async () => {
  const { engine, clock } = await started({ gapBudgetMs: 2000 });
  const p6 = track(engine.decide(transferText(S, 6, 10))); // gaps 2-3 then 4-5 would be 3000 ms; budget stops at 2000
  const p4 = track(engine.decide(transferText(S, 4, 10)));
  await settle();
  clock.advance(1500);
  await settle();
  assert.equal(p4.done, true);
  clock.advance(500);
  await settle();
  assert.equal(p6.done, true);
});

test("newer higher seqs and duplicates do not restart the timer of the same missing slot", async () => {
  const { engine, clock } = await started();
  const p4 = track(engine.decide(transferText(S, 4, 10)));
  await settle();
  clock.advance(1000);
  engine.decide(transferText(S, 5, 10));
  engine.decide(transferText(S, 4, 10)); // duplicate
  await settle();
  clock.advance(500); // total 1500 from the first higher arrival
  await settle();
  assert.equal(p4.done, true);
});

test("no timer while idle or while nothing higher waits", async () => {
  const { engine, clock } = await started();
  await engine.decide(loginText(S, 2));
  assert.equal(clock.timers(), 0);
  clock.advance(60000);
  assert.deepEqual(histSeqs(engine), [1, 2]);
  assert.equal(engine.sessions.get(S).nextSeq, 3);
});

test("an invalid event does not fill the missing slot; the corrected payload does", async () => {
  const { engine, clock } = await started();
  const p3 = track(engine.decide(transferText(S, 3, 10)));
  const bad = await engine.decide(transferText(S, 2, 10, { extra: { amount: "ten" } }));
  assert.deepEqual([bad.status, body(bad)], [400, { error: "INVALID_FIELD" }]);
  await settle();
  assert.equal(p3.done, false);
  assert.equal(engine.sessions.get(S).pending.has(2), false);
  const good = await engine.decide(transferText(S, 2, 10));
  await settle();
  assert.equal(good.status, 200);
  assert.equal(p3.done, true);
  assert.equal(clock.timers(), 0);
});

test("a healthy session keeps moving while another waits in a gap", async () => {
  const { engine, clock } = make();
  await engine.decide(startText("S-A"));
  await engine.decide(startText("S-B"));
  const a3 = track(engine.decide(transferText("S-A", 3, 10)));
  const b = await engine.decide(transferText("S-B", 2, 10));
  assert.equal(b.status, 200);
  assert.equal(a3.done, false);
  clock.advance(1500);
  await settle();
  assert.equal(a3.done, true);
});

test("three nights with the same ids, seqs and accounts stay isolated; a duplicate after END still replays", async () => {
  const { engine } = make();
  const nights = [["S-1", 100000n, []], ["S-2", 500000n, [GOOD_RULE]], ["S-3", 7000n, []]];
  for (const [sid, bal, rules] of nights) assert.equal((await engine.decide(startText(sid, { balance: bal, rules }))).status, 200);
  const out = {};
  const sends = [];
  for (let seq = 2; seq <= 6; seq++) for (const [sid] of nights) sends.push([sid, seq]);
  const results = await Promise.all(shuffled(sends, mulberry32(3)).map(async ([sid, seq]) => [`${sid}/${seq}`, await engine.decide(transferText(sid, seq, 1000 * seq + (sid === "S-2" ? 60000 : 0)))]));
  for (const [k, r] of results) out[k] = body(r);
  assert.equal(out["S-1/6"].balance_after, 100000n - 2000n - 3000n - 4000n - 5000n - 6000n);
  assert.equal(out["S-3/4"].reason_codes[0], "INSUFFICIENT_FUNDS"); // 7000 - 2000 - 3000 = 2000 < 4000
  assert.equal(out["S-2/2"].decision, "HOLD"); // 62000 > 50000 under this night's rule only
  assert.equal(out["S-1/2"].decision, "APPROVE");
  const end = await engine.decide(endText("S-1", 7));
  assert.equal(body(end).decision, "ACK");
  assert.deepEqual(await engine.decide(endText("S-1", 7)), end);
  assert.deepEqual(await engine.decide(transferText("S-1", 2, 2000)), results.find(([k]) => k === "S-1/2")[1]);
});

test("30 simultaneous withdrawals from one account, shuffled over several seeds: no overdraw, exact per-seq results", async () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const { engine } = make();
    await engine.decide(startText(S, { balance: 70000n }));
    const order = shuffled([...Array(30).keys()].map((i) => i + 2), mulberry32(seed));
    const results = new Map(await Promise.all(order.map(async (seq) => [seq, body(await engine.decide(transferText(S, seq, 3000)))])));
    for (let seq = 2; seq <= 31; seq++) {
      const r = results.get(seq);
      if (seq <= 24) assert.deepEqual([r.decision, r.balance_after], ["APPROVE", 70000n - 3000n * BigInt(seq - 1)], `seed ${seed} seq ${seq}`);
      else assert.deepEqual([r.decision, r.reason_codes, r.balance_after], ["DECLINE", ["INSUFFICIENT_FUNDS"], 1000n], `seed ${seed} seq ${seq}`);
    }
    assert.equal(balance(engine, "A-1"), 1000n);
    assert.deepEqual(histSeqs(engine), [...Array(31).keys()].map((i) => i + 1));
  }
});

test("INTERNAL traffic both ways with holds, verdicts and a freeze, delivered out of order, matches the reference arithmetic", async () => {
  const { engine } = make();
  const hold = { id: "R-H", priority: 1, enabled: true, text: "If the amount is more than 3000, hold it as mule activity and keep checking the rest." };
  await engine.decide(startText(S, { balance: 20000n, rules: [hold], cap: 5n }));
  const a = (seq, amt, from, to) => transferText(S, seq, amt, { account: from, rail: "INTERNAL", payee: to });
  const plan = [a(2, 1000, "A-1", "A-2"), a(3, 4000, "A-1", "A-2"), a(4, 2500, "A-2", "A-1"), a(5, 4500, "A-2", "A-1"), verdictText(S, 6, 3, "LEGIT"), verdictText(S, 7, 5, "FRAUD")];
  await Promise.all(shuffled(plan.map((t, i) => [i + 2, t]), mulberry32(9)).map(([, t]) => engine.decide(t)));
  // A-1: 20000 -1000 -4000(held, legit) +2500 = 17500 ; A-2: 5000 +1000 -2500 -4500(held, fraud released) +4000(legit credit) = 3000... computed below
  assert.equal(balance(engine, "A-1"), 20000n - 1000n - 4000n + 2500n);
  assert.equal(balance(engine, "A-2"), 5000n + 1000n + 4000n - 2500n);
});

test("a commit failure leaves no trace: 500, state untouched, the retry succeeds with a single effect", async () => {
  const store = new Store(":memory:");
  const real = store.commitEvent.bind(store);
  let failNext = false;
  store.commitEvent = (x) => { if (failNext) { failNext = false; throw new Error("disk"); } return real(x); };
  const errors = [];
  const { engine } = make({ store, onError: (e) => errors.push(e.message) });
  await engine.decide(startText(S));
  failNext = true;
  const bad = await engine.decide(transferText(S, 2, 500));
  assert.deepEqual([bad.status, body(bad)], [500, { error: "INTERNAL" }]);
  assert.equal(balance(engine, "A-1"), 100000n);
  assert.deepEqual(histSeqs(engine), [1]);
  const ok = await engine.decide(transferText(S, 2, 500));
  assert.equal(body(ok).balance_after, 99500n);
  assert.deepEqual(errors, ["disk"]);
});

test("hundreds of random operations match an independent reference ledger; replays are identical", async () => {
  const rand = mulberry32(77);
  const { engine } = make();
  await engine.decide(startText(S, { balance: 30000n }));
  const bal = { "A-1": 30000n, "A-2": 5000n };
  const ops = [];
  for (let seq = 2; seq <= 401; seq++) {
    const r = rand();
    const amount = BigInt(1 + Math.floor(rand() * 4000));
    if (r < 0.2) ops.push({ seq, text: salaryText(S, seq, amount, { account: rand() < 0.5 ? "A-1" : "A-2" }), kind: "in" });
    else if (r < 0.3) ops.push({ seq, text: loginText(S, seq), kind: "ack" });
    else {
      const from = rand() < 0.5 ? "A-1" : "A-2";
      const internal = rand() < 0.4;
      ops.push({ seq, text: transferText(S, seq, amount, { account: from, rail: internal ? "INTERNAL" : "NPSB", payee: internal ? (from === "A-1" ? "A-2" : "A-1") : "X-9" }), kind: "out", from, to: internal ? (from === "A-1" ? "A-2" : "A-1") : null, amount });
    }
  }
  const expected = new Map();
  for (const op of ops) {
    if (op.kind === "ack") { expected.set(op.seq, { decision: "ACK" }); continue; }
    if (op.kind === "in") { const acct = parseJson(op.text).account_id; bal[acct] += parseJson(op.text).amount; expected.set(op.seq, { decision: "APPROVE", balance_after: bal[acct] }); continue; }
    if (bal[op.from] < op.amount) expected.set(op.seq, { decision: "DECLINE", reason: "INSUFFICIENT_FUNDS", balance_after: bal[op.from] });
    else { bal[op.from] -= op.amount; if (op.to) bal[op.to] += op.amount; expected.set(op.seq, { decision: "APPROVE", balance_after: bal[op.from] }); }
  }
  const delivered = [];
  for (let i = 0; i < ops.length; i += 7) delivered.push(...shuffled(ops.slice(i, i + 7), rand)); // out of order inside windows
  const replies = new Map(await Promise.all(delivered.map(async (op) => [op.seq, await engine.decide(op.text)])));
  for (const op of ops) {
    const r = body(replies.get(op.seq));
    const want = expected.get(op.seq);
    assert.equal(r.decision, want.decision, `seq ${op.seq}`);
    if (want.balance_after !== undefined) assert.equal(r.balance_after, want.balance_after, `seq ${op.seq}`);
    if (want.reason) assert.deepEqual(r.reason_codes, [want.reason]);
    assert.deepEqual(await engine.decide(op.text), replies.get(op.seq)); // replay is byte-identical
  }
  assert.deepEqual([balance(engine, "A-1"), balance(engine, "A-2")], [bal["A-1"], bal["A-2"]]);
  assert.equal(engine.sessions.get(S).state.history.length, 401);
});

test("restart: committed replies, balances, holds, rules, skipped cursor and failed compiles come back verbatim", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-"));
  const dbPath = path.join(dir, "n.db");
  try {
    const one = make({ dbPath });
    const e1 = one.engine;
    const sent = [startText(S, { rules: [GOOD_RULE], cap: 3n, balance: 300000n }), transferText(S, 2, 60000), updateText(S, 3, [GOOD_RULE, BAD_RULE]), transferText(S, 4, 1234)];
    const replies = [];
    for (const t of sent) replies.push(await e1.decide(t));
    assert.deepEqual(replies.map((r) => r.status), [200, 200, 422, 200]);
    const lost = track(e1.decide(transferText(S, 7, 10))); // 5 and 6 lost
    await settle();
    one.clock.advance(1500);
    await settle();
    assert.equal(lost.done, true);
    const before = { a1: balance(e1, "A-1"), holds: [...e1.sessions.get(S).state.holds], skipped: e1.sessions.get(S).skipped };
    e1.close();

    const two = make({ dbPath });
    const e2 = two.engine;
    for (let i = 0; i < sent.length; i++) assert.deepEqual(await e2.decide(sent[i]), replies[i]); // exact original status + body
    assert.deepEqual(await e2.decide(transferText(S, 7, 10)), lost.r);
    assert.equal(balance(e2, "A-1"), before.a1);
    assert.deepEqual([...e2.sessions.get(S).state.holds], before.holds);
    assert.deepEqual(e2.sessions.get(S).skipped, before.skipped);
    assert.deepEqual(histSeqs(e2), [1, 2, 3, 4, 7]); // duplicates added nothing
    assert.equal((await e2.decide(transferText(S, 5, 1))).status, 409); // skipped slot stays stale after restart
    assert.equal((await e2.decide(transferText(S, 2, 1))).status, 409); // mismatch still detected
    const live = await e2.decide(transferText(S, 8, 70000)); // restored rules still hold big transfers
    assert.equal(body(live).decision, "HOLD");
    e2.close();
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* db handle still open after a failed assertion */ } }
});

test("a payload identity stored under an older digest version is recomputed, not compared as equal", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-"));
  const dbPath = path.join(dir, "n.db");
  try {
    const first = make({ dbPath });
    const t2 = transferText(S, 2, 900);
    await first.engine.decide(startText(S));
    const original = await first.engine.decide(t2);
    first.engine.close();
    const raw = new Store(dbPath);
    raw.db.prepare("UPDATE responses SET digest = 'legacy-digest', digest_version = 1 WHERE seq = 2").run();
    raw.close();
    const second = make({ dbPath });
    assert.deepEqual(await second.engine.decide(t2), original); // same payload still matches after recompute
    assert.equal((await second.engine.decide(transferText(S, 2, 901))).status, 409);
    assert.equal(second.engine.sessions.get(S).completed.get(2).digest, digestOf(parseJson(t2)));
    assert.equal(DIGEST_VERSION, 2);
    second.engine.close();
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* db handle still open after a failed assertion */ } }
});

test("admission edge cases: unknown session, START not at seq 1, duplicate START does not reinitialise", async () => {
  const { engine } = make();
  assert.equal(body(await engine.decide(transferText("NOPE", 2, 1))).error, "UNKNOWN_SESSION");
  assert.equal((await engine.decide(startText("S-9").replace('"seq":1', '"seq":4'))).status, 400);
  assert.equal(engine.sessions.size, 0);
  const [a, b] = await Promise.all([engine.decide(startText(S)), engine.decide(startText(S, { receivedAt: "2026-12-10T22:40:00+06:00" }))]);
  assert.deepEqual(a, b);
  await engine.decide(transferText(S, 2, 100));
  const third = await engine.decide(startText(S)); // after progress: replay, balances untouched
  assert.deepEqual(third, a);
  assert.equal(balance(engine, "A-1"), 99900n);
  assert.equal((await engine.decide(startText(S, { balance: 5n }))).status, 409);
  assert.equal(body(await engine.decide(transferText(S, 2, 1, { account: "A-9" }))).error, "UNKNOWN_ACCOUNT");
});
