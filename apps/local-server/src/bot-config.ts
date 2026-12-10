/**
 * 本地单机模式的机器人配置：落库到 SQLite system_settings（键前缀
 * `qq_bot.`），凭据（accessToken / AppSecret）使用与 GitHub PAT 相同的
 * AES-GCM 加密，任何读取视图都不返回明文或密文。
 *
 * 协议支持范围与网页版 qq-bot 对齐：OneBot 11、QQ 官方 api-v2、Satori、
 * Milky。本地实现对每种协议都有真实的连接客户端（见 bot-protocol.ts）；
 * 只有无法识别的协议值才标记为 unsupported。
 */
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { createCredentialCipher } from "../../../packages/config/src/credentials.js";
import { LocalApiError } from "./api-error.js";
import {
  listSettingValues,
  removeSetting,
  setSetting,
} from "./local-store.js";

/** 本地支持的协议，与 qq-bot 的 channel-adapters 保持一致。 */
export const BOT_PROTOCOLS = [
  "onebot11",
  "officialqq",
  "satori",
  "milky",
] as const;
export type LocalBotProtocol = (typeof BOT_PROTOCOLS)[number];

/** 配置键：所有机器人设置共用 `qq_bot.` 前缀，便于整体清理。 */
export const BOT_SETTING_KEYS = {
  protocol: "qq_bot.protocol",
  enabled: "qq_bot.enabled",
  gatewayUrl: "qq_bot.gateway_url",
  baseUrl: "qq_bot.base_url",
  accessToken: "qq_bot.access_token",
  selfId: "qq_bot.self_id",
  allowedRepositories: "qq_bot.allowed_repositories",
  officialAppId: "qq_bot.official_app_id",
  officialAppSecret: "qq_bot.official_app_secret",
  officialIntents: "qq_bot.official_intents",
} as const;

const SETTING_KEYS = Object.values(BOT_SETTING_KEYS);

/** QQ 官方默认订阅：群 @ 与 C2C 私聊（1 << 25）。 */
export const DEFAULT_OFFICIAL_INTENTS = 1 << 25;

/** QQ 官方默认 WebSocket 网关。 */
export const DEFAULT_OFFICIAL_GATEWAY = "wss://api.sgroup.qq.com/websocket";

/** 各类凭据与字段上限，防止异常输入写入数据库。 */
const MAX_TOKEN_LENGTH = 1024;
const MAX_APP_SECRET_LENGTH = 256;
const MAX_APP_ID_LENGTH = 128;
const MAX_REPOSITORY_FULL_NAME = 202;
const MAX_REPOSITORIES = 50;

const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** 内部配置：包含解密后的凭据，只在运行期使用，不直接返回给 HTTP。 */
export type LocalBotConfig = {
  protocol: LocalBotProtocol;
  enabled: boolean;
  gatewayUrl: string;
  baseUrl: string;
  accessToken: string;
  selfId: string;
  allowedRepositories: string[];
  officialAppId: string;
  officialAppSecret: string;
  officialIntents: number;
};

/** HTTP 视图：凭据只给出「是否已配置」，不回显任何形式的值。 */
export type LocalBotConfigView = {
  protocol: string;
  protocolSupported: boolean;
  unsupportedReason: string | null;
  supportedProtocols: readonly LocalBotProtocol[];
  enabled: boolean;
  gatewayUrl: string;
  baseUrl: string;
  selfId: string;
  allowedRepositories: string[];
  officialAppId: string;
  officialIntents: number;
  accessTokenConfigured: boolean;
  officialAppSecretConfigured: boolean;
};

export type ProtocolSupport = {
  supported: boolean;
  reason: string | null;
};

/** 只把已知协议视为可连接；其他值明确标记 unsupported 而不是假装可用。 */
export function protocolSupport(protocol: string): ProtocolSupport {
  if ((BOT_PROTOCOLS as readonly string[]).includes(protocol)) {
    return { supported: true, reason: null };
  }
  return {
    supported: false,
    reason: `本地模式不支持协议「${protocol}」，可选：${BOT_PROTOCOLS.join(", ")}`,
  };
}

