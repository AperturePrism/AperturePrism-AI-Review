/**
 * 任务与结果的写操作：取消、重新排队、删除结果。
 * 只处理已校验的输入；每次变更都留审计记录。
 */
import { and, eq, inArray } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { analysisTasks, subjectResults } from "@apertureprism/database/sqlite/schema";
import { recordAudit } from "./audit-api.js";
import { LocalTaskRequestError } from "./tasks-api.js";

const MAX_BATCH = 200;
/** 尚未开始执行的任务才允许取消；正在运行或发布的交给 worker 自己收尾。 */
const CANCELABLE = ["queued", "leased", "retry_wait"] as const;
const RERUNNABLE = ["failed", "canceled"] as const;

function readTaskIds(body: Record<string, unknown>): string[] {
  const ids = body.taskIds;
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.length > MAX_BATCH ||
    ids.some((id) => typeof id !== "string" || id === "")
  ) {
    throw new LocalTaskRequestError(400, "invalid_task_ids");
  }
  return [...new Set(ids as string[])];
}

export async function cancelTasks(
  db: SqliteDatabase,
  body: Record<string, unknown>,
  actor: string,
): Promise<{ status: "ok"; canceled: number; skipped: number }> {
  const ids = readTaskIds(body);
  const updated = await db
    .update(analysisTasks)
    .set({ status: "canceled", leaseOwner: null, updatedAt: new Date() })
    .where(
      and(inArray(analysisTasks.id, ids), inArray(analysisTasks.status, [...CANCELABLE])),
    )
    .returning({ id: analysisTasks.id });
  await recordAudit(db, {
    actor,
    action: "task.cancel",
    detail: { requested: ids.length, canceled: updated.length },
  });
  return { status: "ok", canceled: updated.length, skipped: ids.length - updated.length };
}

export async function rerunTasks(
  db: SqliteDatabase,
  body: Record<string, unknown>,
  actor: string,
): Promise<{ status: "ok"; rerun: number; skipped: number }> {
  const ids = readTaskIds(body);
  const now = new Date();
  const updated = await db
    .update(analysisTasks)
    .set({
      status: "queued",
      attemptCount: 0,
      leaseOwner: null,
      lastErrorCategory: null,
      nextAttemptAt: now,
      updatedAt: now,
    })
    .where(
      and(inArray(analysisTasks.id, ids), inArray(analysisTasks.status, [...RERUNNABLE])),
    )
    .returning({ id: analysisTasks.id });
  await recordAudit(db, {
    actor,
    action: "task.rerun",
    detail: { requested: ids.length, rerun: updated.length },
  });
  return { status: "ok", rerun: updated.length, skipped: ids.length - updated.length };
}

export async function deleteResults(
  db: SqliteDatabase,
  body: Record<string, unknown>,
  actor: string,
): Promise<{ status: "ok"; deleted: number; notFound: number }> {
  const items = body.items;
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH) {
    throw new LocalTaskRequestError(400, "invalid_items");
  }
  let deleted = 0;
  for (const raw of items) {
    const item = (raw ?? {}) as Record<string, unknown>;
    if (
      (item.subjectType !== "issue" && item.subjectType !== "pr") ||
      typeof item.subjectNumber !== "number" ||
      typeof item.repositoryFullName !== "string" ||
      typeof item.revision !== "string"
    ) {
      throw new LocalTaskRequestError(400, "invalid_items");
    }
    const removed = await db
      .delete(subjectResults)
      .where(
        and(
          eq(subjectResults.subjectType, item.subjectType),
          eq(subjectResults.subjectNumber, item.subjectNumber),
          eq(subjectResults.repositoryFullName, item.repositoryFullName),
          eq(subjectResults.revision, item.revision),
        ),
      )
      .returning({ id: subjectResults.id });
    deleted += removed.length;
  }
  await recordAudit(db, {
    actor,
    action: "result.delete",
    detail: { requested: items.length, deleted },
  });
  return { status: "ok", deleted, notFound: items.length - deleted };
}
