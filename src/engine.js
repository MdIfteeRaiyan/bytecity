// Per-session sequencer (Problem Statement §5-6, §8.4; master §7).
// Admission is synchronous, so lookup + insert are atomic without locks. A session processes strictly in seq order,
// one event at a time; different sessions interleave freely. Nothing sleeps while holding session state: a missing
// seq only arms a monotonic timer. The shared per-seq Promise is independent of any HTTP connection.
// Compilation is synchronous and deterministic (no model call), so it cannot overrun a deadline and needs no timeout.
import { performance } from "node:perf_hooks";
import { preAdmit, digestOf, DIGEST_VERSION } from "./validation.js";
import { parseJson, stringifyJson } from "./json.js";
import { prepareRuleset } from "./rules.js";
import { startSession, transition } from "./ledger.js";
import { Store } from "./store.js";

export const GAP_MS = 1500; // wait for one missing seq
export const GAP_BUDGET_MS = 6000; // no waiting event is held past this, however many gaps precede it (HTTP limit is 8 s)

export const realClock = { now: () => performance.now(), setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) };

const reply = (status, body) => ({ status, body: typeof body === "string" ? body : JSON.stringify(body) });
const errorReply = (status, code) => reply(status, { error: code });

export function snapshotOf(state) {
  return stringifyJson({
    balances: [...state.balances], frozen: [...state.frozen], holds: [...state.holds], holdUsage: [...state.holdUsage],
    holdCapacity: state.holdCapacity, gapMs: state.gapMs, confirmedFraud: [...state.confirmedFraud], live: { default: state.live.default, rules: state.live.order },
  });
}

function restoreState(snapshotText, historyEvents) {
  const s = parseJson(snapshotText);
  const live = prepareRuleset(s.live);
  return {
    live,
    balances: new Map(s.balances),
    frozen: new Set(s.frozen),
    holds: new Map(s.holds.map(([seq, h]) => [Number(seq), h])),
    holdUsage: new Map(s.holdUsage.map(([k, n]) => [k, Number(n)])),
    holdCapacity: s.holdCapacity,
    gapMs: s.gapMs === undefined ? undefined : Number(s.gapMs),
    confirmedFraud: new Set(s.confirmedFraud),
    history: historyEvents,
    bySeq: new Map(historyEvents.map((e) => [Number(e.seq), e])),
  };
}