function trimmed(value: string | undefined): string {
  return value === undefined ? "" : value.trim();
}

function isProtocol(value: string): value is LocalBotProtocol {
  return (BOT_PROTOCOLS as readonly string[]).includes(value);
}

/** 解密失败（主密钥缺失/不匹配）时按空值处理，避免阻塞启动。 */
function openSecret(
  sealed: string | undefined,
  env: NodeJS.ProcessEnv,
): string {
  const value = trimmed(sealed);
  if (value.length === 0) return "";
  const masterKey = trimmed(env.CREDENTIAL_MASTER_KEY);
  if (masterKey.length === 0) return "";
  try {
    return createCredentialCipher(masterKey).open(value);
  } catch {
    return "";
  }
}

function sealSecret(secret: string, env: NodeJS.ProcessEnv): string {
  const masterKey = trimmed(env.CREDENTIAL_MASTER_KEY);
  if (masterKey.length === 0) {
    throw new LocalApiError(400, "master_key_missing");
  }
  return createCredentialCipher(masterKey).seal(secret);
}

function parseAllowedRepositories(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  } catch {
    return [];
  }
}

function parseIntent(raw: string | undefined): number {
  const value = trimmed(raw);
  if (!/^\d+$/.test(value)) return DEFAULT_OFFICIAL_INTENTS;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_OFFICIAL_INTENTS;
}

/** 读取生效配置（含解密后的凭据）。仅供本地运行期与保存逻辑使用。 */
export async function readBotConfig(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalBotConfig> {
  const values = await listSettingValues(db, SETTING_KEYS);
  const rawProtocol = trimmed(values.get(BOT_SETTING_KEYS.protocol));
  const protocol = isProtocol(rawProtocol) ? rawProtocol : "onebot11";
  const rawGateway = trimmed(values.get(BOT_SETTING_KEYS.gatewayUrl));
  return {
    protocol,
    enabled: trimmed(values.get(BOT_SETTING_KEYS.enabled)) === "true",
    gatewayUrl:
      rawGateway.length > 0 || protocol !== "officialqq"
        ? rawGateway
        : DEFAULT_OFFICIAL_GATEWAY,
    baseUrl: trimmed(values.get(BOT_SETTING_KEYS.baseUrl)),
    accessToken: openSecret(values.get(BOT_SETTING_KEYS.accessToken), env),
    selfId: trimmed(values.get(BOT_SETTING_KEYS.selfId)),
    allowedRepositories: parseAllowedRepositories(
      values.get(BOT_SETTING_KEYS.allowedRepositories),
    ),
    officialAppId: trimmed(values.get(BOT_SETTING_KEYS.officialAppId)),
    officialAppSecret: openSecret(
      values.get(BOT_SETTING_KEYS.officialAppSecret),
      env,
    ),
    officialIntents: parseIntent(
      values.get(BOT_SETTING_KEYS.officialIntents),
    ),
  };
}

/** 读取 HTTP 视图：协议支持状态 + 凭据「是否已配置」，不回显任何密钥。 */
export async function readBotConfigView(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalBotConfigView> {
  const values = await listSettingValues(db, SETTING_KEYS);
  const config = await readBotConfig(db, env);
  const support = protocolSupport(
    trimmed(values.get(BOT_SETTING_KEYS.protocol)) || config.protocol,
  );
  return {
    protocol: trimmed(values.get(BOT_SETTING_KEYS.protocol)) || config.protocol,
    protocolSupported: support.supported,
    unsupportedReason: support.reason,
    supportedProtocols: BOT_PROTOCOLS,
    enabled: config.enabled,
    gatewayUrl: config.gatewayUrl,
    baseUrl: config.baseUrl,
    selfId: config.selfId,
    allowedRepositories: config.allowedRepositories,
    officialAppId: config.officialAppId,
    officialIntents: config.officialIntents,
    accessTokenConfigured:
      trimmed(values.get(BOT_SETTING_KEYS.accessToken)).length > 0,
    officialAppSecretConfigured:
      trimmed(values.get(BOT_SETTING_KEYS.officialAppSecret)).length > 0,
  };
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new LocalApiError(400, "invalid_field", `${field} must be a string`);
  }
  return value.trim();
}

function validateWebSocketUrl(value: string): string {
  if (!/^wss?:\/\//i.test(value)) {
    throw new LocalApiError(400, "invalid_gateway_url");
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      throw new Error("bad scheme");
    }
    return value;
  } catch {
    throw new LocalApiError(400, "invalid_gateway_url");
  }
}

