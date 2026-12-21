/**
 * SQLite 单机版的任务队列数据访问。
 *
 * 语义对齐 packages/task-engine/src/index.ts（PG 版）：入队按 dedupe_key 去重、
 * 领取租约、心跳续租、失败退避与过期回收。区别只在 SQLite 没有
 * `FOR UPDATE SKIP LOCKED`，领取改为 `BEGIN IMMEDIATE` 串行化写入者。
 *
 * 时间统一以毫秒整数落库；drizzle 的 timestamp_ms 列在读取时还原为 Date。
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { SqliteDatabase } from "./client.js";
import { analysisTasks, taskAttempts, taskEvents } from "./schema.js";

const taskCreatedEventType = "task.created" as const;
const taskLeasedEventType = "task.leased" as const;
const taskHeartbeatEventType = "task.heartbeat" as const;
const taskCompletedEventType = "task.completed" as const;
const taskRetryScheduledEventType = "task.retry_scheduled" as const;
const taskLeaseRecoveredEventType = "task.lease_recovered" as const;
const taskFailedEventType = "task.failed" as const;

const activeStatuses = ["leased", "running", "publishing"] as const;

export type SqliteAnalysisTask = typeof analysisTasks.$inferSelect;
export type SqliteTaskAttempt = typeof taskAttempts.$inferSelect;
export type SqliteTaskEvent = typeof taskEvents.$inferSelect;

export type EnqueueTaskInput = {
  taskType: string;
  repositoryId?: string | null;
  subjectNumber?: number | null;
  subjectRevision: string;
  policyVersion: string;
  dedupeKey: string;
  priority?: number;
  payload: unknown;
  maxAttempts?: number;
  now?: Date | number;
};

export type EnqueueTaskResult = {
  outcome: "created" | "duplicate";
  /** 便于调用方直接拿到任务 id；与 `task.id` 相同。 */
  id: string;
  task: SqliteAnalysisTask;
};

export type ClaimedTask = SqliteAnalysisTask & {
  attemptId: string;
  attemptNumber: number;
  leaseOwner: string;
  leaseExpiresAt: Date;
  heartbeatAt: Date;
};

/** 失败原因：字符串视为错误分类；对象可附带截断后的排查消息。 */
export type TaskFailure = string | { category: string; message?: string };

export type FailTaskResult = {
  status: "retry_wait" | "failed";
  nextAttemptAt: Date | null;
};

/** 提交失败时的可选策略。 */
export type FailTaskOptions = {
  /**
   * 忽略 max_attempts：失败后仍回到 retry_wait，并顺延 max_attempts。
   * 用于模型网关连不上的瞬时故障——连接恢复前持续重试，不判永久失败。
   */
  ignoreAttemptLimit?: boolean;
};

export type EventCursor = { at: Date | number | string; id: string };

export type ListEventsInput = {
  after?: string | EventCursor;
  limit?: number;
};

export type ListEventsResult = {
  events: SqliteTaskEvent[];
  nextCursor: string | null;
  hasMore: boolean;
};

export type SqliteTaskStore = {
  enqueue(input: EnqueueTaskInput): Promise<EnqueueTaskResult>;
  claimNext(
    workerId: string,
    leaseMs: number,
    now?: Date | number,
  ): Promise<ClaimedTask | null>;
  heartbeat(
    taskId: string,
    workerId: string,
    leaseMs: number,
    now?: Date | number,
  ): Promise<boolean>;
  complete(
    taskId: string,
    workerId: string,
    now?: Date | number,
  ): Promise<boolean>;
  fail(
    taskId: string,
    workerId: string,
    error: TaskFailure,
    retryable: boolean,
    backoffMs: number,
    now?: Date | number,
    options?: FailTaskOptions,
  ): Promise<FailTaskResult | null>;
  reclaimExpired(now?: Date | number): Promise<number>;
  appendEvent(
    taskId: string,
    eventType: string,
    payload: unknown,
    now?: Date | number,
  ): Promise<SqliteTaskEvent>;
  listEvents(input?: ListEventsInput): Promise<ListEventsResult>;
};

export function encodeEventCursor(cursor: { at: Date; id: string }): string {
  return Buffer.from(
    JSON.stringify({ at: cursor.at.toISOString(), id: cursor.id }),
    "utf8",
  ).toString("base64url");
}

export function decodeEventCursor(
  raw: string,
): { at: Date; id: string } | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.at !== "string" || typeof record.id !== "string") {
    return null;
  }
  const at = new Date(record.at);
  if (!Number.isFinite(at.getTime())) return null;
  return { at, id: record.id };
}

