/**
 * 本地单机模式的机器人连接客户端（进程内运行，不依赖 PostgreSQL/Redis）。
 *
 * 覆盖网页版 qq-bot 支持的四种接入协议：
 * - onebot11：正向 WebSocket，接收 message 事件，经同一连接发送
 *   send_group_msg / send_private_msg；
 * - officialqq：AppID/AppSecret 换取 access_token，连接官方 WebSocket
 *   网关（heartbeat + Identify），回复走 /v2/users|groups/.../messages；
 * - satori / milky：复用 packages/channel-adapters 的消息归一化与发送载荷，
 *   WebSocket 收事件、HTTP 发送回复。
 *
 * 连接只负责单次会话；重连、状态与指令执行由 bot-runtime.ts 负责。
 * 所有网络依赖（WebSocket 工厂、fetch）都可注入，便于测试完全离线。
 */
import {
  milkySendPayload,
  normalizeMilkyMessage,
  normalizeOneBotMessage,
  normalizeSatoriMessage,
  oneBotSendPayload,
  satoriSendPayload,
} from "../../../packages/channel-adapters/src/index.js";
import {
  DEFAULT_OFFICIAL_GATEWAY,
  type LocalBotConfig,
  type LocalBotProtocol,
} from "./bot-config.js";
import { stripMentionMarkers } from "./bot-command.js";

/** 与 Node 内置 WebSocket / 浏览器 WebSocket 兼容的最小接口。 */
export interface BotSocket {
  send(data: string): void;
  close(): void;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
}

export type BotSocketFactory = (url: string) => BotSocket;

export type BotLogger = {
  info(message: string, details?: Record<string, unknown>): void;
  error(message: string, details?: Record<string, unknown>): void;
};

export type BotIncomingMessage = {
  scene: "group" | "private" | "temp";
  peerId: string;
  senderId: string;
  messageId: string;
  selfId: string;
  text: string;
  addressed: boolean;
  reply: (text: string) => Promise<void>;
};

export type BotConnectionHandlers = {
  opened(): void;
  closed(reason: string | null): void;
  error(reason: string): void;
  /** 收到无法解析的帧：只记录，不中断连接。 */
  invalidPayload(): void;
  eventAt(date: Date): void;
  message(message: BotIncomingMessage): void;
};

export type BotConnectionDeps = {
  socketFactory: BotSocketFactory;
  fetchImpl: typeof fetch;
  logger: BotLogger;
};

export type BotConnection = {
  start(): void;
  stop(): void;
};

export const OFFICIAL_TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
export const OFFICIAL_API_BASE = "https://api.sgroup.qq.com";

/** 所有机器人 HTTP 请求（发送消息 / 换取 token）的统一超时。 */
export const BOT_FETCH_TIMEOUT_MS = 10_000;

/** 用 Node 22 内置的全局 WebSocket 作为默认实现。 */
export function defaultBotSocketFactory(url: string): BotSocket {
  const ctor = (
    globalThis as { WebSocket?: new (target: string) => BotSocket }
  ).WebSocket;
  if (!ctor) throw new Error("WebSocket is not available in this runtime");
  return new ctor(url);
}

/**
 * OneBot 11 / Satori / Milky 的网关鉴权：优先把 token 作为
 * `access_token` 查询参数（Node 内置 WebSocket 不能自定义请求头）。
 * URL 已显式带 access_token 时不覆盖。
 */
