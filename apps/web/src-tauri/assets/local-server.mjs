import { createRequire } from 'module'; const require = createRequire(import.meta.url);

// apps/local-server/src/index.ts
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join as join2 } from "node:path";

// apps/local-server/src/config.ts
import { homedir } from "node:os";
import { join } from "node:path";
var LOCAL_SERVER_HOST = "127.0.0.1";
var DEFAULT_LOCAL_SERVER_PORT = 37901;
var DEFAULT_DATA_DIR = join(homedir(), ".apertureprism");
function resolveLocalServerConfig(env = process.env) {
  return {
    host: LOCAL_SERVER_HOST,
    port: parsePort(env.AP_PORT ?? env.LOCAL_SERVER_PORT),
    dataDir: parseDataDir(env.AP_DATA_DIR)
  };
}
function parsePort(raw) {
  if (raw === void 0 || raw.trim() === "") return DEFAULT_LOCAL_SERVER_PORT;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`invalid local server port: ${raw}`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid local server port: ${raw}`);
  }
  return port;
}
function parseDataDir(raw) {
  if (raw === void 0 || raw.trim() === "") return DEFAULT_DATA_DIR;
  return raw;
}

// apps/local-server/src/server.ts
import { createServer } from "node:http";
var LOCAL_SERVER_VERSION = "1.3.0-beta.10";
var MAX_PORT_ATTEMPTS = 10;
function createLocalServer(options) {
  const createdAt = Date.now();
  let server = null;
  let actualPort = options.port;
  function allowedOrigin(origin) {
    if (!origin) return void 0;
    if (origin === `http://127.0.0.1:${actualPort}` || origin === `http://localhost:${actualPort}`) {
      return origin;
    }
    return void 0;
  }
  function sendJson(response, status, body, origin) {
    const payload = JSON.stringify(body);
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(payload))
    };
    if (origin) {
      headers["access-control-allow-origin"] = origin;
      headers["vary"] = "Origin";
    }
    response.writeHead(status, headers);
    response.end(payload);
  }
  function handleRequest(request, response) {
    const origin = allowedOrigin(request.headers.origin);
    if (request.method === "OPTIONS") {
      if (!origin) {
        sendJson(
          response,
          403,
          { status: "error", reason: "cors_forbidden" },
          void 0
        );
        return;
      }
      response.writeHead(204, {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
        vary: "Origin"
      });
      response.end();
      return;
    }
    if (request.method !== "GET") {
      sendJson(
        response,
        404,
        { status: "error", reason: "not_found" },
        origin
      );
      return;
    }
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/health/live") {
      const body = {
        ok: true,
        runtime: "local",
        version: LOCAL_SERVER_VERSION,
        pid: process.pid,
        uptimeMs: Math.max(0, Date.now() - createdAt)
      };
      sendJson(response, 200, body, origin);
      return;
    }
    if (pathname === "/health/ready") {
      sendJson(response, 200, { ok: true, checks: { dataDir: true } }, origin);
      return;
    }
    if (pathname === "/") {
      sendJson(
        response,
        200,
        {
          name: "AperturePrism local server",
          apiBase: `http://127.0.0.1:${actualPort}`
        },
        origin
      );
      return;
    }
    sendJson(response, 404, { status: "error", reason: "not_found" }, origin);
  }
  function listen(srv, port) {
    return new Promise((resolve, reject) => {
      const onError = (error) => {
        srv.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        srv.off("error", onError);
        resolve();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(port, options.host);
    });
  }
  async function start() {
    if (server) return { port: actualPort };
    let lastError;
    for (let offset = 0; offset < MAX_PORT_ATTEMPTS; offset += 1) {
      const candidate = options.port + offset;
      if (candidate > 65535) break;
      const srv = createServer(handleRequest);
      try {
        await listen(srv, candidate);
      } catch (error) {
        lastError = error;
        continue;
      }
      const address = srv.address();
      actualPort = typeof address === "object" && address !== null ? address.port : candidate;
      server = srv;
      console.log(`READY ${actualPort}`);
      return { port: actualPort };
    }
    const reason = lastError instanceof Error ? `: ${lastError.message}` : "";
    throw new Error(
      `unable to bind local server on ${options.host} ports ${options.port}..${options.port + MAX_PORT_ATTEMPTS - 1}${reason}`
    );
  }
  async function close() {
    const srv = server;
    if (!srv) return;
    server = null;
    srv.closeIdleConnections();
    await new Promise((resolve, reject) => {
      srv.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
  return { start, close };
}

// apps/local-server/src/index.ts
async function main() {
  const config = resolveLocalServerConfig();
  mkdirSync(config.dataDir, { recursive: true });
  const server = createLocalServer(config);
  const { port } = await server.start();
  const runtimeFile = join2(config.dataDir, "runtime.json");
  const runtime = {
    port,
    pid: process.pid,
    startedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  writeFileSync(runtimeFile, JSON.stringify(runtime, null, 2));
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } finally {
      rmSync(runtimeFile, { force: true });
    }
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}
function fail(error) {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(`[aprism-local] fatal: ${message}`);
  process.exit(1);
}
process.once("uncaughtException", fail);
process.once("unhandledRejection", fail);
main().catch(fail);
