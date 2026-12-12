/**
 * 仓库管理：列表、按 fullName 添加、扫描启用开关。
 *
 * 响应尽可能对齐 `apps/api/src/commands/repositories.ts` 的 GET /repositories
 * （{ githubConfigured, items }），并额外附带每个仓库的扫描配置摘要。
 *
 * server 模式的仓库来自 GitHub App 安装同步，没有 POST/PATCH 路由；本地模式
 * 没有安装流程，因此：
 * - POST /repositories 用 fullName 直接建仓（等价 ensureRepository）；
 * - PATCH /repositories/:id {enabled} 等价于「该仓库的 scan_configs.enabled」，
 *   与 commands/scans.ts 中按 repositoryId 更新扫描配置的语义一致。
 */
import { asc, count, isNotNull } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import {
  analysisTasks,
  repositories,
  scanConfigs,
  subjectResults,
} from "@apertureprism/database/sqlite/schema";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import {
  ensureRepository,
  findRepositoryById,
  findRepositoryByFullName,
  splitRepositoryFullName,
} from "./local-store.js";
import { readGithubPat } from "./model-runtime.js";

export type RepositoryScanSummary = {
  enabled: boolean;
  intervalMinutes: number;
  maxIssues: number;
  maxPrs: number;
  autoAnalyzeIssues: boolean;
  autoAnalyzePrs: boolean;
  createTrackingIssues: boolean;
  updatedAt: Date | null;
};

/** 与 packages/database/sqlite/schema.ts 的 scan_configs 默认值保持一致。 */
const DEFAULT_SCAN_SUMMARY: RepositoryScanSummary = {
  enabled: true,
  intervalMinutes: 1440,
  maxIssues: 50,
  maxPrs: 20,
  autoAnalyzeIssues: true,
  autoAnalyzePrs: true,
  createTrackingIssues: false,
  updatedAt: null,
};

function scanSummaryOf(
  row: typeof scanConfigs.$inferSelect | undefined,
): RepositoryScanSummary {
  if (!row) return { ...DEFAULT_SCAN_SUMMARY };
  return {
    enabled: row.enabled,
    intervalMinutes: row.intervalMinutes,
    maxIssues: row.maxIssues,
    maxPrs: row.maxPrs,
    autoAnalyzeIssues: row.autoAnalyzeIssues,
    autoAnalyzePrs: row.autoAnalyzePrs,
    createTrackingIssues: row.createTrackingIssues,
    updatedAt: row.updatedAt,
  };
}

/** GET /repositories —— 按 fullName 合并重复仓库，附带任务/结果计数与扫描摘要。 */
export async function listRepositoriesOverview(
  db: SqliteDatabase,
  env?: NodeJS.ProcessEnv,
): Promise<{
  githubConfigured: boolean;
  items: {
    id: string;
    owner: string;
    name: string;
    fullName: string;
    taskCount: number;
    resultCount: number;
    createdAt: Date;
    scan: RepositoryScanSummary;
  }[];
}> {
  const [repoRows, taskRows, resultRows, scanRows] = await Promise.all([
    db
      .select({
        id: repositories.id,
        owner: repositories.owner,
        name: repositories.name,
        createdAt: repositories.createdAt,
      })
      .from(repositories)
      .orderBy(asc(repositories.name)),
    db
      .select({ repositoryId: analysisTasks.repositoryId, total: count() })
      .from(analysisTasks)
      .where(isNotNull(analysisTasks.repositoryId))
      .groupBy(analysisTasks.repositoryId),
    db
      .select({
        repositoryFullName: subjectResults.repositoryFullName,
        total: count(),
      })
      .from(subjectResults)
      .groupBy(subjectResults.repositoryFullName),
    db.select().from(scanConfigs),
  ]);
  const taskByRepo = new Map(
    taskRows.map((row) => [row.repositoryId, Number(row.total)]),
  );
  const resultByName = new Map(
    resultRows.map((row) => [row.repositoryFullName, Number(row.total)]),
  );
  const scanById = new Map(scanRows.map((row) => [row.repositoryId, row]));

  const byName = new Map<
    string,
    {
      id: string;
      owner: string;
      taskCount: number;
      resultCount: number;
      createdAt: Date;
    }
  >();
  for (const repo of repoRows) {
    const fullName = `${repo.owner}/${repo.name}`;
    const existing = byName.get(fullName);
    const taskCount = taskByRepo.get(repo.id) ?? 0;
    const resultCount = resultByName.get(fullName) ?? 0;
    if (!existing) {
      byName.set(fullName, {
        id: repo.id,
        owner: repo.owner,
        taskCount,
        resultCount,
        createdAt: repo.createdAt,
      });
    } else {
      existing.taskCount += taskCount;
      existing.resultCount = Math.max(existing.resultCount, resultCount);
    }
  }

  return {
    githubConfigured: (await readGithubPat(db, env)) !== null,
    items: [...byName.entries()].map(([fullName, info]) => ({
      id: info.id,
      owner: info.owner,
      name: fullName.split("/")[1] ?? fullName,
      fullName,
      taskCount: info.taskCount,
      resultCount: info.resultCount,
      createdAt: info.createdAt,
      scan: scanSummaryOf(scanById.get(info.id)),
    })),
  };
}

