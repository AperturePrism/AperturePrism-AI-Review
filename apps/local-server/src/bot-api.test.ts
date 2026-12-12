/**
 * /bot/status、/bot/config、/bot/enable 的 HTTP 契约与鉴权。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";
import type { LocalServerRuntime } from "./server.js";
import type { ListEventsResult } from "@apertureprism/database/sqlite/task-store";
import type { RuntimeStatus, WorkerStatus } from "./runtime.js";

const TOKEN = "bot-api-token";

const headers = {
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
};

function worker(): WorkerStatus {
  return {
    enabled: false,
    intervalMs: 5000,
    running: false,
    runs: 0,
    lastStartedAt: null,
    lastFinishedAt: null,
    lastRunAt: null,
    lastError: null,
  };
}

const stubConfig = {
  protocol: "onebot11",
  protocolSupported: true,
  unsupportedReason: null,
  supportedProtocols: ["onebot11", "officialqq", "satori", "milky"],
  enabled: false,
  gatewayUrl: "",
  baseUrl: "",
  selfId: "",
  allowedRepositories: [],
  allowedUsers: [],
  officialAppId: "",
  officialIntents: 33554432,
  accessTokenConfigured: false,
  officialAppSecretConfigured: false,
};

function stubRuntime(
  saveBotConfig: (body: Record<string, unknown>) => Promise<unknown>,
  setBotEnabled: (body: Record<string, unknown>) => Promise<unknown>,
): LocalServerRuntime {
  return {
    status(): RuntimeStatus {
      return {
        startedAt: null,
        database: { file: "app.db", ready: true },
        workers: { analysis: worker(), scan: worker(), index: worker() },
      };
    },
    listEvents: async (): Promise<ListEventsResult> => ({
      events: [],
      nextCursor: null,
      hasMore: false,
    }),
    getBotStatus: async () => ({
      protocol: "onebot11",
      protocolSupported: true,
      unsupportedReason: null,
      enabled: false,
      state: "disabled",
      connected: false,
      reconnecting: false,
      lastError: null,
      lastEventAt: null,
      lastConnectedAt: null,
      reconnects: 0,
      selfId: null,
      gatewayUrl: null,
    }),
    getBotConfig: async () => stubConfig,
    saveBotConfig,
    setBotEnabled,
  };
}

describe("local bot HTTP routes", () => {
  const servers: LocalServer[] = [];

  async function start(runtime: LocalServerRuntime): Promise<string> {
    const server = createLocalServer(
      { host: "127.0.0.1", port: 0, dataDir: tmpdir(), token: TOKEN },
      runtime,
    );
    servers.push(server);
    const { port } = await server.start();
    return `http://127.0.0.1:${port}`;
  }

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it("requires auth and exposes config/status/enable through the runtime", async () => {
    const saveBotConfig = vi.fn(async (body: Record<string, unknown>) => ({
      ...stubConfig,
      ...body,
    }));
    const setBotEnabled = vi.fn(async () => ({
      ...stubConfig,
      state: "disabled",
    }));
    const base = await start(stubRuntime(saveBotConfig, setBotEnabled));

    expect((await fetch(`${base}/bot/status`)).status).toBe(401);

    const status = await fetch(`${base}/bot/status`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(status.status).toBe(200);
    expect((await status.json()) as { state: string }).toMatchObject({
      state: "disabled",
    });

    const config = await fetch(`${base}/bot/config`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(config.status).toBe(200);

    const saved = await fetch(`${base}/bot/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ protocol: "onebot11", enabled: false }),
    });
    expect(saved.status).toBe(200);
    expect(saveBotConfig).toHaveBeenCalledWith(
      {
        protocol: "onebot11",
        enabled: false,
      },
      "local",
    );

    const enabled = await fetch(`${base}/bot/enable`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    expect(enabled.status).toBe(200);
    expect(setBotEnabled).toHaveBeenCalledWith({ enabled: true }, "local");

    const wrongType = await fetch(`${base}/bot/config`, {
      method: "PUT",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);

    const invalidJson = await fetch(`${base}/bot/config`, {
      method: "PUT",
      headers,
      body: "{",
    });
    expect(invalidJson.status).toBe(400);
  });
});

describe("local bot end-to-end config", () => {
  let dir: string | null = null;
  let runtime: LocalRuntime | null = null;
  let server: LocalServer | null = null;

  afterEach(async () => {
    await server?.close();
    await runtime?.close();
    server = null;
    runtime = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it("stores the token encrypted, never returns it, and rejects unknown protocols", async () => {
    dir = mkdtempSync(join(tmpdir(), "aprism-bot-api-"));
    const env: NodeJS.ProcessEnv = {
      CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    runtime = createLocalRuntime({ dataDir: dir, env });
    server = createLocalServer(
      { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
      runtime,
    );
    const { port } = await server.start();
    const base = `http://127.0.0.1:${port}`;

    const saved = await fetch(`${base}/bot/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        protocol: "onebot11",
        gatewayUrl: "ws://127.0.0.1:3001",
        accessToken: "top-secret-token",
        selfId: "10001",
        enabled: false,
      }),
    });
    expect(saved.status).toBe(200);
    const savedText = await saved.text();
    expect(savedText).not.toContain("top-secret-token");

    const config = await fetch(`${base}/bot/config`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const configText = await config.text();
    const configBody = JSON.parse(configText) as {
      accessTokenConfigured: boolean;
      gatewayUrl: string;
    };
    expect(configBody.accessTokenConfigured).toBe(true);
    expect(configBody.gatewayUrl).toBe("ws://127.0.0.1:3001");
    expect(configText).not.toContain("top-secret-token");

    const status = await fetch(`${base}/bot/status`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    const statusBody = (await status.json()) as {
      state: string;
      connected: boolean;
    };
    expect(statusBody.state).toBe("disabled");
    expect(statusBody.connected).toBe(false);

    const stopped = await fetch(`${base}/bot/enable`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "stop" }),
    });
    expect(stopped.status).toBe(200);
    expect(((await stopped.json()) as { state: string }).state).toBe(
      "disabled",
    );

    const unsupported = await fetch(`${base}/bot/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ protocol: "matrix" }),
    });
    expect(unsupported.status).toBe(400);
    expect(((await unsupported.json()) as { reason: string }).reason).toBe(
      "unsupported_protocol",
    );
  });

  it("requires allowed repositories to enable and dedupes allowedUsers", async () => {
    dir = mkdtempSync(join(tmpdir(), "aprism-bot-api-"));
    const env: NodeJS.ProcessEnv = {
      CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    runtime = createLocalRuntime({ dataDir: dir, env });
    server = createLocalServer(
      { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
      runtime,
    );
    const { port } = await server.start();
    const base = `http://127.0.0.1:${port}`;

    await fetch(`${base}/bot/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ gatewayUrl: "ws://127.0.0.1:3001" }),
    });

    const enable = await fetch(`${base}/bot/enable`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "start" }),
    });
    expect(enable.status).toBe(400);
    expect(((await enable.json()) as { reason: string }).reason).toBe(
      "repositories_required",
    );

    const saved = await fetch(`${base}/bot/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        allowedUsers: ["10001", " 10001 ", "", "20002"],
      }),
    });
    expect(saved.status).toBe(200);
    expect(
      ((await saved.json()) as { allowedUsers: string[] }).allowedUsers,
    ).toEqual(["10001", "20002"]);

    const userinfo = await fetch(`${base}/bot/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ gatewayUrl: "ws://user:pass@127.0.0.1:3001" }),
    });
    expect(userinfo.status).toBe(400);
    expect(((await userinfo.json()) as { reason: string }).reason).toBe(
      "invalid_gateway_url",
    );

    const tokenParam = await fetch(`${base}/bot/config`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        gatewayUrl: "ws://127.0.0.1:3001?access_token=secret",
      }),
    });
    expect(tokenParam.status).toBe(400);
    expect(((await tokenParam.json()) as { reason: string }).reason).toBe(
      "invalid_gateway_url",
    );
  });
});
