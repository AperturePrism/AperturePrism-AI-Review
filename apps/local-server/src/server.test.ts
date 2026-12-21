import { afterEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalServer } from "./server.js";
import type {
  LocalServer,
  LocalServerOptions,
  LocalServerRuntime,
} from "./server.js";
import type { RuntimeStatus, WorkerStatus } from "./runtime.js";
import type {
  ListEventsInput,
  ListEventsResult,
} from "@apertureprism/database/sqlite/task-store";

const DATA_DIR = join(tmpdir(), "aprism-local-server-test");

interface LiveBody {
  ok: boolean;
  runtime: string;
  version: string;
  pid: number;
  uptimeMs: number;
}

function baseUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

function workerStatus(overrides: Partial<WorkerStatus> = {}): WorkerStatus {
  return {
    enabled: true,
    intervalMs: 5000,
    running: false,
    runs: 0,
    lastStartedAt: null,
    lastFinishedAt: null,
    lastRunAt: null,
    lastError: null,
    ...overrides,
  };
}

function stubRuntimeStatus(): RuntimeStatus {
  return {
    startedAt: "2026-12-06T00:00:00.000Z",
    database: { file: join(DATA_DIR, "app.db"), ready: true },
    workers: {
      analysis: workerStatus(),
      scan: workerStatus({ intervalMs: 60000 }),
      index: workerStatus({ intervalMs: 300000 }),
    },
  };
}