/** POST /repositories { fullName, enabled? } —— 新建/复用仓库并写入扫描启用状态。 */
export async function addRepository(
  db: SqliteDatabase,
  body: Record<string, unknown>,
  actor = "local",
): Promise<{
  status: "ok";
  created: boolean;
  repository: {
    id: string;
    owner: string;
    name: string;
    fullName: string;
    scanEnabled: boolean;
  };
}> {
  const fullName =
    typeof body.fullName === "string" ? body.fullName.trim() : "";
  const identity = splitRepositoryFullName(fullName);
  if (!identity) {
    throw new LocalApiError(400, "fullName must be owner/repo");
  }
  const enabled =
    typeof body.enabled === "boolean" ? body.enabled : true;

  const existing = await findRepositoryByFullName(db, fullName);
  const repository = existing ?? (await ensureRepository(db, fullName));
  if (!repository) {
    throw new LocalApiError(400, "fullName must be owner/repo");
  }
  await upsertScanEnabled(db, repository.id, enabled);
  await recordAudit(db, {
    actor,
    action: "repository.add",
    target: `${repository.owner}/${repository.name}`,
    detail: { created: existing === null, scanEnabled: enabled },
  });

  return {
    status: "ok",
    created: existing === null,
    repository: {
      id: repository.id,
      owner: repository.owner,
      name: repository.name,
      fullName: `${repository.owner}/${repository.name}`,
      scanEnabled: enabled,
    },
  };
}

/** PATCH /repositories/:id { enabled } —— 只切换该仓库的扫描开关。 */
export async function setRepositoryEnabled(
  db: SqliteDatabase,
  repositoryId: string,
  body: Record<string, unknown>,
  actor = "local",
): Promise<{ status: "ok"; repositoryId: string; enabled: boolean }> {
  if (typeof body.enabled !== "boolean") {
    throw new LocalApiError(400, "invalid_enabled");
  }
  const repository = await findRepositoryById(db, repositoryId);
  if (!repository) {
    throw new LocalApiError(404, "repository_not_found");
  }
  await upsertScanEnabled(db, repository.id, body.enabled);
  await recordAudit(db, {
    actor,
    action: "repository.update",
    target: `${repository.owner}/${repository.name}`,
    detail: { enabled: body.enabled },
  });
  return { status: "ok", repositoryId: repository.id, enabled: body.enabled };
}

async function upsertScanEnabled(
  db: SqliteDatabase,
  repositoryId: string,
  enabled: boolean,
): Promise<void> {
  const now = new Date();
  await db
    .insert(scanConfigs)
    .values({ repositoryId, enabled, updatedAt: now })
    .onConflictDoUpdate({
      target: scanConfigs.repositoryId,
      set: { enabled, updatedAt: now },
    });
}
