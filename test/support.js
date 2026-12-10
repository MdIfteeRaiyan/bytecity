// Shared test helpers: valid wire events, a controllable monotonic clock, seeded shuffles.
import { stringifyJson } from "../src/json.js";

export const TS = "2026-12-10T22:30:00+06:00";
export const DEFAULT = { decision: "APPROVE", reason: "NONE" };
const customer = (id = "C-1") => ({ id, segment: "SALARIED", age_band: "26-35", account_age_days: 1460n, last_active_days: 1n, avg_monthly_out: 30000n, home_geo: "Rajshahi" });
const base = (sid, seq, type, o) => ({ session_id: sid, seq: BigInt(seq), type, ts: o.ts ?? TS, received_at: o.received_at ?? o.ts ?? TS });

export const startText = (sid, { balance = 100000n, cap = 5n, rules = [], accounts, extra = {}, receivedAt } = {}) => stringifyJson({
  ...base(sid, 1, "SESSION_START", { received_at: receivedAt }),
  config: { night_start: TS, night_end: "2026-12-11T04:00:00+06:00", hold_capacity_per_hour: cap, gap_timeout_ms: 1500n, accounts: accounts ?? [{ account_id: "A-1", customer_id: "C-1", balance: BigInt(balance) }, { account_id: "A-2", customer_id: "C-2", balance: 5000n }], rules: { version: "R-1", default: DEFAULT, rules } },
  ...extra,
});
export const transferText = (sid, seq, amount, { account = "A-1", ts, receivedAt, rail = "NPSB", payee = "X-1", extra = {} } = {}) => stringifyJson({
  ...base(sid, seq, "TRANSFER", { ts, received_at: receivedAt }), customer: customer(account === "A-2" ? "C-2" : "C-1"), account_id: account, amount: BigInt(amount), rail, device_id: "D-1", geo: "Dhaka",
  counterparty: { account_id: payee, bank: "B", name: "N", first_seen: null }, ...extra,
});
export const salaryText = (sid, seq, amount, { account = "A-1" } = {}) => stringifyJson({ ...base(sid, seq, "SALARY_CREDIT", {}), customer: customer(), account_id: account, amount: BigInt(amount), source: "ACME" });
export const loginText = (sid, seq) => stringifyJson({ ...base(sid, seq, "LOGIN", {}), customer: customer(), device_id: "D-1", geo: "Dhaka", success: true });
export const endText = (sid, seq) => stringifyJson(base(sid, seq, "SESSION_END", {}));
export const updateText = (sid, seq, rules) => stringifyJson({ ...base(sid, seq, "RULES_UPDATE", {}), rules: { version: "R-2", default: DEFAULT, rules } });
export const verdictText = (sid, seq, ref, verdict) => stringifyJson({ ...base(sid, seq, "ANALYST_VERDICT", {}), ref_seq: BigInt(ref), verdict });

export const GOOD_RULE = { id: "R-BIG", priority: 1, enabled: true, text: "If the amount is more than 50000, hold it as an account takeover and keep checking the rest." };
export const BAD_RULE = { id: "R-BAD", priority: 2, enabled: true, text: "If the moon is full, hold it with no fraud reason and keep checking the rest." };

export function fakeClock() {
  let t = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (f, ms) => { timers.set(++nextId, { at: t + ms, f }); return nextId; },
    clearTimeout: (id) => { timers.delete(id); },
    timers: () => timers.size,
    advance(ms) {
      const target = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        t = Math.max(t, due[1].at);
        due[1].f();
      }
      t = target;
    },
  };
}

export const settle = async (turns = 10) => { for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r)); };

export function mulberry32(seed) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
}
export function shuffled(items, rand) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