function toMillis(value: Date | number | undefined): number {
  if (value === undefined) return Date.now();
  const millis = value instanceof Date ? value.getTime() : value;
  if (!Number.isSafeInteger(millis)) {
    throw new RangeError("now must be a valid millisecond timestamp");
  }
  return millis;
}

function assertWorkerId(workerId: string): void {
  if (!workerId.trim()) throw new TypeError("workerId must not be empty");
}

function assertLease(leaseMs: number): void {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new RangeError("leaseMs must be a positive safe integer");
  }
}

function normalizeFailure(failure: TaskFailure): {
  category: string;
  message?: string;
} {
  return typeof failure === "string" ? { category: failure } : failure;
}

function resolveCursor(
  after: string | EventCursor | undefined,
): { at: Date; id: string } | undefined {
  if (after === undefined) return undefined;
  if (typeof after === "string") {
    const decoded = decodeEventCursor(after);
    if (!decoded) throw new RangeError("invalid event cursor");
    return decoded;
  }
  const at = after.at instanceof Date ? after.at : new Date(after.at);
  if (!Number.isFinite(at.getTime()) || typeof after.id !== "string") {
    throw new RangeError("invalid event cursor");
  }
  return { at, id: after.id };
}

/**
 * SQLite 没有行级锁；`BEGIN IMMEDIATE` 让写事务在开始时就拿到写锁，
 * 后面“选最早任务 → 置为 leased”不会被另一个 worker 穿插。
 */
async function withImmediate<T>(
  db: SqliteDatabase,
  run: () => Promise<T>,
): Promise<T> {
  await db.run(sql.raw("BEGIN IMMEDIATE"));
  try {
    const result = await run();
    await db.run(sql.raw("COMMIT"));
    return result;
  } catch (error) {
    try {
      await db.run(sql.raw("ROLLBACK"));
    } catch {
      // 事务可能已被 SQLite 自动回滚，保留原始异常。
    }
    throw error;
  }
}

async function insertEvent(
  db: SqliteDatabase,
  taskId: string,
  eventType: string,
  payload: unknown,
  nowMs: number,
): Promise<SqliteTaskEvent> {
  const [event] = await db
    .insert(taskEvents)
    .values({
      id: randomUUID(),
      taskId,
      eventType,
      data: payload,
      createdAt: new Date(nowMs),
    })
    .returning();
  if (!event) throw new Error("task event insert returned no row");
  return event;
}

