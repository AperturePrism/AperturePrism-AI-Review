/**
 * 本地机器人运行时：读取 SQLite 配置、建立协议连接、自动重连，
 * 解析统一指令并通过本地任务存储入队，最后把任务 ID 回执给会话。
 *
 * 进程内单实例；APP 退出时 `close()` 会关闭 WebSocket 与重连定时器。
 */
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import {
  type LocalBotConfig,
  type LocalBotConfigView,
  type ProtocolSupport,
  readBotConfig,
  readBotConfigView,
  saveBotConfig,
} from "./bot-config.js";
import {
  botHelpText,
  botUsageText,
  parseLocalBotCommand,
} from "./bot-command.js";
import {
  type BotConnection,
  type BotIncomingMessage,
  type BotLogger,
  type BotSocketFactory,
  createBotConnection,
  defaultBotSocketFactory,
} from "./bot-protocol.js";
import type { ManualTaskInput, ManualTaskResult } from "./tasks-api.js";

export type LocalBotConnectionState =
  | "disabled"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error"
  | "unsupported";

export type LocalBotStatusView = {
  protocol: string;
  protocolSupported: boolean;
  unsupportedReason: string | null;
  enabled: boolean;
  state: LocalBotConnectionState;
  connected: boolean;
  reconnecting: boolean;
  lastError: string | null;
  lastEventAt: string | null;
  lastConnectedAt: string | null;
  reconnects: number;
  selfId: string | null;
  gatewayUrl: string | null;
};

export type LocalBotRuntimeOptions = {
  db: SqliteDatabase;
  env?: NodeJS.ProcessEnv;
  enqueue: (input: ManualTaskInput) => Promise<ManualTaskResult>;
  logger?: BotLogger;
  fetchImpl?: typeof fetch;
  socketFactory?: BotSocketFactory;
  /** 重连退避基数与上限（测试可调小）。 */
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** 同一发送者 + 仓库 + 指令的冷却时间（默认 10 秒）。 */
  cooldownMs?: number;
};

export interface LocalBotRuntime {
  start(): Promise<void>;
  close(): Promise<void>;
  status(): Promise<LocalBotStatusView>;
  configView(): Promise<LocalBotConfigView>;
  saveConfig(
    body: Record<string, unknown>,
    actor?: string,
  ): Promise<LocalBotConfigView>;
  setEnabled(
    body: Record<string, unknown>,
    actor?: string,
  ): Promise<LocalBotStatusView>;
}

const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_COOLDOWN_MS = 10_000;
const COOLDOWN_MAX_ENTRIES = 1_000;

