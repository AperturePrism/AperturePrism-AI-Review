/**
 * 本地机器人运行时：OneBot 11 / QQ 官方 api-v2 / Satori / Milky 的
 * 连接、指令入队、回执、重连与 unsupported 状态。所有网络均用 stub。
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSqliteDatabase,
  type SqliteClient,
} from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import { sqliteMigrations } from "./migrations.generated.js";
import {
  BOT_SETTING_KEYS,
  saveBotConfig,
} from "./bot-config.js";
import {
  createLocalBotRuntime,
  type LocalBotRuntime,
} from "./bot-runtime.js";
import {
  OFFICIAL_API_BASE,
  OFFICIAL_TOKEN_URL,
  type BotSocket,
  type BotSocketFactory,
} from "./bot-protocol.js";
import type { ManualTaskInput, ManualTaskResult } from "./tasks-api.js";
import { setSetting } from "./local-store.js";

const env: NodeJS.ProcessEnv = {
  CREDENTIAL_MASTER_KEY: randomBytes(32).toString("base64"),
};

const clients: SqliteClient[] = [];
const runtimes: LocalBotRuntime[] = [];

function createDb(): SqliteClient {
  const client = createSqliteDatabase(":memory:");
  applySqliteMigrations(client.raw, sqliteMigrations);
  clients.push(client);
  return client;
}

function createRuntime(
  client: SqliteClient,
  socketFactory: BotSocketFactory,
  enqueue: (input: ManualTaskInput) => Promise<ManualTaskResult>,
  fetchImpl?: typeof fetch,
): LocalBotRuntime {
  const runtime = createLocalBotRuntime({
    db: client.db,
    env,
    socketFactory,
    reconnectBaseMs: 5,
    reconnectMaxMs: 10,
    enqueue,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  runtimes.push(runtime);
  return runtime;
}

type FakeSocket = {
  socket: BotSocket;
  sent: Record<string, unknown>[];
  emitOpen(): void;
  emitMessage(value: unknown): void;
  emitClose(): void;
};

function createFakeSocket(): FakeSocket {
  const sent: Record<string, unknown>[] = [];
  const socket: BotSocket = {
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string) {
      const parsed = JSON.parse(data) as Record<string, unknown>;
      sent.push(parsed);
      const echo = parsed.echo;
      if (typeof echo === "string") {
        queueMicrotask(() => {
          socket.onmessage?.({
            data: JSON.stringify({ status: "ok", retcode: 0, echo }),
          });
        });
      }
    },
    close() {
      // stop() 主动关闭时不触发重连；测试用 emitClose 模拟真实断线。
    },
  };
  return {
    socket,
    sent,
    emitOpen() {
      socket.onopen?.();
    },
    emitMessage(value) {
      socket.onmessage?.({ data: JSON.stringify(value) });
    },
    emitClose() {
      socket.onclose?.();
    },
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const createdTask = (taskType: "issue_analysis" | "pr_review") => ({
  outcome: "created" as const,
  id: "task-42",
  taskType,
  repositoryId: "repo-1",
  repositoryFullName: "octo/demo",
  subjectNumber: 3,
  subjectRevision: "rev-1",
  status: "queued",
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition was not met in time");
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()?.close();
  }
  while (clients.length > 0) clients.pop()?.close();
  vi.restoreAllMocks();
});

describe("onebot11 local bot", () => {
  it("connects with access_token, enqueues a command and replies with the task id", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "onebot11",
      gatewayUrl: "ws://127.0.0.1:3001",
      accessToken: "gateway-secret",
      selfId: "10001",
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });

    const sockets: FakeSocket[] = [];
    const factory = vi.fn<BotSocketFactory>(() => {
      const fake = createFakeSocket();
      sockets.push(fake);
      return fake.socket;
    });
    const enqueue = vi.fn(async () => createdTask("issue_analysis"));
    const runtime = createRuntime(client, factory, enqueue);

    await runtime.start();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]?.[0]).toContain("access_token=gateway-secret");
    expect((await runtime.status()).state).toBe("connecting");

    const fake = sockets[0]!;
    fake.emitOpen();
    expect((await runtime.status()).connected).toBe(true);

    fake.emitMessage({
      post_type: "message",
      message_type: "group",
      message_id: 9001,
      self_id: 10001,
      user_id: 20002,
      group_id: 30003,
      time: 1,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " /analyze octo/demo#3" } },
      ],
    });

    await waitFor(() => fake.sent.length > 0);
    expect(enqueue).toHaveBeenCalledWith({
      taskType: "issue_analysis",
      repositoryFullName: "octo/demo",
      number: 3,
    });
    const action = fake.sent[0]!;
    expect(action.action).toBe("send_group_msg");
    expect(JSON.stringify(action.params)).toContain("task-42");
    const status = await runtime.status();
    expect(status.lastEventAt).not.toBeNull();
    expect(status.lastError).toBeNull();
  });

  it("ignores group messages that do not mention the bot", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "onebot11",
      gatewayUrl: "ws://127.0.0.1:3001",
      selfId: "10001",
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });
    const sockets: FakeSocket[] = [];
    const factory = vi.fn<BotSocketFactory>(() => {
      const fake = createFakeSocket();
      sockets.push(fake);
      return fake.socket;
    });
    const enqueue = vi.fn(async () => createdTask("issue_analysis"));
    const runtime = createRuntime(client, factory, enqueue);
    await runtime.start();
    sockets[0]!.emitOpen();
    sockets[0]!.emitMessage({
      post_type: "message",
      message_type: "group",
      message_id: 9002,
      self_id: 10001,
      user_id: 20002,
      group_id: 30003,
      time: 1,
      message: [{ type: "text", data: { text: "/analyze octo/demo#3" } }],
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(enqueue).not.toHaveBeenCalled();
    expect(sockets[0]!.sent).toHaveLength(0);
  });

  it("rejects repositories outside the allow list with a reply", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "onebot11",
      gatewayUrl: "ws://127.0.0.1:3001",
      selfId: "10001",
      allowedRepositories: ["other/repo"],
      enabled: true,
    });
    const sockets: FakeSocket[] = [];
    const factory = vi.fn<BotSocketFactory>(() => {
      const fake = createFakeSocket();
      sockets.push(fake);
      return fake.socket;
    });
    const enqueue = vi.fn(async () => createdTask("issue_analysis"));
    const runtime = createRuntime(client, factory, enqueue);
    await runtime.start();
    const fake = sockets[0]!;
    fake.emitOpen();
    fake.emitMessage({
      post_type: "message",
      message_type: "private",
      message_id: 9003,
      self_id: 10001,
      user_id: 20002,
      time: 1,
      message: [{ type: "text", data: { text: "/analyze octo/demo#3" } }],
    });
    await waitFor(() => fake.sent.length > 0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(JSON.stringify(fake.sent[0])).toContain("不在允许列表");
  });
});

describe("local bot lifecycle", () => {
  it("stays disabled without creating a connection when not enabled", async () => {
    const client = createDb();
    const factory = vi.fn<BotSocketFactory>(() => createFakeSocket().socket);
    const runtime = createRuntime(
      client,
      factory,
      vi.fn(async () => createdTask("issue_analysis")),
    );
    await runtime.start();
    const status = await runtime.status();
    expect(status.state).toBe("disabled");
    expect(status.enabled).toBe(false);
    expect(factory).not.toHaveBeenCalled();
  });

  it("enters reconnecting with a reconnect counter after a drop", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "onebot11",
      gatewayUrl: "ws://127.0.0.1:3001",
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });
    const sockets: FakeSocket[] = [];
    const factory = vi.fn<BotSocketFactory>(() => {
      const fake = createFakeSocket();
      sockets.push(fake);
      return fake.socket;
    });
    const runtime = createRuntime(
      client,
      factory,
      vi.fn(async () => createdTask("issue_analysis")),
    );
    await runtime.start();
    sockets[0]!.emitOpen();
    sockets[0]!.emitClose();
    const dropped = await runtime.status();
    expect(dropped.state).toBe("reconnecting");
    expect(dropped.connected).toBe(false);
    expect(dropped.reconnects).toBe(1);

    await waitFor(() => factory.mock.calls.length === 2);
    expect((await runtime.status()).state).toBe("reconnecting");
  });

  it("marks an unknown stored protocol as unsupported", async () => {
    const client = createDb();
    await setSetting(client.db, BOT_SETTING_KEYS.protocol, "matrix");
    const factory = vi.fn<BotSocketFactory>(() => createFakeSocket().socket);
    const runtime = createRuntime(
      client,
      factory,
      vi.fn(async () => createdTask("issue_analysis")),
    );
    await runtime.start();
    const status = await runtime.status();
    expect(status.state).toBe("unsupported");
    expect(status.protocolSupported).toBe(false);
    expect(status.unsupportedReason).toContain("matrix");
    expect(factory).not.toHaveBeenCalled();
  });
});

describe("official QQ api-v2 local bot", () => {
  function officialConfig(client: SqliteClient): Promise<unknown> {
    return saveBotConfig(client.db, env, {
      protocol: "officialqq",
      gatewayUrl: "wss://api.sgroup.qq.com/websocket",
      officialAppId: "app-123",
      officialAppSecret: "secret-123",
      officialIntents: 33554432,
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });
  }

  it("exchanges a token, handles GROUP_AT_MESSAGE_CREATE and replies via /v2/groups", async () => {
    const client = createDb();
    await officialConfig(client);
    const sockets: FakeSocket[] = [];
    const factory = vi.fn<BotSocketFactory>(() => {
      const fake = createFakeSocket();
      sockets.push(fake);
      return fake.socket;
    });
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url === OFFICIAL_TOKEN_URL) {
        return jsonResponse({ access_token: "access-1", expires_in: 7200 });
      }
      if (url === `${OFFICIAL_API_BASE}/v2/groups/g1/messages`) {
        return jsonResponse({ id: "sent-1" });
      }
      throw new Error(`unexpected url: ${url}`);
    });
    const enqueue = vi.fn(async () => createdTask("pr_review"));
    const runtime = createRuntime(client, factory, enqueue, fetchMock);

    await runtime.start();
    await waitFor(() => sockets.length === 1);
    const fake = sockets[0]!;
    fake.emitOpen();
    const identify = fake.sent[0]!;
    expect(identify.op).toBe(2);
    expect(JSON.stringify(identify.d)).toContain("QQBot access-1");

    fake.emitMessage({
      op: 0,
      s: 1,
      t: "GROUP_AT_MESSAGE_CREATE",
      d: {
        id: "msg-1",
        content: "<@!10001> /review octo/demo#3",
        group_openid: "g1",
        author: { member_openid: "u1" },
      },
    });

    await waitFor(() =>
      fetchMock.mock.calls.some(([input]) =>
        String(input).endsWith("/v2/groups/g1/messages"),
      ),
    );
    expect(enqueue).toHaveBeenCalledWith({
      taskType: "pr_review",
      repositoryFullName: "octo/demo",
      number: 3,
    });
    const sendCall = fetchMock.mock.calls.find(([input]) =>
      String(input).endsWith("/v2/groups/g1/messages"),
    );
    expect(JSON.stringify(sendCall?.[1]?.body)).toContain("task-42");
  });

  it("reports token failures and schedules a reconnect", async () => {
    const client = createDb();
    await officialConfig(client);
    const factory = vi.fn<BotSocketFactory>(() => createFakeSocket().socket);
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ error: "invalid app" }, 500),
    );
    const runtime = createRuntime(
      client,
      factory,
      vi.fn(async () => createdTask("issue_analysis")),
      fetchMock,
    );
    await runtime.start();
    await waitFor(() => fetchMock.mock.calls.length >= 1);
    const status = await runtime.status();
    expect(status.lastError).toBe("official_token_failed");
    expect(["reconnecting", "connecting"]).toContain(status.state);
    expect(status.reconnecting).toBe(true);
    expect(status.reconnects).toBeGreaterThanOrEqual(1);
  });
});

describe("satori and milky local bots", () => {
  it("handles a satori message-created event and posts message.create", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "satori",
      gatewayUrl: "ws://127.0.0.1:5140/v1/events",
      baseUrl: "http://127.0.0.1:5140",
      selfId: "10001",
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });
    const sockets: FakeSocket[] = [];
    const factory = vi.fn<BotSocketFactory>(() => {
      const fake = createFakeSocket();
      sockets.push(fake);
      return fake.socket;
    });
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toBe("http://127.0.0.1:5140/v1/message.create");
      return jsonResponse({ id: "s1" });
    });
    const enqueue = vi.fn(async () => createdTask("issue_analysis"));
    const runtime = createRuntime(client, factory, enqueue, fetchMock);
    await runtime.start();
    const fake = sockets[0]!;
    fake.emitOpen();
    fake.emitMessage({
      type: "message-created",
      self_id: "10001",
      channel: { id: "c1", type: "GROUP" },
      user: { id: "u1" },
      message: {
        id: "m1",
        user_id: "u1",
        content: [
          { type: "at", attrs: { id: "10001" } },
          { type: "text", children: [" /analyze octo/demo#3"] },
        ],
      },
      timestamp: Date.now(),
    });
    await waitFor(() => fetchMock.mock.calls.length > 0);
    expect(enqueue).toHaveBeenCalledWith({
      taskType: "issue_analysis",
      repositoryFullName: "octo/demo",
      number: 3,
    });
    expect(JSON.stringify(fetchMock.mock.calls[0]?.[1]?.body)).toContain(
      "task-42",
    );
  });

  it("handles a milky message_receive event and posts send_group_msg", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "milky",
      gatewayUrl: "ws://127.0.0.1:5140/event",
      baseUrl: "http://127.0.0.1:5140",
      selfId: "10001",
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });
    const sockets: FakeSocket[] = [];
    const factory = vi.fn<BotSocketFactory>(() => {
      const fake = createFakeSocket();
      sockets.push(fake);
      return fake.socket;
    });
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toBe("http://127.0.0.1:5140/send_group_msg");
      return jsonResponse({ status: "ok" });
    });
    const enqueue = vi.fn(async () => createdTask("pr_review"));
    const runtime = createRuntime(client, factory, enqueue, fetchMock);
    await runtime.start();
    const fake = sockets[0]!;
    fake.emitOpen();
    fake.emitMessage({
      event_type: "message_receive",
      self_id: 10001,
      time: 1,
      data: {
        message_scene: "group",
        peer_id: 30003,
        sender_id: 20002,
        message_seq: 9,
        message: [
          { type: "mention", data: { user_id: 10001 } },
          { type: "text", data: { text: " /review octo/demo#3" } },
        ],
      },
    });
    await waitFor(() => fetchMock.mock.calls.length > 0);
    expect(enqueue).toHaveBeenCalledWith({
      taskType: "pr_review",
      repositoryFullName: "octo/demo",
      number: 3,
    });
    expect(JSON.stringify(fetchMock.mock.calls[0]?.[1]?.body)).toContain(
      "task-42",
    );
  });
});

describe("local bot authorization and rate limiting", () => {
  function oneBotMessage(text: string) {
    return {
      post_type: "message",
      message_type: "group",
      message_id: 9005,
      self_id: 10001,
      user_id: 20002,
      group_id: 30003,
      time: 1,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text } },
      ],
    };
  }

  function setup() {
    const sockets: FakeSocket[] = [];
    const factory = vi.fn<BotSocketFactory>(() => {
      const fake = createFakeSocket();
      sockets.push(fake);
      return fake.socket;
    });
    const enqueue = vi.fn(async () => createdTask("issue_analysis"));
    return { sockets, factory, enqueue };
  }

  it("rejects a sender outside allowedUsers", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "onebot11",
      gatewayUrl: "ws://127.0.0.1:3001",
      selfId: "10001",
      allowedRepositories: ["octo/demo"],
      allowedUsers: ["30003"],
      enabled: true,
    });
    const { sockets, factory, enqueue } = setup();
    const runtime = createRuntime(client, factory, enqueue);
    await runtime.start();
    const fake = sockets[0]!;
    fake.emitOpen();
    fake.emitMessage(oneBotMessage("/analyze octo/demo#3"));
    await waitFor(() => fake.sent.length > 0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(JSON.stringify(fake.sent[0])).toContain("不在允许列表");
  });

  it("rejects every command when no allowed repository is configured", async () => {
    const client = createDb();
    // 模拟历史配置：已启用但没有允许仓库，运行期必须默认拒绝。
    await setSetting(client.db, BOT_SETTING_KEYS.protocol, "onebot11");
    await setSetting(
      client.db,
      BOT_SETTING_KEYS.gatewayUrl,
      "ws://127.0.0.1:3001",
    );
    await setSetting(client.db, BOT_SETTING_KEYS.selfId, "10001");
    await setSetting(client.db, BOT_SETTING_KEYS.enabled, "true");
    const { sockets, factory, enqueue } = setup();
    const runtime = createRuntime(client, factory, enqueue);
    await runtime.start();
    const fake = sockets[0]!;
    fake.emitOpen();
    fake.emitMessage(oneBotMessage("/analyze octo/demo#3"));
    await waitFor(() => fake.sent.length > 0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(JSON.stringify(fake.sent[0])).toContain("未配置允许仓库");
  });

  it("rate-limits the same sender, repository and command for 10 seconds", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "onebot11",
      gatewayUrl: "ws://127.0.0.1:3001",
      selfId: "10001",
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });
    const { sockets, factory, enqueue } = setup();
    const runtime = createRuntime(client, factory, enqueue);
    await runtime.start();
    const fake = sockets[0]!;
    fake.emitOpen();
    fake.emitMessage(oneBotMessage("/analyze octo/demo#3"));
    fake.emitMessage(oneBotMessage("/analyze octo/demo#3"));
    await waitFor(
      () =>
        fake.sent.some((entry) =>
          JSON.stringify(entry).includes("操作过于频繁"),
        ),
    );
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("local bot HTTP timeouts", () => {
  it("sends every HTTP request with an AbortSignal timeout", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "satori",
      gatewayUrl: "ws://127.0.0.1:5140/v1/events",
      baseUrl: "http://127.0.0.1:5140",
      selfId: "10001",
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });
    const sockets: FakeSocket[] = [];
    const factory = vi.fn<BotSocketFactory>(() => {
      const fake = createFakeSocket();
      sockets.push(fake);
      return fake.socket;
    });
    const fetchMock = vi.fn<typeof fetch>(async () =>
      jsonResponse({ id: "s1" }),
    );
    const runtime = createRuntime(
      client,
      factory,
      vi.fn(async () => createdTask("issue_analysis")),
      fetchMock,
    );
    await runtime.start();
    sockets[0]!.emitOpen();
    sockets[0]!.emitMessage({
      type: "message-created",
      self_id: "10001",
      channel: { id: "c1", type: "GROUP" },
      user: { id: "u1" },
      message: {
        id: "m1",
        user_id: "u1",
        content: [
          { type: "at", attrs: { id: "10001" } },
          { type: "text", children: [" /analyze octo/demo#3"] },
        ],
      },
      timestamp: Date.now(),
    });
    await waitFor(() => fetchMock.mock.calls.length > 0);
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("enters the reconnecting flow when the token request times out", async () => {
    const client = createDb();
    await saveBotConfig(client.db, env, {
      protocol: "officialqq",
      gatewayUrl: "wss://api.sgroup.qq.com/websocket",
      officialAppId: "app-123",
      officialAppSecret: "secret-123",
      officialIntents: 33554432,
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });
    const factory = vi.fn<BotSocketFactory>(() => createFakeSocket().socket);
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    });
    const runtime = createRuntime(
      client,
      factory,
      vi.fn(async () => createdTask("issue_analysis")),
      fetchMock,
    );
    await runtime.start();
    await waitFor(() => fetchMock.mock.calls.length > 0);
    const status = await runtime.status();
    expect(status.lastError).toBe("official_token_failed");
    expect(status.connected).toBe(false);
    expect(status.reconnecting || status.state === "connecting").toBe(true);
    expect(status.reconnects).toBeGreaterThanOrEqual(1);
  });
});