export function createEngine({ dbPath = ":memory:", store = new Store(dbPath), clock = realClock, gapMs = GAP_MS, gapBudgetMs = GAP_BUDGET_MS, onError = () => {}, log = () => {} } = {}) {
  const sessions = new Map();

  function newSession(id, accounts) {
    return { id, accounts, state: null, nextSeq: 1, skipped: [], pending: new Map(), completed: new Map(), pumping: false, timer: null, gap: null };
  }

  // Restart policy: committed work comes back from disk verbatim; pending (uncommitted) requests are gone and their
  // clients simply retry. Identity digests written under an older version are recomputed from the journalled raw text.
  function restore() {
    const { sessions: rows, journal, responses } = store.loadAll();
    const rawBy = new Map(journal.map((j) => [`${j.session_id}\u0000${j.seq}`, j.raw]));
    for (const row of rows) {
      const events = journal.filter((j) => j.session_id === row.session_id).map((j) => parseJson(j.raw));
      const state = restoreState(row.snapshot, events);
      const sess = newSession(row.session_id, new Set(state.balances.keys()));
      sess.state = state;
      sess.nextSeq = Number(row.next_seq);
      sess.skipped = JSON.parse(row.skipped);
      for (const r of responses.filter((x) => x.session_id === row.session_id)) {
        const digest = Number(r.digest_version) === DIGEST_VERSION ? r.digest : digestOf(parseJson(rawBy.get(`${r.session_id}\u0000${r.seq}`)));
        sess.completed.set(Number(r.seq), { digest, status: Number(r.status), body: r.body });
      }
      sessions.set(row.session_id, sess);
    }
  }
  restore();

  const lookupAccounts = (id) => sessions.get(id)?.accounts ?? null;

  // Synchronous admission: returns { status, body } or { promise }.
  function admit(text) {
    const pre = preAdmit(text, lookupAccounts);
    if (!pre.ok) return reply(pre.status, pre.body);
    const { event, digest } = pre;
    const seq = Number(event.seq);
    let sess = sessions.get(event.session_id);
    if (!sess) {
      if (event.type !== "SESSION_START" || seq !== 1) return errorReply(400, "INVALID_FIELD"); // only a seq-1 START creates a night
      sess = newSession(event.session_id, new Set(event.config.accounts.map((a) => a.account_id)));
      sessions.set(sess.id, sess);
      log({ event: "session_created", session: sess.id });
    }
    const done = sess.completed.get(seq);
    if (done) return done.digest === digest ? { status: done.status, body: done.body } : errorReply(409, "PAYLOAD_MISMATCH");
    const waiting = sess.pending.get(seq);
    if (waiting) return waiting.digest === digest ? { promise: waiting.promise } : errorReply(409, "PAYLOAD_MISMATCH");
    if (seq < sess.nextSeq) return errorReply(409, "STALE_SEQ"); // skipped by a gap, or otherwise never accepted
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    sess.pending.set(seq, { seq, event, raw: text, digest, promise, resolve, admittedAt: clock.now() });
    kick(sess);
    return { promise };
  }

  async function decide(text) {
    const r = admit(text); // runs synchronously up to here: admission and cache lookup are atomic
    return r.promise ? r.promise : r;
  }

  const yieldTurn = () => new Promise((r) => setImmediate(r));

  function kick(sess) {
    if (sess.pumping) return;
    sess.pumping = true;
    pump(sess).catch((e) => onError(e));
  }

  async function pump(sess) {
    try {
      for (;;) {
        const p = sess.pending.get(sess.nextSeq);
        if (!p) break;
        process1(sess, p);
        await yieldTurn(); // lets other sessions run; the next event is re-read afterwards
      }
      armGap(sess);
    } finally {
      sess.pumping = false;
    }
  }

  function process1(sess, p) {
    try {
      const result = sess.state === null && p.event.type === "SESSION_START" ? startSession(p.event) : transition(sess.state, p.event);
      const body = stringifyJson(result.body);
      const nextSeq = sess.nextSeq + 1;
      store.commitEvent({ sessionId: sess.id, seq: p.seq, raw: p.raw, digest: p.digest, digestVersion: DIGEST_VERSION, status: result.status, body, snapshot: snapshotOf(result.state), nextSeq, skipped: JSON.stringify(sess.skipped) });
      sess.state = result.state; // durable first, then visible
      sess.nextSeq = nextSeq;
      sess.gap = null;
      sess.completed.set(p.seq, { digest: p.digest, status: result.status, body });
      sess.pending.delete(p.seq);
      if (result.status === 422) log({ event: "compilation_failed", session: sess.id, seq: p.seq });
      p.resolve({ status: result.status, body });
    } catch (error) {
      onError(error);
      sess.pending.delete(p.seq); // nothing was applied; the client may retry this seq
      p.resolve(errorReply(500, "INTERNAL"));
    }
  }

  // Arm (never restart) the timer for the missing slot at the head of the line while a higher seq waits.
  function armGap(sess) {
    if (sess.pending.size === 0) { disarm(sess); return; }
    if (sess.gap && sess.gap.seq === sess.nextSeq && sess.timer !== null) return;
    disarm(sess);
    const now = clock.now();
    const oldest = Math.min(...[...sess.pending.values()].map((p) => p.admittedAt));
    const deadline = Math.min(now + (sess.state?.gapMs ?? gapMs), oldest + gapBudgetMs);
    sess.gap = { seq: sess.nextSeq, deadline };
    sess.gapStart = now;
    sess.timer = clock.setTimeout(() => onGap(sess), Math.max(0, deadline - now));
  }

  function disarm(sess) {
    if (sess.timer !== null) clock.clearTimeout(sess.timer);
    sess.timer = null;
    sess.gap = null;
  }

  // Deadline reached: the whole contiguous missing range up to the first pending seq is given up, then processing resumes.
  function onGap(sess) {
    sess.timer = null;
    const first = Math.min(...sess.pending.keys());
    if (sess.pending.size > 0 && first > sess.nextSeq) {
      const next = [...sess.skipped, [sess.nextSeq, first - 1]];
      try {
        store.saveCursor(sess.id, first, JSON.stringify(next));
        sess.skipped = next;
        sess.nextSeq = first;
        log({ event: "gap_skip", session: sess.id, from: sess.skipped.at(-1)[0], to: sess.skipped.at(-1)[1], waited_ms: Math.round(clock.now() - (sess.gapStart ?? clock.now())) });
      } catch (error) { onError(error); }
    }
    sess.gap = null;
    kick(sess);
  }

  return {
    decide,
    sessions,
    close() { for (const s of sessions.values()) disarm(s); store.close(); },
  };
}