const defaultLogger: BotLogger = {
  info(message, details) {
    if (details) console.log(message, details);
    else console.log(message);
  },
  error(message, details) {
    if (details) console.error(message, details);
    else console.error(message);
  },
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 解析启用请求：支持 `{enabled:boolean}` 或 `{action:"start"|"stop"}`。 */
function parseEnabled(body: Record<string, unknown>): boolean {
  if (typeof body.enabled === "boolean") return body.enabled;
  if (body.action === "start") return true;
  if (body.action === "stop") return false;
  throw new LocalApiError(400, "invalid_enabled");
}

/** 连接前的最小配置检查；缺失时给出固定原因，不进入重连循环。 */
function missingConfigReason(config: LocalBotConfig): string | null {
  if (config.gatewayUrl.length === 0) return "gateway_required";
  if (
    (config.protocol === "satori" || config.protocol === "milky") &&
    config.baseUrl.length === 0
  ) {
    return "base_url_required";
  }
  if (config.protocol === "officialqq") {
    if (config.officialAppId.length === 0 || config.officialAppSecret.length === 0) {
      return "official_credentials_required";
    }
  }
  return null;
}

export function createLocalBotRuntime(
  options: LocalBotRuntimeOptions,
): LocalBotRuntime {
  const env = options.env ?? process.env;
  const logger = options.logger ?? defaultLogger;
  const fetchImpl = options.fetchImpl ?? fetch;
  const socketFactory = options.socketFactory ?? defaultBotSocketFactory;
  const reconnectBaseMs =
    options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
  const cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;

  let config: LocalBotConfig | null = null;
  let started = false;
  let closed = false;
  let state: LocalBotConnectionState = "disabled";
  let lastError: string | null = null;
  let lastEventAt: string | null = null;
  let lastConnectedAt: string | null = null;
  let reconnects = 0;
  let attempt = 0;
  let connection: BotConnection | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let viewSupport: ProtocolSupport = { supported: true, reason: null };
  /** 指令冷却：key = senderId|repository|kind，value = 上次受理时间。 */
  const cooldown = new Map<string, number>();

  /** 命中冷却时返回 true；只有被受理的请求才会刷新时间戳。 */
  function isCoolingDown(key: string): boolean {
    const now = Date.now();
    const previous = cooldown.get(key);
    if (previous !== undefined && now - previous < cooldownMs) return true;
    cooldown.set(key, now);
    if (cooldown.size > COOLDOWN_MAX_ENTRIES) {
      for (const [entry, at] of cooldown) {
        if (now - at >= cooldownMs) cooldown.delete(entry);
      }
    }
    return false;
  }

  function clearReconnect(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function disconnect(): void {
    clearReconnect();
    const active = connection;
    connection = null;
    active?.stop();
  }

  function scheduleReconnect(): void {
    if (closed || !started || !config?.enabled) return;
    state = "reconnecting";
    reconnects += 1;
    const delay = Math.min(
      reconnectMaxMs,
      reconnectBaseMs * 2 ** Math.min(attempt, 5),
    );
    attempt += 1;
    clearReconnect();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    (
      reconnectTimer as unknown as { unref?: () => void }
    ).unref?.();
  }

  async function handleMessage(message: BotIncomingMessage): Promise<void> {
    const current = config;
    if (!current) return;
    const command = parseLocalBotCommand({
      text: message.text,
      addressed: message.addressed,
      scene: message.scene,
    });
    if (!command) return;

    if (command.kind === "help") {
      await safeReply(message, botHelpText());
      return;
    }
    if (command.kind === "invalid") {
      await safeReply(
        message,
        command.reason === "unknown_command" ? botHelpText() : botUsageText(),
      );
      return;
    }

    // 默认拒绝：发送者不在允许用户列表时直接拒绝（列表为空表示不限制）。
    if (
      current.allowedUsers.length > 0 &&
      !current.allowedUsers.includes(message.senderId)
    ) {
      await safeReply(message, "发送者不在允许列表中，已拒绝。");
      return;
    }

    // 默认拒绝：必须配置允许仓库，且命令中的仓库必须命中。
    if (current.allowedRepositories.length === 0) {
      await safeReply(message, "未配置允许仓库，已拒绝。");
      return;
    }
    if (
      !current.allowedRepositories.some(
        (item) =>
          item.toLowerCase() === command.repositoryFullName.toLowerCase(),
      )
    ) {
      await safeReply(
        message,
        `仓库 ${command.repositoryFullName} 不在允许列表中，已拒绝。`,
      );
      return;
    }

    // 同一发送者 + 仓库 + 指令 10 秒内重复请求只回执，不入队。
    const cooldownKey = `${message.senderId}|${command.repositoryFullName.toLowerCase()}|${command.kind}`;
    if (isCoolingDown(cooldownKey)) {
      await safeReply(message, "操作过于频繁，请稍后再试。");
      return;
    }

    const taskType =
      command.kind === "review" ? "pr_review" : "issue_analysis";
    const label = command.kind === "review" ? "PR 审查任务" : "Issue 分析任务";
    try {
      const result = await options.enqueue({
        taskType,
        repositoryFullName: command.repositoryFullName,
        number: command.number,
      });
      const target = `${command.repositoryFullName}#${command.number}`;
      await safeReply(
        message,
        result.outcome === "duplicate"
          ? `${label}已存在：${target}\n任务 ID: ${result.id}（状态 ${result.status}）`
          : `已创建${label}：${target}\n任务 ID: ${result.id}（状态 ${result.status}）`,
      );
    } catch (error) {
      const reason = errorMessage(error);
      logger.error("[bot] enqueue failed", {
        taskType,
        error: reason,
      });
      await safeReply(message, `任务创建失败：${reason}`);
    }
  }

  async function safeReply(
    message: BotIncomingMessage,
    text: string,
  ): Promise<void> {
    try {
      await message.reply(text);
    } catch (error) {
      logger.error("[bot] reply failed", {
        scene: message.scene,
        error: errorMessage(error),
      });
    }
  }

  function connect(): void {
    if (closed || !started || !config) return;
    if (!viewSupport.supported) {
      state = "unsupported";
      lastError = viewSupport.reason;
      return;
    }
    state = attempt > 0 ? "reconnecting" : "connecting";
    const created = createBotConnection(
      config,
      {
        opened() {
          state = "connected";
          lastConnectedAt = new Date().toISOString();
          lastError = null;
          attempt = 0;
          reconnects = 0;
          logger.info("[bot] connected", { protocol: config?.protocol });
        },
        closed(reason) {
          if (closed) return;
          if (reason !== null) lastError = reason;
          if (!config?.enabled) {
            state = "disabled";
            return;
          }
          scheduleReconnect();
        },
        error(reason) {
          lastError = reason;
          logger.error("[bot] connection error", {
            protocol: config?.protocol,
            reason,
          });
        },
        invalidPayload() {
          // 解析失败只记录，不改变连接状态、不抛出。
          lastError = "invalid_event_payload";
          logger.error("[bot] invalid event payload", {
            protocol: config?.protocol,
          });
        },
        eventAt(date) {
          lastEventAt = date.toISOString();
        },
        message(message) {
          void handleMessage(message);
        },
      },
      { socketFactory, fetchImpl, logger },
    );
    if (!created) {
      state = "unsupported";
      lastError = `protocol ${config.protocol} is not supported locally`;
      return;
    }
    connection = created;
    created.start();
  }

  async function applyConfig(reset: boolean): Promise<void> {
    const [loadedConfig, view] = await Promise.all([
      readBotConfig(options.db, env),
      readBotConfigView(options.db, env),
    ]);
    config = loadedConfig;
    viewSupport = {
      supported: view.protocolSupported,
      reason: view.unsupportedReason,
    };
    disconnect();
    if (reset) {
      attempt = 0;
      reconnects = 0;
      lastError = null;
      lastEventAt = null;
      lastConnectedAt = null;
    }
    if (closed || !started) {
      state = "disabled";
      return;
    }
    if (!viewSupport.supported) {
      state = "unsupported";
      lastError = viewSupport.reason;
      return;
    }
    if (!config.enabled) {
      state = "disabled";
      lastError = null;
      return;
    }
    const missing = missingConfigReason(config);
    if (missing !== null) {
      state = "error";
      lastError = missing;
      return;
    }
    connect();
  }

  async function status(): Promise<LocalBotStatusView> {
    const [current, view] = await Promise.all([
      config === null ? readBotConfig(options.db, env) : Promise.resolve(config),
      readBotConfigView(options.db, env),
    ]);
    return {
      protocol: view.protocol,
      protocolSupported: view.protocolSupported,
      unsupportedReason: view.unsupportedReason,
      enabled: current.enabled,
      state: view.protocolSupported ? state : "unsupported",
      connected: view.protocolSupported && state === "connected",
      reconnecting: view.protocolSupported && state === "reconnecting",
      lastError,
      lastEventAt,
      lastConnectedAt,
      reconnects,
      selfId: current.selfId.length > 0 ? current.selfId : null,
      gatewayUrl: current.gatewayUrl.length > 0 ? current.gatewayUrl : null,
    };
  }

  return {
    async start() {
      if (started) return;
      started = true;
      await applyConfig(true);
    },
    async close() {
      closed = true;
      disconnect();
      state = "disabled";
    },
    status,
    configView() {
      return readBotConfigView(options.db, env);
    },
    async saveConfig(body, actor = "local") {
      const view = await saveBotConfig(options.db, env, body);
      await applyConfig(true);
      // 只记录协议/启用状态；accessToken 与 AppSecret 不进入审计。
      await recordAudit(options.db, {
        actor,
        action: "bot.config",
        target: view.protocol,
        detail: { enabled: view.enabled, gatewayUrl: view.gatewayUrl },
      });
      return view;
    },
    async setEnabled(body, actor = "local") {
      const enabled = parseEnabled(body);
      await saveBotConfig(options.db, env, { enabled });
      await applyConfig(true);
      await recordAudit(options.db, {
        actor,
        action: "bot.enable",
        target: enabled ? "start" : "stop",
        detail: { enabled },
      });
      return status();
    },
  };
}
