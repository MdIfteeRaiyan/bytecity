import http from "node:http";
import { fileURLToPath } from "node:url";
import { createEngine } from "./engine.js";

const MAX_BODY = 1024 * 1024;
const send = (res, status, payload) => {
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
};

// Each request awaits the shared per-seq Promise; closing the socket neither cancels it nor affects other waiters.
// Logs carry session ids, seqs and ranges only: never payloads, memos or credentials.
const logLine = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o }));
const errorLine = (e) => console.error(JSON.stringify({ t: new Date().toISOString(), event: "error", message: String(e?.message ?? e) }));

// Production state must survive a restart: DB_PATH must name a file on a persistent volume. Tests call createServer() with
// no argument and get in-memory SQLite.
export function resolveDbPath(env = process.env) {
  const p = env.DB_PATH?.trim();
  if (!p) throw new Error("DB_PATH is required: set it to a file on a persistent volume, for example /data/nightwatch.db");
  if (p === ":memory:" || p.startsWith("file::memory:")) throw new Error("DB_PATH must be a file on a persistent volume, not in-memory SQLite");
  return p;
}

export function createServer({ engine = createEngine({ dbPath: ":memory:", log: logLine, onError: errorLine }) } = {}) {
  const server = http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && path === "/health") return send(res, 200, '{"status":"ok"}');
    if (req.method === "POST" && path === "/decide") {
      const chunks = [];
      let size = 0;
      let tooBig = false;
      req.on("data", (c) => { size += c.length; if (size > MAX_BODY) tooBig = true; else chunks.push(c); });
      req.on("end", async () => {
        if (tooBig) return send(res, 400, '{"error":"MALFORMED_JSON"}');
        const r = await engine.decide(Buffer.concat(chunks).toString("utf8"));
        if (!res.destroyed) send(res, r.status, r.body);
      });
      return;
    }
    return send(res, 404, '{"error":"NOT_FOUND"}');
  });
  server.on("connection", (socket) => socket.setNoDelay(true)); // no Nagle delay on small replies
  server.engine = engine;
  server.on("close", () => engine.close());
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let engine;
  try {
    engine = createEngine({ dbPath: resolveDbPath(), log: logLine, onError: errorLine });
  } catch (e) {
    console.error(`nightwatch cannot start: ${e.message}`);
    process.exit(1);
  }
  const port = Number(process.env.PORT ?? 8080);
  createServer({ engine }).listen(port, "0.0.0.0", () => console.log(`nightwatch listening on ${port}`));
}
