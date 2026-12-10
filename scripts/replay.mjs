// Practice replay harness. Usage: node scripts/replay.mjs <baseUrl> <fixture.json> [namespace]
// Reads deliveries by wave semantics (an "ooo" block is sent concurrently in its explicit order, <=100 ms apart),
// sends them to /decide, and compares status plus every graded field with no tolerance. The fixture is never modified.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseJson, stringifyJson } from "../src/json.js";

const STAGGER_MS = 40; // spec: at most 100 ms inside a wave
const MONEY = new Set(["TRANSFER", "MFS_CASHOUT", "CARD_TXN", "BILL_PAY", "SALARY_CREDIT", "REMITTANCE_IN"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GRADED = ["decision", "reason_codes", "matched_rules", "actions"];

// Type-sensitive JSON equality: 15 vs 15.0 vs "15" vs true are four different values.
export function strictEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && strictEqual(a[k], b[k]));
}
const show = (v) => (v === undefined ? "<absent>" : stringifyJson(v));

// Returns a list of {seq, path, expected, actual}; empty means every graded check passed.
export function compareDelivery(delivery, got) {
  const seq = Number(delivery.event.seq);
  const diffs = [];
  const diff = (path, expected, actual) => diffs.push({ seq, path, expected: show(expected), actual: show(actual) });
  if (got.status !== Number(delivery.status)) diff("status", delivery.status, got.status);
  let body;
  try { body = parseJson(got.body); } catch { diff("body", "JSON object", got.body.slice(0, 80)); return diffs; }
  const want = delivery.body;
  if (want.error !== undefined || body.error !== undefined) { if (want.error !== body.error) diff("error", want.error, body.error); return diffs; }
  for (const f of GRADED) if (!strictEqual(want[f], body[f])) diff(f, want[f], body[f]);
  const money = MONEY.has(delivery.event.type);
  if (money) {
    if (!strictEqual(want.balance_after, body.balance_after)) diff("balance_after", want.balance_after, body.balance_after);
    if (typeof body.explanation !== "string" || body.explanation.length === 0) diff("explanation", "non-empty string", body.explanation);
  } else if (body.balance_after !== undefined && body.balance_after !== null) diff("balance_after", "absent or null", body.balance_after);
  if (want.facts !== undefined) {
    const have = body.facts ?? {};
    for (const k of new Set([...Object.keys(want.facts), ...Object.keys(have)])) if (!strictEqual(want.facts[k], have[k])) diff(`facts.${k}`, want.facts[k], have[k]);
  } else if (body.facts && Object.keys(body.facts).length) diff("facts", "absent or {}", body.facts);
  return diffs;
}

function makePoster(baseUrl) {
  const url = new URL(baseUrl);
  const lib = url.protocol === "https:" ? https : http;
  const agent = new lib.Agent({ keepAlive: true });
  const post = (text) => new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = lib.request({ hostname: url.hostname, port: url.port || (url.protocol === "https:" ? 443 : 80), method: "POST", path: "/decide", agent, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(text) } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8"), ms: performance.now() - t0 }));
    });
    req.setTimeout(8000, () => req.destroy(new Error("8 s timeout")));
    req.on("error", reject);
    req.end(text);
  });
  return { post, close: () => agent.destroy() };
}

// Groups deliveries into steps: a lone "seq" delivery, or an "ooo" block sent concurrently in wave.order.
export function planSteps(fixture) {
  const steps = [];
  for (const d of fixture.deliveries) {
    if (d.wave !== "ooo") { steps.push({ kind: "seq", deliveries: [d] }); continue; }
    if (steps.some((s) => s.block === d.block)) continue;
    const block = fixture.deliveries.filter((x) => x.wave === "ooo" && x.block === d.block);
    const order = fixture.waves[d.block]?.order ?? block.map((x) => Number(x.event.seq));
    steps.push({ kind: "ooo", block: d.block, deliveries: order.map((seq) => block.find((x) => Number(x.event.seq) === Number(seq))) });
  }
  return steps;
}

export async function replay({ baseUrl, fixturePath, namespace = `P-${Date.now().toString(36)}` }) {
  const fixture = parseJson(fs.readFileSync(fixturePath, "utf8"));
  const { post, close } = makePoster(baseUrl);
  const withNamespace = (event) => ({ ...event, session_id: `${event.session_id}-${namespace}` });
  const arrivals = [];
  const results = [];
  const diffs = [];
  let checks = 0;
  try {
    for (const step of planSteps(fixture)) {
      const send = async (d) => {
        arrivals.push(Number(d.event.seq));
        const r = await post(stringifyJson(withNamespace(d.event)));
        results.push({ seq: Number(d.event.seq), type: d.event.type, wave: d.wave, ms: r.ms, status: r.status, body: r.body });
        checks += 6 + (d.body.facts ? Object.keys(d.body.facts).length : 0);
        diffs.push(...compareDelivery(d, r));
      };
      if (step.kind === "seq") await send(step.deliveries[0]);
      else {
        const inflight = [];
        for (const d of step.deliveries) { inflight.push(send(d)); await sleep(STAGGER_MS); }
        await Promise.all(inflight);
      }
    }
  } finally { close(); }
  return { namespace, arrivals, results, diffs, checks, deliveries: fixture.deliveries.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [baseUrl, fixturePath, namespace] = process.argv.slice(2);
  if (!baseUrl || !fixturePath) { console.error("usage: node scripts/replay.mjs <baseUrl> <fixture.json> [namespace]"); process.exit(2); }
  const health = await fetch(`${baseUrl}/health`);
  console.log(`health: ${health.status} ${await health.text()}`);
  const r = await replay({ baseUrl, fixturePath, namespace });
  console.log(`namespace ${r.namespace}; arrival order at the service: ${r.arrivals.join(",")}`);
  for (const x of r.results) console.log(`seq ${x.seq} ${x.type} (${x.wave}) -> ${x.status} in ${x.ms.toFixed(1)} ms`);
  console.log(`${r.deliveries} deliveries, ${r.checks} graded checks, ${r.diffs.length} differences`);
  for (const d of r.diffs) console.log(`  DIFF seq ${d.seq} ${d.path}: expected ${d.expected}, got ${d.actual}`);
  process.exit(r.diffs.length ? 1 : 0);
}
