/**
 * 任务日志：镜像 `apps/api/src/commands/logs.ts` 的最小可用子集。
 *
 * - GET /logs → { events(60), deliveries(30) }
 * - GET /logs?history=1&offset=&limit= → { events, deliveries: [], nextOffset? }
 * - GET /logs?since=<iso> → 增量事件 { events, deliveries: [] }
 *
 * 本地模式没有 webhook 投递，deliveries 返回 webhook_deliveries 的真实内容
 * （通常为空），不伪造数据。失败诊断来自 task.failed / task.retry_scheduled
 * 事件的 data.errorCategory。
 */
import { asc, desc, gt } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import {
  taskEvents,
  webhookDeliveries,
} from "@apertureprism/database/sqlite/schema";
import { LocalApiError } from "./api-error.js";

const DEFAULT_EVENT_LIMIT = 60;
const DEFAULT_DELIVERY_LIMIT = 30;
const HISTORY_MAX_LIMIT = 200;
const SINCE_EVENT_LIMIT = 500;

const eventColumns = {
  taskId: taskEvents.taskId,
  eventType: taskEvents.eventType,
  data: taskEvents.data,
  createdAt: taskEvents.createdAt,
} as const;

function parseLimit(
  raw: string | null,
  fallback: number,
  max: number,
): number {
  if (raw === null || raw.trim() === "") return fallback;
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) {
    throw new LocalApiError(400, "invalid_limit");
  }
  return Math.min(Math.max(Math.trunc(value), 1), max);
}

function parseOffset(raw: string | null): number {
  if (raw === null || raw.trim() === "") return 0;
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) {
    throw new LocalApiError(400, "invalid_offset");
  }
  return Math.max(Math.trunc(value), 0);
}

function listDeliveries(db: SqliteDatabase) {
  return db
    .select({
      eventName: webhookDeliveries.eventName,
      status: webhookDeliveries.processingStatus,
      outcomeReason: webhookDeliveries.outcomeReason,
      receivedAt: webhookDeliveries.receivedAt,
    })
    .from(webhookDeliveries)
    .orderBy(desc(webhookDeliveries.receivedAt))
    .limit(DEFAULT_DELIVERY_LIMIT);
}

/** GET /logs —— 诊断包 / 历史分页 / since 增量三种模式。 */
export async function listLogs(
  db: SqliteDatabase,
  searchParams: URLSearchParams,
): Promise<{
  events: unknown[];
  deliveries: unknown[];
  nextOffset?: number;
}> {
  const sinceRaw = searchParams.get("since");
  if (
    sinceRaw !== null &&
    sinceRaw !== "" &&
    !Number.isNaN(Date.parse(sinceRaw))
  ) {
    const events = await db
      .select(eventColumns)
      .from(taskEvents)
      .where(gt(taskEvents.createdAt, new Date(sinceRaw)))
      .orderBy(asc(taskEvents.createdAt))
      .limit(SINCE_EVENT_LIMIT);
    return { events, deliveries: [] };
  }

  if (searchParams.get("history") === "1") {
    const limit = parseLimit(
      searchParams.get("limit"),
      50,
      HISTORY_MAX_LIMIT,
    );
    const offset = parseOffset(searchParams.get("offset"));
    const events = await db
      .select(eventColumns)
      .from(taskEvents)
      .orderBy(desc(taskEvents.createdAt), desc(taskEvents.id))
      .limit(limit)
      .offset(offset);
    return events.length === limit
      ? { events, deliveries: [], nextOffset: offset + limit }
      : { events, deliveries: [] };
  }

  const [events, deliveries] = await Promise.all([
    db
      .select(eventColumns)
      .from(taskEvents)
      .orderBy(desc(taskEvents.createdAt), desc(taskEvents.id))
      .limit(DEFAULT_EVENT_LIMIT),
    listDeliveries(db),
  ]);
  return { events, deliveries };
}