function validateHttpUrl(value: string): string {
  if (!/^https?:\/\//i.test(value)) {
    throw new LocalApiError(400, "invalid_base_url");
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("bad scheme");
    }
    return value.replace(/\/+$/, "");
  } catch {
    throw new LocalApiError(400, "invalid_base_url");
  }
}

function parseRepositories(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new LocalApiError(400, "invalid_repositories");
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      throw new LocalApiError(400, "invalid_repositories");
    }
    const fullName = item.trim();
    if (fullName.length === 0) continue;
    if (
      fullName.length > MAX_REPOSITORY_FULL_NAME ||
      !REPOSITORY_PATTERN.test(fullName)
    ) {
      throw new LocalApiError(400, "invalid_repositories", fullName);
    }
    result.push(fullName);
  }
  if (result.length > MAX_REPOSITORIES) {
    throw new LocalApiError(400, "too_many_repositories");
  }
  return [...new Set(result)];
}

function parseSelfId(value: unknown): string {
  const selfId = requireString(value, "selfId");
  if (selfId.length === 0) return "";
  if (!/^\d{3,20}$/.test(selfId)) {
    throw new LocalApiError(400, "invalid_self_id");
  }
  return selfId;
}

function parseAppId(value: unknown): string {
  const appId = requireString(value, "officialAppId");
  if (appId.length > MAX_APP_ID_LENGTH) {
    throw new LocalApiError(400, "invalid_official_app_id");
  }
  return appId;
}

function parseIntentValue(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0
  ) {
    throw new LocalApiError(400, "invalid_official_intents");
  }
  return value;
}

/**
 * 保存配置（局部更新）。凭据语义：
 * - 字段缺省或空字符串：保留已保存的旧值；
 * - 字段为 `null`：清除该凭据；
 * - 非空字符串：校验长度后加密写入。
 */
