// Slice 11: production entry point (src/server.js run as `npm start` does). Behaviour under test: DB_PATH is mandatory and
// must be a file, and committed replies (200 and cached 422) replay identically after the process is killed and restarted.
// Existing files: test/http.test.js and test/replay.test.js boot the server in-process; none starts the real entry point.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDbPath } from "../src/server.js";
import { parseJson } from "../src/json.js";
import { startText, transferText, updateText, BAD_RULE } from "./support.js";

const ENTRY = fileURLToPath(new URL("../src/server.js", import.meta.url));
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(env) {
  const port = await freePort();
  const child = spawn(process.execPath, [ENTRY], { env: { ...process.env, PORT: String(port), ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).status === 200) break; } catch { /* not up yet */ }
    await sleep(50);
  }
  const post = async (text) => { const r = await fetch(`http://127.0.0.1:${port}/decide`, { method: "POST", body: text }); return { status: r.status, body: await r.text() }; };
  const stop = () => new Promise((resolve) => { child.once("exit", resolve); child.kill(); });
  return { port, post, stop, output: () => out };
}

test("resolveDbPath: required, never in-memory, otherwise the exact path", () => {
  assert.throws(() => resolveDbPath({}), /DB_PATH is required/);
  assert.throws(() => resolveDbPath({ DB_PATH: "  " }), /DB_PATH is required/);
  assert.throws(() => resolveDbPath({ DB_PATH: ":memory:" }), /not in-memory/);
  assert.throws(() => resolveDbPath({ DB_PATH: "file::memory:?cache=shared" }), /not in-memory/);
  assert.equal(resolveDbPath({ DB_PATH: "/data/nightwatch.db" }), "/data/nightwatch.db");
});

test("npm start entry point exits 1 with a clear message when DB_PATH is missing, in-memory, or on a missing volume", () => {
  const run = (env) => spawnSync(process.execPath, [ENTRY], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8", timeout: 10000 });
  for (const env of [{}, { DB_PATH: ":memory:" }]) {
    const r = run(env);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /nightwatch cannot start: DB_PATH/);
  }
  const missingVolume = run({ DB_PATH: path.join(os.tmpdir(), "nw-no-such-volume-xyz", "n.db") });
  assert.equal(missingVolume.status, 1);
  assert.match(missingVolume.stderr, /nightwatch cannot start/);
});

test("kill and restart the real process: committed 200 and cached 422 replay byte-for-byte, no second balance or history effect", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nw-deploy-"));
  const env = { DB_PATH: path.join(dir, "nightwatch.db") };
  let svc;
  try {
    svc = await launch(env);
    const hold = { id: "R-H", priority: 1, enabled: true, text: "If the amount is more than 1000, hold it as mule activity and keep checking the rest." };
    const wire = [
      startText("D-1", { rules: [hold], cap: 5n }),
      transferText("D-1", 2, 5000, { receivedAt: "2026-12-10T22:31:00+06:00" }), // HOLD: 5000 reserved
      transferText("D-1", 3, 10),
      updateText("D-1", 4, [BAD_RULE]), // cached 422
    ];
    const first = [];
    for (const w of wire) first.push(await svc.post(w));
    assert.deepEqual(first.map((r) => r.status), [200, 200, 200, 422]);
    assert.equal(parseJson(first[1].body).decision, "HOLD");
    assert.equal(parseJson(first[2].body).balance_after, 94990n);
    await svc.stop();

    svc = await launch(env);
    const again = [];
    for (const w of wire) again.push(await svc.post(w.replace(/"received_at":"[^"]+"/, '"received_at":"2026-12-11T01:00:00+06:00"'))); // same payload, only received_at differs
    assert.deepEqual(again, first); // identical status and body, including the 422
    const next = parseJson((await svc.post(transferText("D-1", 5, 10))).body);
    assert.equal(next.balance_after, 94980n); // exactly one more debit: nothing was applied twice
    assert.deepEqual((await svc.post(transferText("D-1", 3, 11))).status, 409); // a changed amount at a stored seq still mismatches
    t.diagnostic(`restart replay: ${again.map((r) => r.status).join(",")} identical; balance after next event ${next.balance_after}`);
  } finally {
    if (svc) await svc.stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* file may still be held briefly on Windows */ }
  }
});
