/**
 * 结果查询：镜像 `apps/api/src/commands/results.ts` 的响应形状。
 *
 * - GET /results?type=issue|pr[&limit][&offset] → { items, nextOffset? }
 * - GET /results/:type/:number → { items }
 *
 * 本地模式是单用户单库，没有仓库授权范围，因此不做 visibleRepoScope。
 * 额外支持 `?taskId=`：本地 APP 常按任务定位结果，形状保持一致。
 */
import { and, desc, eq } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { subjectResults } from "@apertureprism/database/sqlite/schema";
import { LocalApiError } from "./api-error.js";

const resultColumns = {
  subjectType: subjectResults.subjectType,
  subjectNumber: subjectResults.subjectNumber,
  repositoryFullName: subjectResults.repositoryFullName,
  revision: subjectResults.revision,
  result: subjectResults.result,
  published: subjectResults.published,
  createdAt: subjectResults.createdAt,
} as const;

const RESULTS_DEFAULT_LIMIT = 25;
const RESULTS_MAX_LIMIT = 100;
const SUBJECT_RESULT_LIMIT = 50;

function parseLimit(raw: string | null, fallback: number, max: number): number {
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

function parseSubjectType(raw: string | null): "issue" | "pr" {
  if (raw === "issue" || raw === "pr") return raw;
  throw new LocalApiError(400, "type=issue|pr required");
}

/** GET /results —— 列表（按类型，或按 taskId 精确定位）。 */
export async function listResults(
  db: SqliteDatabase,
  searchParams: URLSearchParams,
): Promise<{ items: unknown[]; nextOffset?: number }> {
  const taskId = searchParams.get("taskId")?.trim() ?? "";
  if (taskId.length > 0) {
    const items = await db
      .select(resultColumns)
      .from(subjectResults)
      .where(eq(subjectResults.taskId, taskId))
      .orderBy(desc(subjectResults.createdAt))
      .limit(SUBJECT_RESULT_LIMIT);
    return { items };
  }

  const type = parseSubjectType(searchParams.get("type"));
  const limit = parseLimit(searchParams.get("limit"), RESULTS_DEFAULT_LIMIT, RESULTS_MAX_LIMIT);
  const offset = parseOffset(searchParams.get("offset"));
  const items = await db
    .select(resultColumns)
    .from(subjectResults)
    .where(eq(subjectResults.subjectType, type))
    .orderBy(desc(subjectResults.createdAt), desc(subjectResults.id))
    .limit(limit)
    .offset(offset);
  return items.length === limit
    ? { items, nextOffset: offset + limit }
    : { items };
}

/** GET /results/:type/:number —— 同一主体的全部版本，最新在前。 */
export async function listSubjectResults(
  db: SqliteDatabase,
  type: string,
  number: string,
): Promise<{ items: unknown[] }> {
  const subjectType = parseSubjectType(type);
  const subjectNumber = Number(number);
  if (!Number.isInteger(subjectNumber) || subjectNumber <= 0) {
    throw new LocalApiError(400, "invalid result path");
  }
  const items = await db
    .select(resultColumns)
    .from(subjectResults)
    .where(
      and(
        eq(subjectResults.subjectType, subjectType),
        eq(subjectResults.subjectNumber, subjectNumber),
      ),
    )
    .orderBy(desc(subjectResults.createdAt))
    .limit(SUBJECT_RESULT_LIMIT);
  return { items };
}
