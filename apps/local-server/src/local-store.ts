/**
 * local-server 对 SQLite 的业务数据访问。
 *
 * 任务队列复用 `createSqliteTaskStore`；这里只补本地模式需要的仓库、结果、
 * 外部发布书签、扫描配置和 issue 索引读写，避免 handler 里散落 Drizzle 查询。
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import {
  analysisTasks,
  externalPublications,
  issueDocuments,
  modelRolePolicies,
  providerAccounts,
  repositories,
  repositorySettings,
  scanConfigs,
  scanRuns,
  subjectResults,
  systemSettings,
  taskAttempts,
  taskEvents,
} from "@apertureprism/database/sqlite/schema";

export type LocalRepository = typeof repositories.$inferSelect;
export type LocalTask = typeof analysisTasks.$inferSelect;

/** 从 owner/repo 拆出身份；不合法时返回 null。 */
export function splitRepositoryFullName(
  fullName: string,
): { owner: string; name: string } | null {
  const trimmed = fullName.trim();
  const separator = trimmed.indexOf("/");
  if (separator <= 0 || separator === trimmed.length - 1) return null;
  return {
    owner: trimmed.slice(0, separator),
    name: trimmed.slice(separator + 1),
  };
}

export async function findRepositoryByFullName(
  db: SqliteDatabase,
  fullName: string,
): Promise<LocalRepository | null> {
  const identity = splitRepositoryFullName(fullName);
  if (!identity) return null;
  const [row] = await db
    .select()
    .from(repositories)
    .where(
      and(
        // GitHub 的仓库地址不区分大小写，按小写比较才能找到最初登记的那一行。
        sql`lower(${repositories.owner}) = ${identity.owner.toLowerCase()}`,
        sql`lower(${repositories.name}) = ${identity.name.toLowerCase()}`,
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function findRepositoryById(
  db: SqliteDatabase,
  id: string,
): Promise<LocalRepository | null> {
  const [row] = await db
    .select()
    .from(repositories)
    .where(eq(repositories.id, id))
    .limit(1);
  return row ?? null;
}

/**
 * 手动触发时允许用户输入一个尚未入库的仓库；本地 PAT 模式没有安装流程，
 * 因此按需创建一条仓库记录（githubId 用 local: 前缀占位，避免与真实 ID 冲突）。
 */
export async function ensureRepository(
  db: SqliteDatabase,
  fullName: string,
): Promise<LocalRepository | null> {
  const identity = splitRepositoryFullName(fullName);
  if (!identity) return null;
  const existing = await findRepositoryByFullName(db, fullName);
  if (existing) return existing;

  const id = randomUUID();
  const now = new Date();
  await db
    .insert(repositories)
    .values({
      id,
      githubId: `local:${fullName.toLowerCase()}`,
      owner: identity.owner,
      name: identity.name,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();
  return findRepositoryByFullName(db, fullName);
}

export type TaskSummary = {
  id: string;
  taskType: string;
  repositoryId: string | null;
  subjectNumber: number | null;
  subjectRevision: string;
  policyVersion: string;
  status: string;
  priority: number;
  attemptCount: number;
  maxAttempts: number;
  lastErrorCategory: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const taskSummaryColumns = {
  id: analysisTasks.id,
  taskType: analysisTasks.taskType,
  repositoryId: analysisTasks.repositoryId,
  subjectNumber: analysisTasks.subjectNumber,
  subjectRevision: analysisTasks.subjectRevision,
  policyVersion: analysisTasks.policyVersion,
  status: analysisTasks.status,
  priority: analysisTasks.priority,
  attemptCount: analysisTasks.attemptCount,
  maxAttempts: analysisTasks.maxAttempts,
  lastErrorCategory: analysisTasks.lastErrorCategory,
  createdAt: analysisTasks.createdAt,
  updatedAt: analysisTasks.updatedAt,
} as const;

export async function listTaskSummaries(
  db: SqliteDatabase,
  input: { statuses?: readonly string[]; limit: number; offset: number },
): Promise<TaskSummary[]> {
  const rows = await db
    .select(taskSummaryColumns)
    .from(analysisTasks)
    .where(
      input.statuses && input.statuses.length > 0
        ? inArray(analysisTasks.status, [...input.statuses] as LocalTask["status"][])
        : undefined,
    )
    .orderBy(desc(analysisTasks.createdAt), desc(analysisTasks.id))
    .limit(input.limit)
    .offset(input.offset);
  return rows as TaskSummary[];
}

export async function getTask(
  db: SqliteDatabase,
  taskId: string,
): Promise<LocalTask | null> {
  const [row] = await db
    .select()
    .from(analysisTasks)
    .where(eq(analysisTasks.id, taskId))
    .limit(1);
  return row ?? null;
}

export async function getTaskTimeline(db: SqliteDatabase, taskId: string) {
  return db
    .select({
      eventType: taskEvents.eventType,
      data: taskEvents.data,
      createdAt: taskEvents.createdAt,
    })
    .from(taskEvents)
    .where(eq(taskEvents.taskId, taskId))
    .orderBy(asc(taskEvents.createdAt))
    .limit(200);
}

export async function getTaskAttempts(db: SqliteDatabase, taskId: string) {
  return db
    .select({
      attemptNumber: taskAttempts.attemptNumber,
      workerId: taskAttempts.workerId,
      startedAt: taskAttempts.startedAt,
      finishedAt: taskAttempts.finishedAt,
      errorCategory: taskAttempts.errorCategory,
    })
    .from(taskAttempts)
    .where(eq(taskAttempts.taskId, taskId))
    .orderBy(asc(taskAttempts.attemptNumber));
}

export async function getTaskPublications(db: SqliteDatabase, taskId: string) {
  return db
    .select({
      channel: externalPublications.channel,
      externalObjectId: externalPublications.externalObjectId,
      createdAt: externalPublications.createdAt,
    })
    .from(externalPublications)
    .where(eq(externalPublications.taskId, taskId))
    .orderBy(asc(externalPublications.createdAt));
}

export async function findSubjectResult(db: SqliteDatabase, taskId: string) {
  const [row] = await db
    .select()
    .from(subjectResults)
    .where(eq(subjectResults.taskId, taskId))
    .limit(1);
  return row ?? null;
}

/** 每个任务只保留一条结果；重试时覆盖旧结果。 */
export async function upsertSubjectResult(
  db: SqliteDatabase,
  input: {
    taskId: string;
    subjectType: "issue" | "pr";
    subjectNumber: number;
    repositoryFullName: string;
    revision: string;
    result: unknown;
    published: boolean;
    id?: string;
  },
): Promise<void> {
  const now = new Date();
  const values = {
    id: input.id ?? randomUUID(),
    taskId: input.taskId,
    subjectType: input.subjectType,
    subjectNumber: input.subjectNumber,
    repositoryFullName: input.repositoryFullName,
    revision: input.revision,
    result: input.result,
    published: input.published,
    createdAt: now,
    updatedAt: now,
  };
  await db
    .insert(subjectResults)
    .values(values)
    .onConflictDoUpdate({
      target: subjectResults.taskId,
      set: {
        subjectType: values.subjectType,
        subjectNumber: values.subjectNumber,
        repositoryFullName: values.repositoryFullName,
        revision: values.revision,
        result: values.result,
        published: values.published,
        updatedAt: now,
      },
    });
}

export async function findPublicationExternalId(
  db: SqliteDatabase,
  idempotencyKey: string,
): Promise<string | null> {
  const [row] = await db
    .select({ externalObjectId: externalPublications.externalObjectId })
    .from(externalPublications)
    .where(eq(externalPublications.idempotencyKey, idempotencyKey))
    .limit(1);
  return row?.externalObjectId ?? null;
}

export async function recordPublication(
  db: SqliteDatabase,
  input: {
    taskId: string;
    idempotencyKey: string;
    externalObjectId: string;
    channel: string;
  },
): Promise<void> {
  const now = new Date();
  await db
    .insert(externalPublications)
    .values({
      id: randomUUID(),
      taskId: input.taskId,
      idempotencyKey: input.idempotencyKey,
      externalObjectId: input.externalObjectId,
      channel: input.channel,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: externalPublications.idempotencyKey });
}

export async function touchPublication(
  db: SqliteDatabase,
  idempotencyKey: string,
): Promise<void> {
  await db
    .update(externalPublications)
    .set({ updatedAt: new Date() })
    .where(eq(externalPublications.idempotencyKey, idempotencyKey));
}

export type LatestModelPolicy = {
  role: string;
  version: string;
  candidates: unknown;
};

export async function findLatestModelPolicy(
  db: SqliteDatabase,
  role: string,
): Promise<LatestModelPolicy | null> {
  const [row] = await db
    .select({
      role: modelRolePolicies.role,
      version: modelRolePolicies.version,
      candidates: modelRolePolicies.candidates,
    })
    .from(modelRolePolicies)
    .where(eq(modelRolePolicies.role, role))
    .orderBy(desc(modelRolePolicies.createdAt))
    .limit(1);
  return row ?? null;
}

export async function findProviderCredential(
  db: SqliteDatabase,
  provider: string,
  accountName: string,
): Promise<string | null> {
  const [row] = await db
    .select({ credential: providerAccounts.encryptedCredential })
    .from(providerAccounts)
    .where(
      and(
        eq(providerAccounts.provider, provider),
        eq(providerAccounts.name, accountName),
      ),
    )
    .limit(1);
  return row?.credential ?? null;
}

export async function getSetting(
  db: SqliteDatabase,
  key: string,
): Promise<string | null> {
  const [row] = await db
    .select({ value: systemSettings.value })
    .from(systemSettings)
    .where(eq(systemSettings.key, key))
    .limit(1);
  return row?.value ?? null;
}

export async function setSetting(
  db: SqliteDatabase,
  key: string,
  value: string,
): Promise<void> {
  await db
    .insert(systemSettings)
    .values({ key, value })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: { value, updatedAt: new Date() },
    });
}

export async function removeSetting(
  db: SqliteDatabase,
  key: string,
): Promise<void> {
  await db.delete(systemSettings).where(eq(systemSettings.key, key));
}

/** 一次读出若干全局设置；缺失的键不出现在 Map 里。 */
export async function listSettingValues(
  db: SqliteDatabase,
  keys: readonly string[],
): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const rows = await db
    .select({ key: systemSettings.key, value: systemSettings.value })
    .from(systemSettings)
    .where(inArray(systemSettings.key, [...keys]));
  return new Map(rows.map((row) => [row.key, row.value]));
}

/** 仓库级覆盖；本地自动合并优先使用这些值，缺失的键再回落到全局。 */
export async function getRepositorySettingValues(
  db: SqliteDatabase,
  repositoryId: string,
  keys: readonly string[],
): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const rows = await db
    .select({
      key: repositorySettings.key,
      value: repositorySettings.value,
    })
    .from(repositorySettings)
    .where(
      and(
        eq(repositorySettings.repositoryId, repositoryId),
        inArray(repositorySettings.key, [...keys]),
      ),
    );
  return new Map(rows.map((row) => [row.key, row.value]));
}

export async function listRepositories(
  db: SqliteDatabase,
): Promise<LocalRepository[]> {
  return db.select().from(repositories).orderBy(asc(repositories.createdAt));
}

export type ScanTarget = {
  repositoryId: string;
  owner: string;
  name: string;
  maxIssues: number;
  maxPrs: number;
  autoAnalyzeIssues: boolean;
  autoAnalyzePrs: boolean;
};

export async function listScanTargets(
  db: SqliteDatabase,
): Promise<ScanTarget[]> {
  const rows = await db
    .select({
      repositoryId: repositories.id,
      owner: repositories.owner,
      name: repositories.name,
      maxIssues: scanConfigs.maxIssues,
      maxPrs: scanConfigs.maxPrs,
      autoAnalyzeIssues: scanConfigs.autoAnalyzeIssues,
      autoAnalyzePrs: scanConfigs.autoAnalyzePrs,
    })
    .from(scanConfigs)
    .innerJoin(repositories, eq(scanConfigs.repositoryId, repositories.id))
    .where(eq(scanConfigs.enabled, true));
  return rows;
}

/** 某个仓库最近一次扫描的开始时间；从未扫描过返回 null。 */
export async function latestScanRunAt(
  db: SqliteDatabase,
  repositoryId: string,
): Promise<Date | null> {
  const [row] = await db
    .select({ startedAt: scanRuns.startedAt })
    .from(scanRuns)
    .where(eq(scanRuns.repositoryId, repositoryId))
    .orderBy(desc(scanRuns.startedAt))
    .limit(1);
  return row?.startedAt ?? null;
}

export async function startScanRun(
  db: SqliteDatabase,
  repositoryId: string,
): Promise<string> {
  const id = randomUUID();
  await db.insert(scanRuns).values({
    id,
    repositoryId,
    startedAt: new Date(),
    status: "running",
    trigger: "scheduled",
  });
  return id;
}

export async function finishScanRun(
  db: SqliteDatabase,
  id: string,
  input: {
    status: "completed" | "failed";
    scannedIssues: number;
    scannedPrs: number;
    createdIssueTasks: number;
    createdPrTasks: number;
    skipped: number;
    error?: string;
  },
): Promise<void> {
  await db
    .update(scanRuns)
    .set({
      finishedAt: new Date(),
      status: input.status,
      scannedIssues: input.scannedIssues,
      scannedPrs: input.scannedPrs,
      createdIssueTasks: input.createdIssueTasks,
      createdPrTasks: input.createdPrTasks,
      skipped: input.skipped,
      ...(input.error === undefined ? {} : { error: input.error.slice(0, 500) }),
    })
    .where(eq(scanRuns.id, id));
}

export type IssueDocumentInput = {
  repositoryId: string;
  issueNumber: number;
  title: string;
  body: string;
  versions: string[];
  errorCodes: string[];
  paths: string[];
  languages: string[];
  hasStackTrace: boolean;
  hasReproduction: boolean;
  contentHash: string;
  embedding: string | null;
};

export async function findIssueDocumentHash(
  db: SqliteDatabase,
  repositoryId: string,
  issueNumber: number,
): Promise<string | null> {
  const [row] = await db
    .select({ contentHash: issueDocuments.contentHash })
    .from(issueDocuments)
    .where(
      and(
        eq(issueDocuments.repositoryId, repositoryId),
        eq(issueDocuments.issueNumber, issueNumber),
      ),
    )
    .limit(1);
  return row?.contentHash ?? null;
}

export async function upsertIssueDocument(
  db: SqliteDatabase,
  input: IssueDocumentInput,
): Promise<void> {
  const now = new Date();
  await db
    .insert(issueDocuments)
    .values({
      id: randomUUID(),
      repositoryId: input.repositoryId,
      issueNumber: input.issueNumber,
      title: input.title,
      body: input.body,
      versions: input.versions,
      errorCodes: input.errorCodes,
      paths: input.paths,
      languages: input.languages,
      hasStackTrace: input.hasStackTrace,
      hasReproduction: input.hasReproduction,
      contentHash: input.contentHash,
      embedding: input.embedding,
      indexedAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [issueDocuments.repositoryId, issueDocuments.issueNumber],
      set: {
        title: input.title,
        body: input.body,
        versions: input.versions,
        errorCodes: input.errorCodes,
        paths: input.paths,
        languages: input.languages,
        hasStackTrace: input.hasStackTrace,
        hasReproduction: input.hasReproduction,
        contentHash: input.contentHash,
        embedding: input.embedding,
        indexedAt: now,
        updatedAt: now,
      },
    });
}
