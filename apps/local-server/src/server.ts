import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

/** 健康检查里暴露的本地服务版本，与 APP 版本保持一致。 */
const LOCAL_SERVER_VERSION = "1.3.0-beta.10";

/** 配置端口被占用时最多向后尝试的端口数量。 */
const MAX_PORT_ATTEMPTS = 10;

export interface LocalServerOptions {
  host: string;
  port: number;
  dataDir: string;
}

export interface LocalServerStartResult {
  port: number;
}

export interface LocalServer {
  start(): Promise<LocalServerStartResult>;
  close(): Promise<void>;
}

interface HealthLiveBody {
  ok: true;
  runtime: "local";
  version: string;
  pid: number;
  uptimeMs: number;
}

/**
 * 创建本地 HTTP 服务。
 *
 * 仅监听传入的 host（调用方固定为 127.0.0.1）；端口被占用时从配置端口开始
 * 向后尝试最多 10 个端口。PR-7 只提供健康检查与根路由，不接业务 API。
 */
export function createLocalServer(options: LocalServerOptions): LocalServer {
  const createdAt = Date.now();
  let server: Server | null = null;
  let actualPort = options.port;

  function allowedOrigin(origin: string | undefined): string | undefined {
    if (!origin) return undefined;
    if (
      origin === `http://127.0.0.1:${actualPort}` ||
      origin === `http://localhost:${actualPort}`
    ) {
      return origin;
    }
    return undefined;
  }

  function sendJson(
    response: ServerResponse,
    status: number,
    body: unknown,
    origin: string | undefined,
  ): void {
    const payload = JSON.stringify(body);
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(payload)),
    };
    if (origin) {
      headers["access-control-allow-origin"] = origin;
      headers["vary"] = "Origin";
    }
    response.writeHead(status, headers);
    response.end(payload);
  }

  function handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): void {
    const origin = allowedOrigin(request.headers.origin);

    if (request.method === "OPTIONS") {
      if (!origin) {
        sendJson(
          response,
          403,
          { status: "error", reason: "cors_forbidden" },
          undefined,
        );
        return;
      }
      response.writeHead(204, {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
        vary: "Origin",
      });
      response.end();
      return;
    }

    if (request.method !== "GET") {
      sendJson(
        response,
        404,
        { status: "error", reason: "not_found" },
        origin,
      );
      return;
    }

    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;

    if (pathname === "/health/live") {
      const body: HealthLiveBody = {
        ok: true,
        runtime: "local",
        version: LOCAL_SERVER_VERSION,
        pid: process.pid,
        uptimeMs: Math.max(0, Date.now() - createdAt),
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
          apiBase: `http://127.0.0.1:${actualPort}`,
        },
        origin,
      );
      return;
    }

    sendJson(response, 404, { status: "error", reason: "not_found" }, origin);
  }

  function listen(srv: Server, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        srv.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        srv.off("error", onError);
        resolve();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(port, options.host);
    });
  }

  async function start(): Promise<LocalServerStartResult> {
    if (server) return { port: actualPort };

    let lastError: unknown;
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
      actualPort =
        typeof address === "object" && address !== null
          ? address.port
          : candidate;
      server = srv;
      console.log(`READY ${actualPort}`);
      return { port: actualPort };
    }

    const reason =
      lastError instanceof Error ? `: ${lastError.message}` : "";
    throw new Error(
      `unable to bind local server on ${options.host} ports ${options.port}..${options.port + MAX_PORT_ATTEMPTS - 1}${reason}`,
    );
  }

  async function close(): Promise<void> {
    const srv = server;
    if (!srv) return;
    server = null;
    srv.closeIdleConnections();
    await new Promise<void>((resolve, reject) => {
      srv.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  return { start, close };
}
