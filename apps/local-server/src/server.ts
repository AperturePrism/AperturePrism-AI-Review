import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type {
  ListEventsInput,
  ListEventsResult,
} from "@apertureprism/database/sqlite/task-store";
import type { RuntimeStatus } from "./runtime.js";

/** 健康检查里暴露的本地服务版本，与 APP 版本保持一致。 */
const LOCAL_SERVER_VERSION = "1.3.0-beta.10";

/** 配置端口被占用时最多向后尝试的端口数量。 */
const MAX_PORT_ATTEMPTS = 10;

/** `/events/poll` 默认与最大返回条数。 */
const EVENTS_POLL_DEFAULT_LIMIT = 50;
const EVENTS_POLL_MAX_LIMIT = 100;

export interface LocalServerOptions {
  host: string;
  port: number;
  dataDir: string;
}

/** 只暴露本地服务需要的运行时能力，便于测试注入 stub。 */
export interface LocalServerRuntime {
  status(): RuntimeStatus;
  listEvents(input?: ListEventsInput): Promise<ListEventsResult>;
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
 * 向后尝试最多 10 个端口。runtime 可选：不传时只提供 PR-7 的健康检查。
 */
export function createLocalServer(
  options: LocalServerOptions,
  runtime?: LocalServerRuntime,
): LocalServer {
  const createdAt = Date.now();
  let server: Server | null = null;
  let actualPort = options.port;

  /** Tauri WebView 在 Android/iOS 上使用的固定 WebView 源。 */
  const TAURI_WEBVIEW_ORIGINS = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
  ];

  function allowedOrigin(origin: string | undefined): string | undefined {
    if (!origin) return undefined;
    if (
      origin === `http://127.0.0.1:${actualPort}` ||
      origin === `http://localhost:${actualPort}` ||
      TAURI_WEBVIEW_ORIGINS.includes(origin)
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

  function sendError(
    response: ServerResponse,
    status: number,
    reason: string,
    origin: string | undefined,
  ): void {
    sendJson(response, status, { status: "error", reason }, origin);
  }

  async function handleEventsPoll(
    searchParams: URLSearchParams,
    response: ServerResponse,
    origin: string | undefined,
  ): Promise<void> {
    if (!runtime) {
      sendError(response, 404, "not_found", origin);
      return;
    }

    let limit = EVENTS_POLL_DEFAULT_LIMIT;
    const rawLimit = searchParams.get("limit");
    if (rawLimit !== null && rawLimit.trim() !== "") {
      if (!/^\d+$/.test(rawLimit.trim())) {
        sendError(response, 400, "invalid_limit", origin);
        return;
      }
      limit = Number(rawLimit.trim());
      if (limit < 1 || limit > EVENTS_POLL_MAX_LIMIT) {
        sendError(response, 400, "invalid_limit", origin);
        return;
      }
    }

    const cursor = searchParams.get("cursor");
    const input: ListEventsInput =
      cursor !== null && cursor !== "" ? { after: cursor, limit } : { limit };

    try {
      const result = await runtime.listEvents(input);
      sendJson(response, 200, result, origin);
    } catch (error) {
      if (error instanceof RangeError) {
        sendError(response, 400, "invalid_cursor", origin);
        return;
      }
      throw error;
    }
  }

  async function handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const origin = allowedOrigin(request.headers.origin);

    if (request.method === "OPTIONS") {
      if (!origin) {
        sendError(response, 403, "cors_forbidden", undefined);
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
      sendError(response, 404, "not_found", origin);
      return;
    }

    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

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
      if (runtime) {
        sendJson(
          response,
          200,
          {
            ok: true,
            checks: {
              dataDir: true,
              database: runtime.status().database.ready,
            },
          },
          origin,
        );
      } else {
        sendJson(
          response,
          200,
          { ok: true, checks: { dataDir: true } },
          origin,
        );
      }
      return;
    }

    if (pathname === "/runtime/status") {
      if (!runtime) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      sendJson(response, 200, runtime.status(), origin);
      return;
    }

    if (pathname === "/events/poll") {
      await handleEventsPoll(url.searchParams, response, origin);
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

    sendError(response, 404, "not_found", origin);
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

      const srv = createServer((request, response) => {
        void handleRequest(request, response).catch((error: unknown) => {
          if (!response.headersSent) {
            sendError(response, 500, "internal_error", undefined);
          } else {
            response.destroy(error instanceof Error ? error : undefined);
          }
        });
      });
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

    const reason = lastError instanceof Error ? `: ${lastError.message}` : "";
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