export async function saveBotConfig(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv,
  body: Record<string, unknown>,
): Promise<LocalBotConfigView> {
  const existing = await readBotConfig(db, env);
  const stored = await listSettingValues(db, SETTING_KEYS);

  let protocol = existing.protocol;
  if (body.protocol !== undefined) {
    if (typeof body.protocol !== "string" || !isProtocol(body.protocol)) {
      throw new LocalApiError(
        400,
        "unsupported_protocol",
        `本地模式支持：${BOT_PROTOCOLS.join(", ")}`,
      );
    }
    protocol = body.protocol;
  }

  let enabled = existing.enabled;
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== "boolean") {
      throw new LocalApiError(400, "invalid_enabled");
    }
    enabled = body.enabled;
  }

  let gatewayUrl = existing.gatewayUrl;
  if (body.gatewayUrl !== undefined) {
    gatewayUrl =
      requireString(body.gatewayUrl, "gatewayUrl").length === 0
        ? ""
        : validateWebSocketUrl(requireString(body.gatewayUrl, "gatewayUrl"));
  }

  let baseUrl = existing.baseUrl;
  if (body.baseUrl !== undefined) {
    baseUrl =
      requireString(body.baseUrl, "baseUrl").length === 0
        ? ""
        : validateHttpUrl(requireString(body.baseUrl, "baseUrl"));
  }

  let selfId = existing.selfId;
  if (body.selfId !== undefined) selfId = parseSelfId(body.selfId);

  let allowedRepositories = existing.allowedRepositories;
  if (body.allowedRepositories !== undefined) {
    allowedRepositories = parseRepositories(body.allowedRepositories);
  }

  let officialAppId = existing.officialAppId;
  if (body.officialAppId !== undefined) {
    officialAppId = parseAppId(body.officialAppId);
  }

  let officialIntents = existing.officialIntents;
  if (body.officialIntents !== undefined) {
    officialIntents = parseIntentValue(body.officialIntents);
  }

  // 官方协议未显式填写网关时使用官方默认地址。
  if (protocol === "officialqq" && gatewayUrl.length === 0) {
    gatewayUrl = DEFAULT_OFFICIAL_GATEWAY;
  }

  // 凭据：只有显式给出非空值/`null` 才改动存储。
  if (body.accessToken !== undefined) {
    if (body.accessToken === null) {
      await removeSetting(db, BOT_SETTING_KEYS.accessToken);
    } else if (typeof body.accessToken !== "string") {
      throw new LocalApiError(400, "invalid_access_token");
    } else if (body.accessToken.trim().length > 0) {
      const token = body.accessToken.trim();
      if (token.length > MAX_TOKEN_LENGTH) {
        throw new LocalApiError(400, "access_token_too_long");
      }
      await setSetting(
        db,
        BOT_SETTING_KEYS.accessToken,
        sealSecret(token, env),
      );
    }
  }

  if (body.officialAppSecret !== undefined) {
    if (body.officialAppSecret === null) {
      await removeSetting(db, BOT_SETTING_KEYS.officialAppSecret);
    } else if (typeof body.officialAppSecret !== "string") {
      throw new LocalApiError(400, "invalid_official_app_secret");
    } else if (body.officialAppSecret.trim().length > 0) {
      const secret = body.officialAppSecret.trim();
      if (secret.length > MAX_APP_SECRET_LENGTH) {
        throw new LocalApiError(400, "official_app_secret_too_long");
      }
      await setSetting(
        db,
        BOT_SETTING_KEYS.officialAppSecret,
        sealSecret(secret, env),
      );
    }
  }

  // 启用前必须满足该协议的最小可用条件，避免「假装已连接」。
  if (enabled) {
    if (gatewayUrl.length === 0) {
      throw new LocalApiError(400, "gateway_required");
    }
    if ((protocol === "satori" || protocol === "milky") && baseUrl.length === 0) {
      throw new LocalApiError(400, "base_url_required");
    }
    if (protocol === "officialqq") {
      if (officialAppId.length === 0) {
        throw new LocalApiError(400, "official_app_id_required");
      }
      const incomingSecret =
        typeof body.officialAppSecret === "string" &&
        body.officialAppSecret.trim().length > 0;
      const hasSecret =
        body.officialAppSecret === null
          ? false
          : incomingSecret ||
            trimmed(stored.get(BOT_SETTING_KEYS.officialAppSecret)).length > 0;
      if (!hasSecret) {
        throw new LocalApiError(400, "official_app_secret_required");
      }
    }
  }

  await setSetting(db, BOT_SETTING_KEYS.protocol, protocol);
  await setSetting(db, BOT_SETTING_KEYS.enabled, enabled ? "true" : "false");
  await setSetting(db, BOT_SETTING_KEYS.gatewayUrl, gatewayUrl);
  await setSetting(db, BOT_SETTING_KEYS.baseUrl, baseUrl);
  await setSetting(db, BOT_SETTING_KEYS.selfId, selfId);
  await setSetting(
    db,
    BOT_SETTING_KEYS.allowedRepositories,
    JSON.stringify(allowedRepositories),
  );
  await setSetting(db, BOT_SETTING_KEYS.officialAppId, officialAppId);
  await setSetting(
    db,
    BOT_SETTING_KEYS.officialIntents,
    String(officialIntents),
  );

  return readBotConfigView(db, env);
}