export function createSqliteTaskStore(db: SqliteDatabase): SqliteTaskStore {
  return {
    async enqueue(input) {
      const nowMs = toMillis(input.now);
      return withImmediate(db, async () => {
        const [inserted] = await db
          .insert(analysisTasks)
          .values({
            id: randomUUID(),
            taskType: input.taskType,
            repositoryId: input.repositoryId ?? null,
            subjectNumber: input.subjectNumber ?? null,
            subjectRevision: input.subjectRevision,
            policyVersion: input.policyVersion,
            dedupeKey: input.dedupeKey,
            status: "queued",
            priority: input.priority ?? 0,
            payload: input.payload,
            maxAttempts: input.maxAttempts ?? 3,
            nextAttemptAt: new Date(nowMs),
            createdAt: new Date(nowMs),
            updatedAt: new Date(nowMs),
          })
          .onConflictDoNothing({ target: analysisTasks.dedupeKey })
          .returning();

        if (inserted) {
          await insertEvent(
            db,
            inserted.id,
            taskCreatedEventType,
            {
              taskId: inserted.id,
              taskType: inserted.taskType,
              dedupeKey: inserted.dedupeKey,
              status: inserted.status,
            },
            nowMs,
          );
          return { outcome: "created", id: inserted.id, task: inserted };
        }

        const [existing] = await db
          .select()
          .from(analysisTasks)
          .where(eq(analysisTasks.dedupeKey, input.dedupeKey))
          .limit(1);
        if (!existing) {
          throw new Error("task disappeared after dedupe conflict");
        }
        return { outcome: "duplicate", id: existing.id, task: existing };
      });
    },

    async claimNext(workerId, leaseMs, now) {
      assertWorkerId(workerId);
      assertLease(leaseMs);
      const nowMs = toMillis(now);
      const expiresAtMs = nowMs + leaseMs;

      return withImmediate(db, async () => {
        const candidates = await db.all<[string]>(sql`
          select id
          from analysis_tasks
          where status in ('queued', 'retry_wait')
            and next_attempt_at <= ${nowMs}
            and attempt_count < max_attempts
          order by priority desc, next_attempt_at asc, created_at asc, id asc
          limit 1
        `);
        const taskId = candidates[0]?.[0];
        if (!taskId) return null;

        await db.run(sql`
          update analysis_tasks
          set status = 'leased',
              lease_owner = ${workerId},
              lease_expires_at = ${expiresAtMs},
              heartbeat_at = ${nowMs},
              attempt_count = attempt_count + 1,
              updated_at = ${nowMs}
          where id = ${taskId}
        `);

        const [task] = await db
          .select()
          .from(analysisTasks)
          .where(eq(analysisTasks.id, taskId))
          .limit(1);
        if (!task) throw new Error("claimed task not found");

        const attemptId = randomUUID();
        await db.insert(taskAttempts).values({
          id: attemptId,
          taskId,
          attemptNumber: task.attemptCount,
          workerId,
          startedAt: new Date(nowMs),
        });
        await insertEvent(
          db,
          taskId,
          taskLeasedEventType,
          {
            taskId,
            workerId,
            attemptNumber: task.attemptCount,
            leaseExpiresAt: new Date(expiresAtMs).toISOString(),
          },
          nowMs,
        );

        return {
          ...task,
          attemptId,
          attemptNumber: task.attemptCount,
          leaseOwner: workerId,
          leaseExpiresAt: new Date(expiresAtMs),
          heartbeatAt: new Date(nowMs),
        };
      });
    },

    async heartbeat(taskId, workerId, leaseMs, now) {
      assertWorkerId(workerId);
      assertLease(leaseMs);
      const nowMs = toMillis(now);
      const expiresAtMs = nowMs + leaseMs;

      return withImmediate(db, async () => {
        const updated = await db
          .update(analysisTasks)
          .set({
            leaseExpiresAt: new Date(expiresAtMs),
            heartbeatAt: new Date(nowMs),
            updatedAt: new Date(nowMs),
          })
          .where(
            and(
              eq(analysisTasks.id, taskId),
              eq(analysisTasks.leaseOwner, workerId),
              inArray(analysisTasks.status, [...activeStatuses]),
              gt(analysisTasks.leaseExpiresAt, new Date(nowMs)),
            ),
          )
          .returning({ id: analysisTasks.id });
        if (updated.length === 0) return false;

        await insertEvent(
          db,
          taskId,
          taskHeartbeatEventType,
          {
            taskId,
            workerId,
            leaseExpiresAt: new Date(expiresAtMs).toISOString(),
          },
          nowMs,
        );
        return true;
      });
    },

    async complete(taskId, workerId, now) {
      assertWorkerId(workerId);
      const nowMs = toMillis(now);

      return withImmediate(db, async () => {
        const updated = await db
          .update(analysisTasks)
          .set({
            status: "completed",
            leaseOwner: null,
            leaseExpiresAt: null,
            heartbeatAt: null,
            lastErrorCategory: null,
            updatedAt: new Date(nowMs),
          })
          .where(
            and(
              eq(analysisTasks.id, taskId),
              eq(analysisTasks.leaseOwner, workerId),
              inArray(analysisTasks.status, [...activeStatuses]),
            ),
          )
          .returning({ id: analysisTasks.id });
        if (updated.length === 0) return false;

        await db
          .update(taskAttempts)
          .set({ finishedAt: new Date(nowMs) })
          .where(
            and(
              eq(taskAttempts.taskId, taskId),
              eq(taskAttempts.workerId, workerId),
              isNull(taskAttempts.finishedAt),
            ),
          );
        await insertEvent(
          db,
          taskId,
          taskCompletedEventType,
          { taskId, workerId },
          nowMs,
        );
        return true;
      });
    },

    async fail(taskId, workerId, error, retryable, backoffMs, now, options) {
      assertWorkerId(workerId);
      if (!Number.isSafeInteger(backoffMs) || backoffMs < 0) {
        throw new RangeError("backoffMs must be a nonnegative safe integer");
      }
      const failure = normalizeFailure(error);
      const nowMs = toMillis(now);

      return withImmediate(db, async () => {
        const [task] = await db
          .select({
            attemptCount: analysisTasks.attemptCount,
            maxAttempts: analysisTasks.maxAttempts,
          })
          .from(analysisTasks)
          .where(
            and(
              eq(analysisTasks.id, taskId),
              eq(analysisTasks.leaseOwner, workerId),
              inArray(analysisTasks.status, [...activeStatuses]),
              gt(analysisTasks.leaseExpiresAt, new Date(nowMs)),
            ),
          )
          .limit(1);
        if (!task) return null;

        // 显式失败与崩溃回收一致：次数用尽后不再重排，直接落 failed。
        // ignoreAttemptLimit 用于模型连接类瞬时故障：不消耗重试预算，并把
        // max_attempts 顺延到本次次数之后，claimNext 才能继续领到它。
        const ignoreAttemptLimit = options?.ignoreAttemptLimit === true;
        const exhausted =
          !retryable ||
          (!ignoreAttemptLimit && task.attemptCount >= task.maxAttempts);
        const nextAttemptAt = exhausted ? null : new Date(nowMs + backoffMs);

        await db
          .update(analysisTasks)
          .set({
            status: exhausted ? "failed" : "retry_wait",
            leaseOwner: null,
            leaseExpiresAt: null,
            heartbeatAt: null,
            lastErrorCategory: failure.category,
            updatedAt: new Date(nowMs),
            ...(ignoreAttemptLimit && !exhausted
              ? { maxAttempts: task.attemptCount + 1 }
              : {}),
            ...(nextAttemptAt ? { nextAttemptAt } : {}),
          })
          .where(eq(analysisTasks.id, taskId));

        await db
          .update(taskAttempts)
          .set({
            finishedAt: new Date(nowMs),
            errorCategory: failure.category,
          })
          .where(
            and(
              eq(taskAttempts.taskId, taskId),
              eq(taskAttempts.workerId, workerId),
              isNull(taskAttempts.finishedAt),
            ),
          );

        await insertEvent(
          db,
          taskId,
          exhausted ? taskFailedEventType : taskRetryScheduledEventType,
          {
            taskId,
            workerId,
            errorCategory: failure.category,
            attemptNumber: task.attemptCount,
            ...(failure.message
              ? { errorMessage: failure.message.slice(0, 500) }
              : {}),
            ...(nextAttemptAt
              ? { nextAttemptAt: nextAttemptAt.toISOString() }
              : {}),
          },
          nowMs,
        );

        return {
          status: exhausted ? "failed" : "retry_wait",
          nextAttemptAt,
        };
      });
    },

    async reclaimExpired(now) {
      const nowMs = toMillis(now);

      return withImmediate(db, async () => {
        const expired = await db
          .select()
          .from(analysisTasks)
          .where(
            and(
              inArray(analysisTasks.status, [...activeStatuses]),
              lte(analysisTasks.leaseExpiresAt, new Date(nowMs)),
            ),
          );

        for (const task of expired) {
          const exhausted = task.attemptCount >= task.maxAttempts;
          await db
            .update(analysisTasks)
            .set({
              status: exhausted ? "failed" : "retry_wait",
              leaseOwner: null,
              leaseExpiresAt: null,
              heartbeatAt: null,
              ...(exhausted
                ? { lastErrorCategory: "lease_expired" }
                : { nextAttemptAt: new Date(nowMs) }),
              updatedAt: new Date(nowMs),
            })
            .where(eq(analysisTasks.id, task.id));

          await db
            .update(taskAttempts)
            .set({
              finishedAt: new Date(nowMs),
              errorCategory: "lease_expired",
            })
            .where(
              and(
                eq(taskAttempts.taskId, task.id),
                isNull(taskAttempts.finishedAt),
              ),
            );

          await insertEvent(
            db,
            task.id,
            exhausted ? taskFailedEventType : taskLeaseRecoveredEventType,
            {
              taskId: task.id,
              recoveredAt: new Date(nowMs).toISOString(),
              ...(exhausted
                ? {
                    errorCategory: "lease_expired",
                    attemptNumber: task.attemptCount,
                  }
                : {}),
            },
            nowMs,
          );
        }

        return expired.length;
      });
    },

    async appendEvent(taskId, eventType, payload, now) {
      const nowMs = toMillis(now);
      return withImmediate(db, () =>
        insertEvent(db, taskId, eventType, payload, nowMs),
      );
    },

    async listEvents(input) {
      const limit = input?.limit ?? 100;
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        throw new RangeError("limit must be an integer between 1 and 500");
      }
      const cursor = resolveCursor(input?.after);

      const rows = await db
        .select()
        .from(taskEvents)
        .where(
          cursor
            ? or(
                gt(taskEvents.createdAt, cursor.at),
                and(
                  eq(taskEvents.createdAt, cursor.at),
                  gt(taskEvents.id, cursor.id),
                ),
              )
            : undefined,
        )
        .orderBy(asc(taskEvents.createdAt), asc(taskEvents.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        events: page,
        nextCursor: last
          ? encodeEventCursor({ at: last.createdAt, id: last.id })
          : null,
        hasMore,
      };
    },
  };
}