describe("createLocalServer", () => {
  const servers: LocalServer[] = [];

  function makeServer(
    overrides: Partial<LocalServerOptions> = {},
    runtime?: LocalServerRuntime,
  ): LocalServer {
    const server = createLocalServer(
      {
        host: "127.0.0.1",
        port: 0,
        dataDir: DATA_DIR,
        ...overrides,
      },
      runtime,
    );
    servers.push(server);
    return server;
  }

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it("serves health endpoints, root and JSON 404 over real HTTP", async () => {
    const server = makeServer();
    const { port } = await server.start();
    expect(port).toBeGreaterThan(0);

    const live = await fetch(`${baseUrl(port)}/health/live`);
    expect(live.status).toBe(200);
    const liveBody = (await live.json()) as LiveBody;
    expect(liveBody.ok).toBe(true);
    expect(liveBody.runtime).toBe("local");
    expect(typeof liveBody.version).toBe("string");
    expect(liveBody.pid).toBe(process.pid);
    expect(liveBody.uptimeMs).toBeGreaterThanOrEqual(0);

    const ready = await fetch(`${baseUrl(port)}/health/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ ok: true, checks: { dataDir: true } });

    const root = await fetch(`${baseUrl(port)}/`);
    expect(root.status).toBe(200);
    expect(await root.json()).toEqual({
      name: "AperturePrism local server",
      apiBase: `http://127.0.0.1:${port}`,
    });

    const missing = await fetch(`${baseUrl(port)}/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      status: "error",
      reason: "not_found",
    });
  });

  it("only allows loopback CORS origins and handles OPTIONS", async () => {
    const server = makeServer();
    const { port } = await server.start();

    const loopback = `http://127.0.0.1:${port}`;
    const localhost = `http://localhost:${port}`;

    const fromLoopback = await fetch(`${baseUrl(port)}/health/live`, {
      headers: { origin: loopback },
    });
    expect(fromLoopback.headers.get("access-control-allow-origin")).toBe(
      loopback,
    );

    const fromLocalhost = await fetch(`${baseUrl(port)}/health/live`, {
      headers: { origin: localhost },
    });
    expect(fromLocalhost.headers.get("access-control-allow-origin")).toBe(
      localhost,
    );

    const fromEvil = await fetch(`${baseUrl(port)}/health/live`, {
      headers: { origin: "http://evil.example" },
    });
    expect(fromEvil.headers.get("access-control-allow-origin")).toBeNull();

    const preflight = await fetch(`${baseUrl(port)}/health/live`, {
      method: "OPTIONS",
      headers: { origin: loopback },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(loopback);
    expect(preflight.headers.get("access-control-allow-methods")).toContain(
      "GET",
    );

    const forbiddenPreflight = await fetch(`${baseUrl(port)}/health/live`, {
      method: "OPTIONS",
      headers: { origin: "http://evil.example" },
    });
    expect(forbiddenPreflight.status).toBe(403);
    expect(
      forbiddenPreflight.headers.get("access-control-allow-origin"),
    ).toBeNull();
  });

  it("allows Tauri WebView origins and rejects unknown origins", async () => {
    const server = makeServer();
    const { port } = await server.start();

    const tauriOrigins = [
      "tauri://localhost",
      "http://tauri.localhost",
      "https://tauri.localhost",
    ];
    for (const origin of tauriOrigins) {
      const response = await fetch(`${baseUrl(port)}/health/live`, {
        headers: { origin },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBe(origin);

      const preflight = await fetch(`${baseUrl(port)}/health/live`, {
        method: "OPTIONS",
        headers: { origin },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe(origin);
    }

    const rejected = await fetch(`${baseUrl(port)}/health/live`, {
      headers: { origin: "https://unknown.example" },
    });
    expect(rejected.status).toBe(200);
    expect(rejected.headers.get("access-control-allow-origin")).toBeNull();

    const rejectedPreflight = await fetch(`${baseUrl(port)}/health/live`, {
      method: "OPTIONS",
      headers: { origin: "https://unknown.example" },
    });
    expect(rejectedPreflight.status).toBe(403);
    expect(
      rejectedPreflight.headers.get("access-control-allow-origin"),
    ).toBeNull();
  });

  it("moves to the next port when the configured port is taken", async () => {
    const first = makeServer();
    const { port } = await first.start();

    const second = makeServer({ port });
    const result = await second.start();
    expect(result.port).toBeGreaterThan(port);
  });

  it("releases the port after close", async () => {
    const first = makeServer();
    const { port } = await first.start();
    await first.close();

    const second = makeServer({ port });
    const result = await second.start();
    expect(result.port).toBe(port);
  });

  it("exposes runtime status and database readiness when runtime is provided", async () => {
    const status = stubRuntimeStatus();
    const runtime: LocalServerRuntime = {
      status: () => status,
      listEvents: async () => ({
        events: [],
        nextCursor: null,
        hasMore: false,
      }),
    };
    const server = makeServer({}, runtime);
    const { port } = await server.start();

    const ready = await fetch(`${baseUrl(port)}/health/ready`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({
      ok: true,
      checks: { dataDir: true, database: true },
    });

    const runtimeStatus = await fetch(`${baseUrl(port)}/runtime/status`);
    expect(runtimeStatus.status).toBe(200);
    expect(await runtimeStatus.json()).toEqual(status);
  });

  it("polls events with cursor and limit and returns the store payload", async () => {
    const result = {
      events: [
        {
          id: "event-1",
          taskId: "task-1",
          eventType: "task.created",
          data: {},
          createdAt: "2026-12-06T00:00:00.000Z",
        },
      ],
      nextCursor: "next",
      hasMore: true,
    } as unknown as ListEventsResult;
    const listEvents = vi.fn(async (_input?: ListEventsInput) => result);
    const runtime: LocalServerRuntime = {
      status: stubRuntimeStatus,
      listEvents,
    };
    const server = makeServer({}, runtime);
    const { port } = await server.start();

    const poll = await fetch(
      `${baseUrl(port)}/events/poll?cursor=abc&limit=10`,
    );
    expect(poll.status).toBe(200);
    expect(await poll.json()).toEqual(result);
    expect(listEvents).toHaveBeenCalledWith({ after: "abc", limit: 10 });

    const defaults = await fetch(`${baseUrl(port)}/events/poll`);
    expect(defaults.status).toBe(200);
    expect(listEvents).toHaveBeenLastCalledWith({ limit: 50 });

    for (const limit of ["0", "101", "abc"]) {
      const invalid = await fetch(
        `${baseUrl(port)}/events/poll?limit=${limit}`,
      );
      expect(invalid.status).toBe(400);
    }
  });

  it("returns 404 for runtime routes when no runtime is attached", async () => {
    const server = makeServer();
    const { port } = await server.start();

    for (const path of ["/runtime/status", "/events/poll"]) {
      const response = await fetch(`${baseUrl(port)}${path}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        status: "error",
        reason: "not_found",
      });
    }

    // 模型页的写入同样走运行时：没有运行时必须是 404，而不是静默成功。
    const setup = await fetch(`${baseUrl(port)}/setup/models`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: "https://api.example.com/v1",
        apiKey: "k",
      }),
    });
    expect(setup.status).toBe(404);
    expect(await setup.json()).toEqual({
      status: "error",
      reason: "not_found",
    });
  });

  it("delegates model listing and provider saves to the runtime", async () => {
    const probeProviderModels = vi.fn(async () => ({
      status: "ok",
      models: ["m1"],
    }));
    const saveProvider = vi.fn(async () => ({
      status: "ok",
      provider: "p",
      accountName: "a",
      model: "m1",
      policiesUpdated: 7,
    }));
    const runtime: LocalServerRuntime = {
      status: stubRuntimeStatus,
      listEvents: async () => ({
        events: [],
        nextCursor: null,
        hasMore: false,
      }),
      probeProviderModels,
      saveProvider,
    };
    const server = makeServer({}, runtime);
    const { port } = await server.start();
    const post = async (path: string, body: unknown) =>
      fetch(`${baseUrl(port)}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const listing = await post("/setup/models", {
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
    });
    expect(listing.status).toBe(200);
    expect(await listing.json()).toEqual({ status: "ok", models: ["m1"] });
    expect(probeProviderModels).toHaveBeenCalledWith({
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
    });

    const saved = await post("/setup/provider", {
      provider: "p",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-test",
      model: "m1",
    });
    expect(saved.status).toBe(200);
    expect(saveProvider).toHaveBeenCalledTimes(1);
  });

  /**
   * 回归防护：结果页的「撤回」按钮在单机模式下也请求 /repos/revoke，
   * 缺少该路由时服务端只能回 404 not_found，用户看到「撤回失败：not_found」。
   */
  it("routes POST /repos/revoke to the runtime and 404s without one", async () => {
    const revokeSubject = vi.fn(async () => ({
      status: "ok",
      revoked: { comments: 1, reviews: 0, labels: 0 },
    }));
    const server = makeServer(
      {},
      {
        status: stubRuntimeStatus,
        listEvents: async () => ({ events: [], nextCursor: null, hasMore: false }),
        revokeSubject,
      },
    );
    const { port } = await server.start();
    const body = { repositoryFullName: "octo/demo", number: 3, type: "issue" };
    const post = (target: number) =>
      fetch(`${baseUrl(target)}/repos/revoke`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const response = await post(port);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      revoked: { comments: 1, reviews: 0, labels: 0 },
    });
    expect(revokeSubject).toHaveBeenCalledWith(body, "local");

    // 没有运行时（测试壳）时仍是 404，而不是静默成功。
    const bare = makeServer();
    const { port: barePort } = await bare.start();
    const missing = await post(barePort);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ status: "error", reason: "not_found" });
  });

  it("delegates label rules to the runtime and 404s without one", async () => {
    const listLabelRules = vi.fn(async () => ({ items: [], prefixes: ["category"] }));
    const saveLabelRule = vi.fn(async () => ({ status: "ok" }));
    const deleteLabelRule = vi.fn(async () => ({ status: "ok" }));
    const runtime: LocalServerRuntime = {
      status: stubRuntimeStatus,
      listEvents: async () => ({ events: [], nextCursor: null, hasMore: false }),
      listLabelRules,
      saveLabelRule,
      deleteLabelRule,
    };
    const server = makeServer({}, runtime);
    const { port } = await server.start();
    const url = `${baseUrl(port)}/label-rules`;

    expect(await (await fetch(url)).json()).toEqual({ items: [], prefixes: ["category"] });
    const put = await fetch(url, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "category:bug", label: "bug" }),
    });
    expect(put.status).toBe(200);
    expect(saveLabelRule).toHaveBeenCalledWith({ key: "category:bug", label: "bug" }, expect.anything());
    const del = await fetch(`${url}/${encodeURIComponent("category:bug")}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(deleteLabelRule).toHaveBeenCalledWith("category:bug", expect.anything());

    const bare = makeServer();
    const { port: barePort } = await bare.start();
    expect((await fetch(`${baseUrl(barePort)}/label-rules`)).status).toBe(404);
  });
});
