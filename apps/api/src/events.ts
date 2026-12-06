/**
 * 任务实时事件：共享 Redis 传输，按每个连接的仓库授权过滤后发送 SSE。
 * 调用：await startEventStream(); await handleSse(request, response)。
 * task_events 的 (created_at,id) 是稳定补发游标；同一毫秒的事件不会跨页丢失。
 */
import {
  analysisTasks,
  taskEvents,
} from "../../../packages/database/src/index.js";
import {
  LocalEventBusConnection,
  serializeSseEvent,
  SSE_HEADERS,
} from "../../../packages/event-stream/src/index.js";
import { and, asc, desc, eq, gt, inArray, or } from "drizzle-orm";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isAuthorized, visibleRepoScope } from "./identity.js";
import { config, database, logger, redis } from "./runtime.js";
import { HttpError, json, requestIdOf, UUID_PATTERN } from "./utils/http.js";

export type EventFrame = {
  seq: number;
  type: "task" | "heartbeat";
  data: unknown;
  repositoryId?: string | null;
};
type EventBookmark = { id: string; at: Date };
type StreamClient = {
  request: IncomingMessage;
  scope: Set<string> | null;
  refreshedAt: number;
};

/** 事件流只用到 Redis 的这组方法；local 模式由进程内总线提供同样语义。 */
export type EventTransport = {
  readonly status: string;
  connect(): Promise<unknown>;
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  publish(channel: string, message: string): Promise<unknown>;
  on(
    event: "message",
    listener: (channel: string, message: string) => void,
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  quit(): Promise<unknown>;
  disconnect(): void;
  duplicate(): EventTransport;
};

/** server 复用共享 Redis；local 直接用进程内总线，不连接外部服务。 */
export function createEventTransport(
  runtime: "server" | "local",
  redisClient: { duplicate(): unknown },
): EventTransport {
  if (runtime === "local") return new LocalEventBusConnection();
  return redisClient.duplicate() as EventTransport;
}

const clients = new Map<ServerResponse, StreamClient>();
const EVENT_CHANNEL = "apertureprism:task:events";
const MAX_CLIENTS = 1000;
let sequence = 0;
let watermark: EventBookmark | null = null;
let eventSubscriber: EventTransport | null = null;
let eventPublisher: EventTransport | null = null;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let pumpTimer: ReturnType<typeof setInterval> | null = null;
let pumping = false;

/** 来自 Redis 的数据属于外部边界，先校验信封再交给已连接浏览器。 */
export function parseEventFrame(message: string): EventFrame | null {
  try {
    const frame = JSON.parse(message) as Record<string, unknown>;
    if (
      !frame ||
      typeof frame.seq !== "number" ||
      !Number.isSafeInteger(frame.seq) ||
      frame.seq < 0 ||
      (frame.type !== "task" && frame.type !== "heartbeat")
    )
      return null;
    if (
      frame.repositoryId !== undefined &&
      frame.repositoryId !== null &&
      (typeof frame.repositoryId !== "string" ||
        !UUID_PATTERN.test(frame.repositoryId))
    )
      return null;
    return frame as EventFrame;
  } catch {
    return null;
  }
}

/** 未带仓库的旧版本事件只能发送给管理员；受限账号绝不会看到其他仓库数据。 */
export function canReceiveEvent(
  scope: ReadonlySet<string> | null,
  frame: EventFrame,
): boolean {
  return (
    frame.type === "heartbeat" ||
    scope === null ||
    (typeof frame.repositoryId === "string" && scope.has(frame.repositoryId))
  );
}

/** (created_at,id) 游标：同一毫秒内用 id 继续分页，不重复也不漏发。 */
export type EventCursor = { createdAt: Date; id: string };

export function encodeEventCursor(cursor: EventCursor): string {
  return Buffer.from(
    JSON.stringify({ at: cursor.createdAt.toISOString(), id: cursor.id }),
    "utf8",
  ).toString("base64url");
}

export function decodeEventCursor(raw: string): EventCursor | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.at !== "string" || typeof record.id !== "string")
    return null;
  if (!UUID_PATTERN.test(record.id)) return null;
  const createdAt = new Date(record.at);
  if (!Number.isFinite(createdAt.getTime())) return null;
  return { createdAt, id: record.id };
}

export type PollEvent = {
  id: string;
  taskId: string;
  eventType: string;
  data: unknown;
  createdAt: Date;
  repositoryId: string | null;
};

/** 纯映射：数据库行 → 轮询接口返回的事件帧。 */
export function toPollEvent(row: PollEvent): PollEvent {
  return {
    id: row.id,
    taskId: row.taskId,
    eventType: row.eventType,
    data: row.data,
    createdAt: row.createdAt,
    repositoryId: row.repositoryId,
  };
}

/**
 * 轮询版事件读取：SSE 的本地替代，按 (created_at,id) keyset 分页。
 * cursor 优先于 since；仓库过滤与 SSE 相同，受限账号看不到未授权仓库。
 */
