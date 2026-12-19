/**
 * 本地模式的运行时指标与告警：
 * - GET /metrics：进程内计数/时长快照 + SQLite 实时量规（队列、在途、失败、滞留、仓库数）；
 * - GET /alerts：基于同一份量规评估队列积压/失败/滞留三条规则（进程内状态）。
 *
 * 仅管理员可见，与服务器端契约保持一致。
 */
import { and, count, inArray, isNull, lt, or, type SQL } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import {
  analysisTasks,
  repositories,
} from "@apertureprism/database/sqlite/schema";
import { metrics } from "../../../packages/observability/src/metrics.js";

const QUEUED_STATUSES = ["queued", "retry_wait"] as const;
const ACTIVE_STATUSES = ["leased", "running", "publishing"] as const;
/** 与服务器端一致：心跳超过 10 分钟视为滞留任务。 */
const STALE_AFTER_MS = 10 * 60 * 1000;

type Gauges = {
  queueDepth: number;
  inflight: number;
  failed: number;
  stale: number;
  repositories: number;
};

type AlertRecord = {
  id: "queue_backlog" | "failed_tasks" | "stale_tasks";
  severity: "info" | "warning" | "critical";
  message: string;
  status: "active" | "resolved";
  firstAt: string;
  lastAt: string;
  value: number;
};

const DEFAULT_THRESHOLDS = {
  queueBacklog: 20,
  failedTasks: 1,
  staleTasks: 1,
} as const;

/** 进程内告警状态（规则 → 最新记录），与服务器端一致。 */
const alertRecords = new Map<AlertRecord["id"], AlertRecord>();

async function countTasks(
  db: SqliteDatabase,
  where: SQL | undefined,
): Promise<number> {
  const rows = await db
    .select({ value: count() })
    .from(analysisTasks)
    .where(where);
  return Number(rows[0]?.value ?? 0);
}

async function collectGauges(db: SqliteDatabase): Promise<Gauges> {
  const staleBefore = new Date(Date.now() - STALE_AFTER_MS);
  const [queueDepth, inflight, failed, stale, repos] = await Promise.all([
    countTasks(db, inArray(analysisTasks.status, [...QUEUED_STATUSES])),
    countTasks(db, inArray(analysisTasks.status, [...ACTIVE_STATUSES])),
    countTasks(db, inArray(analysisTasks.status, ["failed"])),
    countTasks(
      db,
      and(
        inArray(analysisTasks.status, [...ACTIVE_STATUSES]),
        or(
          isNull(analysisTasks.heartbeatAt),
          lt(analysisTasks.heartbeatAt, staleBefore),
        ),
      ),
    ),
    db.select({ value: count() }).from(repositories),
  ]);
  return {
    queueDepth,
    inflight,
    failed,
    stale,
    repositories: Number(repos[0]?.value ?? 0),
  };
}

/** GET /metrics：进程内快照 + 库内实时量规。 */
export async function readMetrics(db: SqliteDatabase): Promise<unknown> {
  const snapshot = metrics.snapshot();
  const gauges = await collectGauges(db);
  snapshot.gauges["queue.depth"] = gauges.queueDepth;
  snapshot.gauges["tasks.inflight"] = gauges.inflight;
  snapshot.gauges["repositories.count"] = gauges.repositories;
  snapshot.gauges["tasks.failed"] = gauges.failed;
  snapshot.gauges["tasks.stale"] = gauges.stale;
  return snapshot;
}

function evaluateAlerts(
  inputs: { queueDepth: number; failed: number; stale: number },
  now: Date,
): AlertRecord[] {
  const next = new Map<AlertRecord["id"], AlertRecord>();
  const record = (
    id: AlertRecord["id"],
    severity: AlertRecord["severity"],
    fired: boolean,
    message: string,
    value: number,
  ): void => {
    const prev = alertRecords.get(id);
    if (fired) {
      next.set(id, {
        id,
        severity,
        message,
        status: "active",
        firstAt: prev?.status === "active" ? prev.firstAt : now.toISOString(),
        lastAt: now.toISOString(),
        value,
      });
    } else if (prev) {
      next.set(id, {
        ...prev,
        status: "resolved",
        lastAt: now.toISOString(),
        value,
      });
    }
  };

  record(
    "queue_backlog",
    "warning",
    inputs.queueDepth >= DEFAULT_THRESHOLDS.queueBacklog,
    `队列积压 ${inputs.queueDepth} 个待处理任务。`,
    inputs.queueDepth,
  );
  record(
    "failed_tasks",
    "warning",
    inputs.failed >= DEFAULT_THRESHOLDS.failedTasks,
    `有 ${inputs.failed} 个失败任务（死信），可在「审查队列」重新入队。`,
    inputs.failed,
  );
  record(
    "stale_tasks",
    "critical",
    inputs.stale >= DEFAULT_THRESHOLDS.staleTasks,
    `${inputs.stale} 个任务心跳超时（疑似 worker 已死），租约恢复机制将自动回收。`,
    inputs.stale,
  );

  alertRecords.clear();
  for (const item of next.values()) alertRecords.set(item.id, item);
  return [...alertRecords.values()].sort((left, right) =>
    left.status === right.status ? 0 : left.status === "active" ? -1 : 1,
  );
}

/** GET /alerts：评估一次并把 active 排在 resolved 之前。 */
export async function readAlerts(db: SqliteDatabase): Promise<{
  items: AlertRecord[];
}> {
  const gauges = await collectGauges(db);
  return {
    items: evaluateAlerts(
      {
        queueDepth: gauges.queueDepth,
        failed: gauges.failed,
        stale: gauges.stale,
      },
      new Date(),
    ),
  };
}
