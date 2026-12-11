/**
 * 本地机器人配置：默认值、凭据加密、视图不回显、协议/字段校验。
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSqliteDatabase,
  type SqliteClient,
} from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import { sqliteMigrations } from "./migrations.generated.js";
import {
  BOT_SETTING_KEYS,
  DEFAULT_OFFICIAL_INTENTS,
  protocolSupport,
  readBotConfig,
  readBotConfigView,
  saveBotConfig,
  type LocalBotConfigView,
} from "./bot-config.js";
import { getSetting } from "./local-store.js";

const env: NodeJS.ProcessEnv = {
  CREDENTIAL_MASTER_KEY: randomBytes(32).toString("base64"),
};

const clients: SqliteClient[] = [];

function createDb(): SqliteClient {
  const client = createSqliteDatabase(":memory:");
  applySqliteMigrations(client.raw, sqliteMigrations);
  clients.push(client);
  return client;
}

afterEach(() => {
  while (clients.length > 0) clients.pop()?.close();
});

async function save(
  db: SqliteClient,
  body: Record<string, unknown>,
): Promise<LocalBotConfigView> {
  return saveBotConfig(db.db, env, body);
}

describe("local bot config defaults", () => {
  it("returns onebot11 disabled with empty credentials", async () => {
    const client = createDb();
    const view = await readBotConfigView(client.db, env);
    expect(view.protocol).toBe("onebot11");
    expect(view.protocolSupported).toBe(true);
    expect(view.enabled).toBe(false);
    expect(view.gatewayUrl).toBe("");
    expect(view.selfId).toBe("");
    expect(view.allowedRepositories).toEqual([]);
    expect(view.allowedUsers).toEqual([]);
    expect(view.officialIntents).toBe(DEFAULT_OFFICIAL_INTENTS);
    expect(view.accessTokenConfigured).toBe(false);
    expect(view.officialAppSecretConfigured).toBe(false);
    expect(view.supportedProtocols).toEqual([
      "onebot11",
      "officialqq",
      "satori",
      "milky",
    ]);
  });
});

describe("local bot credential storage", () => {
  it("encrypts accessToken and never echoes it", async () => {
    const client = createDb();
    const token = "gateway-secret-token";
    const view = await save(client, {
      protocol: "onebot11",
      gatewayUrl: "ws://127.0.0.1:3001",
      accessToken: token,
      selfId: "10001",
    });
    expect(view.accessTokenConfigured).toBe(true);
    expect(JSON.stringify(view)).not.toContain(token);

    const sealed = await getSetting(client.db, BOT_SETTING_KEYS.accessToken);
    expect(sealed).toBeTruthy();
    expect(sealed).not.toBe(token);
    expect(sealed?.includes(token)).toBe(false);

    const effective = await readBotConfig(client.db, env);
    expect(effective.accessToken).toBe(token);
  });

  it("keeps the token when the field is empty and clears it on null", async () => {
    const client = createDb();
    await save(client, {
      gatewayUrl: "ws://127.0.0.1:3001",
      accessToken: "keep-me",
    });
    const kept = await save(client, { accessToken: "" });
    expect(kept.accessTokenConfigured).toBe(true);

    const cleared = await save(client, { accessToken: null });
    expect(cleared.accessTokenConfigured).toBe(false);
    expect(await getSetting(client.db, BOT_SETTING_KEYS.accessToken)).toBeNull();
  });

  it("rejects a credential when no master key is available", async () => {
    const client = createDb();
    await expect(
      saveBotConfig(client.db, {}, { accessToken: "token" }),
    ).rejects.toMatchObject({ status: 400, reason: "master_key_missing" });
  });
});

describe("local bot protocol validation", () => {
  it("accepts all four protocols with their required transports", async () => {
    const client = createDb();

    const satori = await save(client, {
      protocol: "satori",
      gatewayUrl: "ws://127.0.0.1:5140/v1/events",
      baseUrl: "http://127.0.0.1:5140",
    });
    expect(satori.protocol).toBe("satori");
    expect(satori.protocolSupported).toBe(true);

    const milky = await save(client, {
      protocol: "milky",
      gatewayUrl: "ws://127.0.0.1:5140/event",
      baseUrl: "http://127.0.0.1:5140",
    });
    expect(milky.protocol).toBe("milky");

    const official = await save(client, {
      protocol: "officialqq",
      gatewayUrl: "wss://api.sgroup.qq.com/websocket",
      officialAppId: "app-123",
      officialAppSecret: "secret-123",
      officialIntents: 33554432,
    });
    expect(official.officialAppId).toBe("app-123");
    expect(official.officialAppSecretConfigured).toBe(true);
    expect(JSON.stringify(official)).not.toContain("secret-123");

    const onebot = await save(client, {
      protocol: "onebot11",
      gatewayUrl: "ws://127.0.0.1:3001",
    });
    expect(onebot.protocol).toBe("onebot11");
  });

  it("rejects unknown protocols instead of pretending support", async () => {
    const client = createDb();
    await expect(save(client, { protocol: "matrix" })).rejects.toMatchObject({
      status: 400,
      reason: "unsupported_protocol",
    });
    expect(protocolSupport("matrix").supported).toBe(false);
    expect(protocolSupport("matrix").reason).toContain("不支持");
  });

  it("validates URLs, selfId, repositories and intents", async () => {
    const client = createDb();
    await expect(
      save(client, { gatewayUrl: "http://127.0.0.1:3001" }),
    ).rejects.toMatchObject({ reason: "invalid_gateway_url" });
    await expect(
      save(client, { gatewayUrl: "ws://127.0.0.1:3001", selfId: "abc" }),
    ).rejects.toMatchObject({ reason: "invalid_self_id" });
    await expect(
      save(client, {
        gatewayUrl: "ws://127.0.0.1:3001",
        allowedRepositories: ["not-a-repo"],
      }),
    ).rejects.toMatchObject({ reason: "invalid_repositories" });
    await expect(
      save(client, { gatewayUrl: "ws://127.0.0.1:3001", officialIntents: 0 }),
    ).rejects.toMatchObject({ reason: "invalid_official_intents" });
  });

  it("requires the transport fields before enabling", async () => {
    const client = createDb();
    await expect(
      save(client, { protocol: "onebot11", enabled: true }),
    ).rejects.toMatchObject({ reason: "gateway_required" });
    await expect(
      save(client, {
        protocol: "satori",
        enabled: true,
        gatewayUrl: "ws://127.0.0.1:5140/v1/events",
      }),
    ).rejects.toMatchObject({ reason: "base_url_required" });
    await expect(
      save(client, {
        protocol: "officialqq",
        enabled: true,
        gatewayUrl: "wss://api.sgroup.qq.com/websocket",
      }),
    ).rejects.toMatchObject({ reason: "official_app_id_required" });
  });

  it("marks a forged unsupported protocol value in the view", async () => {
    const client = createDb();
    const now = new Date();
    client.raw
      .prepare(
        "INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)",
      )
      .run(BOT_SETTING_KEYS.protocol, "matrix", now.getTime());
    const view = await readBotConfigView(client.db, env);
    expect(view.protocol).toBe("matrix");
    expect(view.protocolSupported).toBe(false);
    expect(view.unsupportedReason).toContain("matrix");
  });
});

describe("local bot authorization config", () => {
  it("requires at least one allowed repository before enabling", async () => {
    const client = createDb();
    await expect(
      save(client, {
        protocol: "onebot11",
        gatewayUrl: "ws://127.0.0.1:3001",
        enabled: true,
      }),
    ).rejects.toMatchObject({ status: 400, reason: "repositories_required" });

    const enabled = await save(client, {
      protocol: "onebot11",
      gatewayUrl: "ws://127.0.0.1:3001",
      allowedRepositories: ["octo/demo"],
      enabled: true,
    });
    expect(enabled.enabled).toBe(true);
    expect(enabled.allowedRepositories).toEqual(["octo/demo"]);
  });

  it("parses allowedUsers, trims blanks and deduplicates", async () => {
    const client = createDb();
    const view = await save(client, {
      gatewayUrl: "ws://127.0.0.1:3001",
      allowedUsers: ["10001", " 10001 ", "", "  ", "20002"],
    });
    expect(view.allowedUsers).toEqual(["10001", "20002"]);

    await expect(
      save(client, { allowedUsers: [10001] }),
    ).rejects.toMatchObject({ reason: "invalid_allowed_users" });
    await expect(
      save(client, {
        allowedUsers: Array.from({ length: 201 }, (_, index) => `u${index}`),
      }),
    ).rejects.toMatchObject({ reason: "too_many_allowed_users" });
  });

  it("rejects embedded credentials in URLs and redacts them in the view", async () => {
    const client = createDb();
    await expect(
      save(client, { gatewayUrl: "ws://user:pass@127.0.0.1:3001" }),
    ).rejects.toMatchObject({ status: 400, reason: "invalid_gateway_url" });
    await expect(
      save(client, {
        gatewayUrl: "ws://127.0.0.1:3001?access_token=secret",
      }),
    ).rejects.toMatchObject({ reason: "invalid_gateway_url" });
    await expect(
      save(client, {
        baseUrl: "http://127.0.0.1:5140?token=secret",
      }),
    ).rejects.toMatchObject({ reason: "invalid_base_url" });

    // 旧数据可能已带 token 查询参数：读取视图必须脱敏。
    const now = new Date();
    const insert = client.raw.prepare(
      "INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)",
    );
    insert.run(
      BOT_SETTING_KEYS.gatewayUrl,
      "ws://127.0.0.1:3001?access_token=secret",
      now.getTime(),
    );
    insert.run(
      BOT_SETTING_KEYS.baseUrl,
      "http://127.0.0.1:5140?password=pw&token=t",
      now.getTime(),
    );
    const view = await readBotConfigView(client.db, env);
    expect(view.gatewayUrl).toContain("access_token=***");
    expect(view.gatewayUrl).not.toContain("secret");
    expect(view.baseUrl).toContain("password=***");
    expect(view.baseUrl).toContain("token=***");
    expect(view.baseUrl).not.toContain("pw");
  });
});