export async function handleEventPoll(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (!(await isAuthorized(request))) throw new HttpError(401, "unauthorized");
  const url = new URL(request.url ?? "/", "http://localhost");
  const sinceRaw = url.searchParams.get("since");
  const since = sinceRaw ? new Date(sinceRaw) : null;
  if (since && !Number.isFinite(since.getTime()))
    throw new HttpError(400, "since must be an ISO timestamp");
  const cursorRaw = url.searchParams.get("cursor");
  const cursor = cursorRaw ? decodeEventCursor(cursorRaw) : null;
  if (cursorRaw && !cursor) throw new HttpError(400, "cursor is invalid");
  const limitRaw = url.searchParams.get("limit");
  const limit = limitRaw === null ? 100 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500)
    throw new HttpError(400, "limit must be an integer between 1 and 500");

  const scope = await visibleRepoScope(request);
  const rows = await database.db
    .select({
      id: taskEvents.id,
      taskId: taskEvents.taskId,
      eventType: taskEvents.eventType,
      data: taskEvents.data,
      createdAt: taskEvents.createdAt,
      repositoryId: analysisTasks.repositoryId,
    })
    .from(taskEvents)
    .innerJoin(analysisTasks, eq(analysisTasks.id, taskEvents.taskId))
    .where(
      and(
        cursor
          ? or(
              gt(taskEvents.createdAt, cursor.createdAt),
              and(
                eq(taskEvents.createdAt, cursor.createdAt),
                gt(taskEvents.id, cursor.id),
              ),
            )
          : since
            ? gt(taskEvents.createdAt, since)
            : undefined,
        scope?.ids !== null && scope?.ids !== undefined
          ? inArray(analysisTasks.repositoryId, [...scope.ids])
          : undefined,
      ),
    )
    .orderBy(asc(taskEvents.createdAt), asc(taskEvents.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  json(
    response,
    200,
    {
      status: "ok",
      events: page.map(toPollEvent),
      nextCursor: last
        ? encodeEventCursor({ createdAt: last.createdAt, id: last.id })
        : null,
      hasMore,
    },
    requestIdOf(request),
  );
}

/** 慢客户端直接断开，由页面重新连接并补发，避免写缓冲在服务端无限增长。 */
function broadcast(frame: EventFrame): void {
  const text = serializeSseEvent(frame);
  for (const [response, client] of clients) {
    if (!canReceiveEvent(client.scope, frame)) continue;
    if (response.destroyed || response.writableEnded) {
      clients.delete(response);
      continue;
    }
    if (!response.write(text) && response.writableLength > 1024 * 1024) {
      clients.delete(response);
      response.end();
    }
  }
}

/** 每分钟刷新连接权限；撤回仓库授权后长期 SSE 连接也会收紧。 */
async function refreshClientScopes(now: number): Promise<void> {
  for (const [response, client] of clients) {
    if (now - client.refreshedAt < 60_000) continue;
    try {
      if (!(await isAuthorized(client.request, true))) {
        clients.delete(response);
        response.end();
        continue;
      }
      const scope = await visibleRepoScope(client.request);
      client.scope = scope?.ids ?? null;
      client.refreshedAt = now;
    } catch (error) {
      clients.delete(response);
      response.end();
      logger.warn(
        { err: error },
        "SSE permission refresh failed; connection closed",
      );
    }
  }
}

/**
 * 建立一个通过主入口鉴权的 SSE 连接；?since=ISO 保留旧客户端的补发方式。
 * 每次补发都联结 analysis_tasks 过滤仓库，权限限制同时覆盖历史与实时事件。
 */
export async function handleSse(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (clients.size >= MAX_CLIENTS)
    throw new HttpError(503, "too many event stream connections");
  const url = new URL(request.url ?? "/", "http://localhost");
  const sinceRaw = url.searchParams.get("since");
  const since = sinceRaw ? new Date(sinceRaw) : null;
  if (since && !Number.isFinite(since.getTime()))
    throw new HttpError(400, "since must be an ISO timestamp");
  const scope = await visibleRepoScope(request);
  response.writeHead(200, SSE_HEADERS);
  response.write(": connected\n\n");
  if (since) {
    try {
      const rows = await database.db
        .select({
          id: taskEvents.id,
          taskId: taskEvents.taskId,
          eventType: taskEvents.eventType,
          data: taskEvents.data,
          createdAt: taskEvents.createdAt,
          repositoryId: analysisTasks.repositoryId,
        })
        .from(taskEvents)
        .innerJoin(analysisTasks, eq(analysisTasks.id, taskEvents.taskId))
        .where(
          and(
            gt(taskEvents.createdAt, since),
            scope?.ids !== null && scope?.ids !== undefined
              ? inArray(analysisTasks.repositoryId, [...scope.ids])
              : undefined,
          ),
        )
        .orderBy(asc(taskEvents.createdAt), asc(taskEvents.id))
        .limit(500);
      for (const row of rows) {
        sequence += 1;
        response.write(
          serializeSseEvent({
            seq: sequence,
            type: "task",
            data: {
              taskId: row.taskId,
              eventType: row.eventType,
              data: row.data,
              createdAt: row.createdAt,
              replayed: true,
            },
          }),
        );
      }
      logger.debug(
        { replayed: rows.length, since: sinceRaw },
        "SSE replay sent",
      );
    } catch (error) {
      logger.warn({ err: error }, "SSE replay failed; going live");
    }
  }
  if (response.destroyed || response.writableEnded) return;
  clients.set(response, {
    request,
    scope: scope?.ids ?? null,
    refreshedAt: Date.now(),
  });
  response.once("close", () => clients.delete(response));
}

/** server 依赖 Redis 时失败会降级；local 使用进程内总线，不因 Redis 缺失而停摆。 */
export async function startEventStream(): Promise<void> {
  const runtime = config.runtime === "local" ? "local" : "server";
  let relay = false;
  try {
    eventSubscriber = createEventTransport(runtime, redis);
    eventSubscriber.on("error", () => undefined);
    eventSubscriber.on("message", (_channel, message) => {
      const frame = parseEventFrame(message);
      if (frame) broadcast(frame);
    });
    await eventSubscriber.connect();
    await eventSubscriber.subscribe(EVENT_CHANNEL);
    eventPublisher = createEventTransport(runtime, redis);
    eventPublisher.on("error", () => undefined);
    await eventPublisher.connect();
    relay = true;
  } catch (error) {
    logger.warn({ err: error }, "event relay disabled: Redis unavailable");
    eventSubscriber?.disconnect();
    eventPublisher?.disconnect();
    eventSubscriber = null;
    eventPublisher = null;
  }
  try {
    const [last] = await database.db
      .select({ id: taskEvents.id, at: taskEvents.createdAt })
      .from(taskEvents)
      .orderBy(desc(taskEvents.createdAt), desc(taskEvents.id))
      .limit(1);
    watermark = last ?? null;
  } catch {
    watermark = null;
  }
  heartbeatTimer = setInterval(() => {
    void refreshClientScopes(Date.now())
      .then(() => {
        sequence += 1;
        broadcast({
          seq: sequence,
          type: "heartbeat",
          data: { at: new Date().toISOString() },
        });
      })
      .catch((error: unknown) =>
        logger.warn({ err: error }, "SSE heartbeat failed"),
      );
  }, 15_000);
  if (relay)
    pumpTimer = setInterval(() => {
      void pumpTaskEvents().catch((error: unknown) =>
        logger.warn({ err: error }, "task event pump failed"),
      );
    }, 1_000);
}

/** 同一进程只有一轮读取在途；数据库慢时不叠加新的轮询或重复发送。 */
async function pumpTaskEvents(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    const rows = await database.db
      .select({
        id: taskEvents.id,
        taskId: taskEvents.taskId,
        eventType: taskEvents.eventType,
        data: taskEvents.data,
        createdAt: taskEvents.createdAt,
        repositoryId: analysisTasks.repositoryId,
      })
      .from(taskEvents)
      .innerJoin(analysisTasks, eq(analysisTasks.id, taskEvents.taskId))
      .where(
        watermark
          ? or(
              gt(taskEvents.createdAt, watermark.at),
              and(
                eq(taskEvents.createdAt, watermark.at),
                gt(taskEvents.id, watermark.id),
              ),
            )
          : undefined,
      )
      .orderBy(asc(taskEvents.createdAt), asc(taskEvents.id))
      .limit(200);
    for (const row of rows) {
      sequence += 1;
      const frame: EventFrame = {
        seq: sequence,
        type: "task",
        repositoryId: row.repositoryId,
        data: {
          taskId: row.taskId,
          eventType: row.eventType,
          data: row.data,
          createdAt: row.createdAt,
        },
      };
      if (eventPublisher)
        await eventPublisher.publish(EVENT_CHANNEL, JSON.stringify(frame));
      watermark = { id: row.id, at: row.createdAt };
    }
  } finally {
    pumping = false;
  }
}

/** 关闭所有计时器和长连接，再释放 Redis 资源。 */
export async function stopEventStream(): Promise<void> {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  if (pumpTimer) clearInterval(pumpTimer);
  heartbeatTimer = null;
  pumpTimer = null;
  for (const response of clients.keys()) response.end();
  clients.clear();
  if (eventSubscriber) {
    try {
      await eventSubscriber.unsubscribe(EVENT_CHANNEL);
      await eventSubscriber.quit();
    } catch {
      eventSubscriber.disconnect();
    }
  }
  if (eventPublisher) {
    try {
      await eventPublisher.quit();
    } catch {
      eventPublisher.disconnect();
    }
  }
  eventSubscriber = null;
  eventPublisher = null;
}
