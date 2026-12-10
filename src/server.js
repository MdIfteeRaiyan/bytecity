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
export function createServer({ engine = createEngine({ dbPath: process.env.DB_PATH ?? ":memory:", log: logLine, onError: (e) => console.error(JSON.stringify({ t: new Date().toISOString(), event: "error", message: String(e?.message ?? e) })) }) } = {}) {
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
  const port = Number(process.env.PORT ?? 8080);
  createServer().listen(port, "0.0.0.0", () => console.log(`nightwatch listening on ${port}`));
}
