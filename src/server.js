import http from "node:http";
import { fileURLToPath } from "node:url";

const json = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
};

export function createServer() {
  return http.createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && path === "/health") return json(res, 200, { status: "ok" });
    // /decide arrives in stage 03; not exposed until fully correct.
    return json(res, 404, { error: "NOT_FOUND" });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 8080);
  createServer().listen(port, "0.0.0.0", () => console.log(`nightwatch listening on ${port}`));
}
