// PR-0 最小本地后端：只验证「Node 在 Android 上能起来 + 监听 127.0.0.1」。
// 后续 PR 会把 apps/api 的路由逐步迁进来。
import http from "node:http";
import process from "node:process";

const port = Number(process.env.AP_PORT ?? 37901);
const host = "127.0.0.1";

const server = http.createServer((req, res) => {
  if (req.url === "/health/live") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        ok: true,
        runtime: "node",
        version: process.version,
        pid: process.pid,
        uptime: Math.round(process.uptime()),
      }),
    );
    return;
  }
  res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: false, error: "not_found" }));
});

server.listen(port, host, () => {
  console.log(`[aprism-local] listening on http://${host}:${port}`);
});