export function webSocketUrlWithToken(url: string, token: string): string {
  if (token.length === 0) return url;
  try {
    const parsed = new URL(url);
    if (!parsed.searchParams.has("access_token")) {
      parsed.searchParams.set("access_token", token);
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === "object" && value !== null
    ? (value as JsonRecord)
    : {};
}

function stringField(record: JsonRecord, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

/** at/mention 段的 id 可能是数字（QQ 号）也可能是字符串。 */
function idField(record: JsonRecord, key: string): string {
  const value = record[key];
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function numberField(record: JsonRecord, key: string): number | null {
  const value = record[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

/** 解析 WebSocket 帧；失败返回 null（调用方只记录，不崩溃）。 */
export function parseSocketPayload(data: unknown): unknown | null {
  let text: string | null = null;
  if (typeof data === "string") {
    text = data;
  } else if (data instanceof ArrayBuffer) {
    text = Buffer.from(data).toString("utf8");
  } else if (ArrayBuffer.isView(data)) {
    text = Buffer.from(
      data.buffer,
      data.byteOffset,
      data.byteLength,
    ).toString("utf8");
  }
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  token: string,
  body: unknown,
): Promise<JsonRecord> {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token.length > 0 ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(BOT_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`http_${response.status}`);
  const parsed: unknown = await response.json().catch(() => ({}));
  return asRecord(parsed);
}

function isOneBotAddressed(event: JsonRecord, selfId: string): boolean {
  const segments = event.message;
  if (!Array.isArray(segments) || selfId.length === 0) return false;
  return segments.some((segment) => {
    const entry = asRecord(segment);
    if (entry.type !== "at" && entry.type !== "mention") return false;
    const data = asRecord(entry.data);
    const qq = idField(data, "qq") || idField(data, "id");
    return qq === selfId;
  });
}

function isSatoriAddressed(event: JsonRecord, selfId: string): boolean {
  const message = asRecord(event.message);
  const content = message.content;
  if (!Array.isArray(content) || selfId.length === 0) return false;
  return content.some((node) => {
    const entry = asRecord(node);
    if (entry.type !== "at" && entry.type !== "mention") return false;
    const attrs = asRecord(entry.attrs);
    const id = idField(attrs, "id") || idField(attrs, "user_id");
    return id === selfId;
  });
}

function isMilkyAddressed(event: JsonRecord, selfId: string): boolean {
  const data = asRecord(event.data);
  const segments = data.message;
  if (!Array.isArray(segments) || selfId.length === 0) return false;
  return segments.some((segment) => {
    const entry = asRecord(segment);
    if (entry.type !== "mention" && entry.type !== "at") return false;
    const segmentData = asRecord(entry.data);
    const id =
      idField(segmentData, "user_id") ||
      idField(segmentData, "qq") ||
      idField(segmentData, "id");
    return id === selfId;
  });
}

type PendingAction = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

function createOneBotConnection(
  config: LocalBotConfig,
  handlers: BotConnectionHandlers,
  deps: BotConnectionDeps,
): BotConnection {
  let socket: BotSocket | null = null;
  let stopped = false;
  let closedOnce = false;
  let opened = false;
  let sequence = 0;
  const pending = new Map<string, PendingAction>();

  const failPending = (error: Error): void => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const sendAction = (
    action: string,
    params: Record<string, unknown>,
  ): Promise<void> => {
    if (!socket || !opened) {
      return Promise.reject(new Error("not_connected"));
    }
    const echo = `aprism-${++sequence}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(echo);
        reject(new Error("send_timeout"));
      }, 10_000);
      timer.unref?.();
      pending.set(echo, { resolve, reject, timer });
      try {
        socket?.send(JSON.stringify({ action, params, echo }));
      } catch {
        clearTimeout(timer);
        pending.delete(echo);
        reject(new Error("send_failed"));
      }
    });
  };

  const closeOnce = (reason: string | null): void => {
    if (stopped || closedOnce) return;
    closedOnce = true;
    opened = false;
    failPending(new Error("connection_closed"));
    handlers.closed(reason);
  };

  return {
    start() {
      const url = webSocketUrlWithToken(config.gatewayUrl, config.accessToken);
      try {
        socket = deps.socketFactory(url);
      } catch {
        handlers.error("socket_open_failed");
        closeOnce("socket_open_failed");
        return;
      }
      socket.onopen = () => {
        opened = true;
        handlers.opened();
      };
      socket.onmessage = (event) => {
        const raw = parseSocketPayload(event.data);
        if (raw === null) {
          handlers.invalidPayload();
          return;
        }
        const record = asRecord(raw);
        handlers.eventAt(new Date());
        const echo = stringField(record, "echo");
        const waiting = echo.length > 0 ? pending.get(echo) : undefined;
        if (waiting) {
          pending.delete(echo);
          clearTimeout(waiting.timer);
          const status = stringField(record, "status");
          const retcode = numberField(record, "retcode");
          const acceptedAsync = status === "async" && retcode === 1;
          if (
            status === "failed" ||
            (retcode !== null && retcode !== 0 && !acceptedAsync)
          ) {
            waiting.reject(new Error("action_failed"));
          } else {
            waiting.resolve();
          }
          return;
        }
        if (record.post_type !== "message") return;
        const message = normalizeOneBotMessage(raw);
        if (!message) return;
        const selfId = config.selfId || message.selfId;
        handlers.message({
          scene: message.scene,
          peerId: message.peerId,
          senderId: message.senderId,
          messageId: message.messageId,
          selfId,
          text: message.body,
          addressed: isOneBotAddressed(record, selfId),
          reply: (text: string) =>
            sendAction(
              message.scene === "group" ? "send_group_msg" : "send_private_msg",
              oneBotSendPayload({
                scene: message.scene === "group" ? "group" : "private",
                peerId: message.peerId,
                text,
              }).params,
            ),
        });
      };
      socket.onclose = () => closeOnce(null);
      socket.onerror = () => {
        handlers.error("socket_error");
        try {
          socket?.close();
        } catch {
          // 已关闭的 socket 再次 close 属正常情况。
        }
      };
    },
    stop() {
      stopped = true;
      failPending(new Error("connection_stopped"));
      try {
        socket?.close();
      } catch {
        // ignore
      }
      socket = null;
    },
  };
}

function createSatoriConnection(
  config: LocalBotConfig,
  handlers: BotConnectionHandlers,
  deps: BotConnectionDeps,
): BotConnection {
  let socket: BotSocket | null = null;
  let stopped = false;
  let closedOnce = false;

  const closeOnce = (reason: string | null): void => {
    if (stopped || closedOnce) return;
    closedOnce = true;
    handlers.closed(reason);
  };

  return {
    start() {
      const url = webSocketUrlWithToken(config.gatewayUrl, config.accessToken);
      try {
        socket = deps.socketFactory(url);
      } catch {
        handlers.error("socket_open_failed");
        closeOnce("socket_open_failed");
        return;
      }
      socket.onopen = () => handlers.opened();
      socket.onmessage = (event) => {
        const raw = parseSocketPayload(event.data);
        if (raw === null) {
          handlers.invalidPayload();
          return;
        }
        const record = asRecord(raw);
        handlers.eventAt(new Date());
        if (record.type !== "message-created") return;
        const message = normalizeSatoriMessage(raw);
        if (!message) return;
        const selfId = config.selfId || message.selfId;
        const payload = satoriSendPayload({
          channelId: message.peerId,
          text: "",
        });
        handlers.message({
          scene: message.scene,
          peerId: message.peerId,
          senderId: message.senderId,
          messageId: message.messageId,
          selfId,
          text: message.body,
          addressed: isSatoriAddressed(record, selfId),
          reply: async (text: string) => {
            await postJson(
              deps.fetchImpl,
              `${config.baseUrl}${payload.path}`,
              config.accessToken,
              { ...payload.body, content: text },
            );
          },
        });
      };
      socket.onclose = () => closeOnce(null);
      socket.onerror = () => {
        handlers.error("socket_error");
        try {
          socket?.close();
        } catch {
          // ignore
        }
      };
    },
    stop() {
      stopped = true;
      try {
        socket?.close();
      } catch {
        // ignore
      }
      socket = null;
    },
  };
}

function createMilkyConnection(
  config: LocalBotConfig,
  handlers: BotConnectionHandlers,
  deps: BotConnectionDeps,
): BotConnection {
  let socket: BotSocket | null = null;
  let stopped = false;
  let closedOnce = false;

  const closeOnce = (reason: string | null): void => {
    if (stopped || closedOnce) return;
    closedOnce = true;
    handlers.closed(reason);
  };

  return {
    start() {
      const url = webSocketUrlWithToken(config.gatewayUrl, config.accessToken);
      try {
        socket = deps.socketFactory(url);
      } catch {
        handlers.error("socket_open_failed");
        closeOnce("socket_open_failed");
        return;
      }
      socket.onopen = () => handlers.opened();
      socket.onmessage = (event) => {
        const raw = parseSocketPayload(event.data);
        if (raw === null) {
          handlers.invalidPayload();
          return;
        }
        const record = asRecord(raw);
        handlers.eventAt(new Date());
        if (record.event_type !== "message_receive") return;
        const message = normalizeMilkyMessage(raw);
        if (!message) return;
        const selfId = config.selfId || message.selfId;
        handlers.message({
          scene: message.scene,
          peerId: message.peerId,
          senderId: message.senderId,
          messageId: message.messageId,
          selfId,
          text: message.body,
          addressed: isMilkyAddressed(record, selfId),
          reply: async (text: string) => {
            const payload = milkySendPayload({
              scene: message.scene === "group" ? "group" : "private",
              peerId: message.peerId,
              text,
            });
            await postJson(
              deps.fetchImpl,
              `${config.baseUrl}/${payload.action}`,
              config.accessToken,
              payload.params,
            );
          },
        });
      };
      socket.onclose = () => closeOnce(null);
      socket.onerror = () => {
        handlers.error("socket_error");
        try {
          socket?.close();
        } catch {
          // ignore
        }
      };
    },
    stop() {
      stopped = true;
      try {
        socket?.close();
      } catch {
        // ignore
      }
      socket = null;
    },
  };
}

type OfficialReplyKind = "c2c" | "group" | "guild";

function createOfficialQqConnection(
  config: LocalBotConfig,
  handlers: BotConnectionHandlers,
  deps: BotConnectionDeps,
): BotConnection {
  let socket: BotSocket | null = null;
  let stopped = false;
  let closedOnce = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let lastSequence = 0;
  let cachedToken = "";
  let tokenExpiresAt = 0;

  const clearHeartbeat = (): void => {
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  const closeOnce = (reason: string | null): void => {
    if (stopped || closedOnce) return;
    closedOnce = true;
    clearHeartbeat();
    handlers.closed(reason);
  };

  const getAccessToken = async (force = false): Promise<string> => {
    if (!force && cachedToken.length > 0 && Date.now() < tokenExpiresAt - 60_000) {
      return cachedToken;
    }
    const response = await deps.fetchImpl(OFFICIAL_TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        appId: config.officialAppId,
        clientSecret: config.officialAppSecret,
      }),
      signal: AbortSignal.timeout(BOT_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`token_http_${response.status}`);
    const data = asRecord(await response.json().catch(() => ({})));
    const token = stringField(data, "access_token");
    if (token.length === 0) throw new Error("token_missing");
    const expiresIn = numberField(data, "expires_in") ?? 7200;
    cachedToken = token;
    tokenExpiresAt = Date.now() + Math.max(60, expiresIn) * 1000;
    return token;
  };

  const sendReply = async (
    kind: OfficialReplyKind,
    peerId: string,
    messageId: string,
    text: string,
  ): Promise<void> => {
    const token = await getAccessToken();
    const path =
      kind === "c2c"
        ? `/v2/users/${peerId}/messages`
        : kind === "group"
          ? `/v2/groups/${peerId}/messages`
          : `/channels/${peerId}/messages`;
    const body =
      kind === "guild"
        ? { content: text, msg_id: messageId }
        : { content: text, msg_type: 0, msg_id: messageId };
    const response = await deps.fetchImpl(`${OFFICIAL_API_BASE}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `QQBot ${token}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(BOT_FETCH_TIMEOUT_MS),
    });
    if (response.status === 401) {
      cachedToken = "";
      throw new Error("reply_unauthorized");
    }
    if (!response.ok) throw new Error(`reply_http_${response.status}`);
  };

  const handleDispatch = (dispatch: JsonRecord): void => {
    const eventType = stringField(dispatch, "t");
    const data = asRecord(dispatch.d);
    const messageId = stringField(data, "id");
    const content = stripMentionMarkers(stringField(data, "content"));
    if (messageId.length === 0 || content.length === 0) return;
    const author = asRecord(data.author);

    let kind: OfficialReplyKind;
    let scene: BotIncomingMessage["scene"];
    let peerId: string;
    let senderId: string;
    if (eventType === "C2C_MESSAGE_CREATE") {
      kind = "c2c";
      scene = "private";
      peerId = stringField(author, "user_openid") || stringField(author, "id");
      senderId = peerId;
    } else if (eventType === "GROUP_AT_MESSAGE_CREATE") {
      kind = "group";
      scene = "group";
      peerId = stringField(data, "group_openid");
      senderId =
        stringField(author, "member_openid") || stringField(author, "id");
    } else if (eventType === "AT_MESSAGE_CREATE") {
      kind = "guild";
      scene = "group";
      peerId = stringField(data, "channel_id");
      senderId = stringField(author, "id");
    } else {
      return;
    }
    if (peerId.length === 0) return;

    handlers.message({
      scene,
      peerId,
      senderId,
      messageId,
      selfId: config.selfId,
      text: content,
      // 官方事件本身就是 @ 消息（C2C 私聊无需 @）。
      addressed: true,
      reply: (text: string) => sendReply(kind, peerId, messageId, text),
    });
  };

  const connect = async (): Promise<void> => {
    let token: string;
    try {
      token = await getAccessToken();
    } catch {
      // 换取 token 失败：保持错误信息不含 AppSecret，交给 runtime 重连。
      handlers.error("official_token_failed");
      closeOnce("official_token_failed");
      return;
    }
    if (stopped) return;

    try {
      socket = deps.socketFactory(
        config.gatewayUrl || DEFAULT_OFFICIAL_GATEWAY,
      );
    } catch {
      handlers.error("socket_open_failed");
      closeOnce("socket_open_failed");
      return;
    }

    socket.onopen = () => {
      handlers.opened();
      try {
        socket?.send(
          JSON.stringify({
            op: 2,
            d: {
              token: `QQBot ${token}`,
              intents: config.officialIntents,
              shard: [0, 1],
            },
          }),
        );
      } catch {
        handlers.error("identify_failed");
        closeOnce("identify_failed");
      }
    };
    socket.onmessage = (event) => {
      const raw = parseSocketPayload(event.data);
      if (raw === null) {
        handlers.invalidPayload();
        return;
      }
      const record = asRecord(raw);
      handlers.eventAt(new Date());
      const op = numberField(record, "op");
      const payload = asRecord(record.d);
      if (op === 10) {
        const interval = numberField(payload, "heartbeat_interval") ?? 30_000;
        clearHeartbeat();
        heartbeat = setInterval(() => {
          try {
            socket?.send(JSON.stringify({ op: 1, d: lastSequence }));
          } catch {
            // 下次发送/重连会暴露问题。
          }
        }, Math.max(1_000, Math.min(interval, 60_000)));
        heartbeat.unref?.();
        return;
      }
      if (op === 0) {
        const sequence = numberField(record, "s");
        if (sequence !== null && sequence > lastSequence) lastSequence = sequence;
        handleDispatch(record);
        return;
      }
      if (op === 7 || op === 9) {
        try {
          socket?.close();
        } catch {
          closeOnce(null);
        }
      }
      // op 1 / 11 心跳确认无需额外处理。
    };
    socket.onclose = () => closeOnce(null);
    socket.onerror = () => {
      handlers.error("socket_error");
      try {
        socket?.close();
      } catch {
        // ignore
      }
    };
  };

  return {
    start() {
      void connect();
    },
    stop() {
      stopped = true;
      clearHeartbeat();
      try {
        socket?.close();
      } catch {
        // ignore
      }
      socket = null;
    },
  };
}

/** 按协议创建一次性连接；未知协议返回 null（调用方标记 unsupported）。 */
export function createBotConnection(
  config: LocalBotConfig,
  handlers: BotConnectionHandlers,
  deps: BotConnectionDeps,
): BotConnection | null {
  const protocol: LocalBotProtocol = config.protocol;
  switch (protocol) {
    case "onebot11":
      return createOneBotConnection(config, handlers, deps);
    case "satori":
      return createSatoriConnection(config, handlers, deps);
    case "milky":
      return createMilkyConnection(config, handlers, deps);
    case "officialqq":
      return createOfficialQqConnection(config, handlers, deps);
    default:
      return null;
  }
}
