/**
 * 本地 HTTP API 的业务层：手动入队、任务列表/详情、集成状态。
 * 只接收已校验的输入，错误以 LocalTaskRequestError 表达给 server 映射状态码。
 */
import { createPatGithubClient } from "../../../packages/github-adapter/src/index.js";
import { GitHubApiError } from "../../../packages/github-adapter/src/index.js";
import { and, eq, inArray } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { analysisTasks } from "@apertureprism/database/sqlite/schema";
import type { SqliteTaskStore } from "@apertureprism/database/sqlite/task-store";
import {
  ensureRepository,
  findRepositoryById,
  findRepositoryByFullName,
  findSubjectResult,
  getTask,
  getTaskAttempts,
  getTaskPublications,
  getTaskTimeline,
  listTaskSummaries,
  splitRepositoryFullName,
  type TaskSummary,
} from "./local-store.js";
import { ISSUE_POLICY_VERSION, PR_REVIEW_POLICY_VERSION } from "./analysis-contract.js";
import { recordAudit } from "./audit-api.js";
import { readGithubPat, readIntegrationStatus, type IntegrationStatus } from "./model-runtime.js";

export class LocalTaskRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "LocalTaskRequestError";
    this.status = status;
  }
}

export type ManualTaskInput = {
  repositoryFullName?: string | undefined;
  repositoryId?: string | undefined;
  number: number;
  taskType: "issue_analysis" | "pr_review";
};

export type ManualTaskResult = {
  outcome: "created" | "requeued" | "duplicate";
  id: string;
  taskType: "issue_analysis" | "pr_review";
  repositoryId: string;
  repositoryFullName: string;
  subjectNumber: number;
  subjectRevision: string;
  status: string;
};

export type TasksApiOptions = {
  db: SqliteDatabase;
  store: SqliteTaskStore;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
};

/** 个人令牌能访问的仓库，供手动触发的仓库下拉使用；没填令牌时返回空列表。 */
export async function listAvailableRepositories(
  options: TasksApiOptions,
): Promise<{ items: { fullName: string }[] }> {
  const pat = await readGithubPat(options.db, options.env);
  if (!pat) return { items: [] };
  const github = createPatGithubClient(pat, {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  try {
    const repos = await github.listAccessibleRepositories(100);
    return { items: repos.map((repo) => ({ fullName: repo.fullName })) };
  } catch (error) {
    if (error instanceof GitHubApiError) {
      throw new LocalTaskRequestError(400, error.category);
    }
    throw error;
  }
}

export type RepoSubject = { number: number; title: string };

/** 手动触发页的下拉列表：该仓库最近的 open Issue 或 PR。没有令牌时返回明确原因。 */
export async function listRepoSubjects(
  options: TasksApiOptions,
  fullName: string,
  type: "issue" | "pr",
  limit: number,
): Promise<{ items: RepoSubject[] }> {
  const parts = splitRepositoryFullName(fullName);
  if (!parts) throw new LocalTaskRequestError(400, "repositoryFullName must be owner/repo");
  const pat = await readGithubPat(options.db, options.env);
  if (!pat) throw new LocalTaskRequestError(400, "请先在设置中填写 GitHub 访问令牌");
  const github = createPatGithubClient(pat, {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  const input = {
    installationId: "",
    owner: parts.owner,
    name: parts.name,
    state: "open" as const,
    perPage: Math.min(Math.max(limit, 1), 100),
  };
  try {
    const list =
      type === "pr" ? await github.listPullRequests(input) : await github.listIssues(input);
    return {
      items: list.slice(0, input.perPage).map((item) => ({ number: item.number, title: item.title })),
    };
  } catch (error) {
    if (error instanceof GitHubApiError) {
      throw new LocalTaskRequestError(error.category === "not_found" ? 404 : 400, error.category);
    }
    throw error;
  }
}

export async function enqueueManualTask(
  options: TasksApiOptions,
  input: ManualTaskInput,
  actor = "local",
): Promise<ManualTaskResult> {
  if (input.taskType !== "issue_analysis" && input.taskType !== "pr_review") {
    throw new LocalTaskRequestError(400, "taskType must be issue_analysis or pr_review");
  }
  if (!Number.isInteger(input.number) || input.number <= 0) {
    throw new LocalTaskRequestError(400, "number must be a positive integer");
  }

  let repository = input.repositoryId
    ? await findRepositoryById(options.db, input.repositoryId)
    : null;
  let fullName = "";
  if (repository) {
    fullName = `${repository.owner}/${repository.name}`;
    if (
      input.repositoryFullName !== undefined &&
      input.repositoryFullName.toLowerCase() !== fullName.toLowerCase()
    ) {
      throw new LocalTaskRequestError(
        400,
        "repositoryFullName does not match repositoryId",
      );
    }
  } else if (input.repositoryFullName !== undefined) {
    fullName = input.repositoryFullName.trim();
    if (!splitRepositoryFullName(fullName)) {
      throw new LocalTaskRequestError(400, "repositoryFullName must be owner/repo");
    }
    repository = await ensureRepository(options.db, fullName);
  }
  if (!repository) {
    throw new LocalTaskRequestError(404, "repository_not_found");
  }
  fullName = `${repository.owner}/${repository.name}`;

  const isPr = input.taskType === "pr_review";
  let subjectRevision = new Date().toISOString();
  if (isPr) {
    const pat = await readGithubPat(options.db, options.env);
    if (pat) {
      const github = createPatGithubClient(pat, {
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      });
      try {
        const pull = await github.getPullRequest({
          installationId: "",
          owner: repository.owner,
          name: repository.name,
          number: input.number,
        });
        subjectRevision = pull.headSha;
      } catch (error) {
        if (error instanceof GitHubApiError) {
          throw new LocalTaskRequestError(
            error.category === "not_found" ? 404 : 400,
            error.category === "not_found" ? "pull_request_not_found" : error.category,
          );
        }
        throw error;
      }
    }
  }

  const policyVersion = isPr ? PR_REVIEW_POLICY_VERSION : ISSUE_POLICY_VERSION;
  const keyPrefix = isPr ? "pr-review" : "issue-analysis";
  const result = await options.store.enqueue({
    taskType: input.taskType,
    repositoryId: repository.id,
    subjectNumber: input.number,
    subjectRevision,
    policyVersion,
    dedupeKey: `${keyPrefix}:${repository.id}:${input.number}:${subjectRevision}:${policyVersion}`,
    payload: {
      installationId: "",
      repositoryExternalId: repository.githubId,
      repositoryFullName: fullName,
      subjectNumber: input.number,
      subjectRevision,
      sourceEvent: "manual",
    },
  });

  // 同一版本的旧任务已失败或被取消时，手动触发应重新排队，而不是提示「已在队列」。
  let outcome: ManualTaskResult["outcome"] = result.outcome;
  let status = result.task.status;
  if (
    result.outcome === "duplicate" &&
    (status === "failed" || status === "canceled")
  ) {
    const now = new Date();
    const reset = await options.db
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
        and(
          eq(analysisTasks.id, result.id),
          inArray(analysisTasks.status, ["failed", "canceled"]),
        ),
      )
      .returning({ id: analysisTasks.id });
    if (reset.length > 0) {
      outcome = "requeued";
      status = "queued";
    } else {
      const [current] = await options.db
        .select({ status: analysisTasks.status })
        .from(analysisTasks)
        .where(eq(analysisTasks.id, result.id))
        .limit(1);
      if (current) status = current.status;
    }
  }

  // 手动任务创建属于写操作：留痕后再返回，保证「入队了但没记录」不会发生。
  await recordAudit(options.db, {
    actor,
    action: "task.create",
    target: `${fullName}#${input.number}`,
    detail: {
      taskType: input.taskType,
      taskId: result.id,
      outcome,
      status,
    },
  });

  return {
    outcome,
    id: result.id,
    taskType: input.taskType,
    repositoryId: repository.id,
    repositoryFullName: fullName,
    subjectNumber: input.number,
    subjectRevision,
    status,
  };
}
export type TaskListQuery = {
  statuses?: readonly string[] | undefined;
  limit: number;
  offset: number;
};

export async function listTasks(
  db: SqliteDatabase,
  query: TaskListQuery,
): Promise<{ items: TaskSummary[]; nextOffset?: number }> {
  const items = await listTaskSummaries(db, {
    ...(query.statuses === undefined ? {} : { statuses: query.statuses }),
    limit: query.limit,
    offset: query.offset,
  });
  return items.length === query.limit
    ? { items, nextOffset: query.offset + query.limit }
    : { items };
}

export async function getTaskDetail(db: SqliteDatabase, taskId: string) {
  const task = await getTask(db, taskId);
  if (!task) return null;
  const [timeline, attempts, publications, subjectResult] = await Promise.all([
    getTaskTimeline(db, taskId),
    getTaskAttempts(db, taskId),
    getTaskPublications(db, taskId),
    findSubjectResult(db, taskId),
  ]);
  return {
    ...task,
    result: subjectResult?.result ?? null,
    timeline,
    attempts,
    publications,
  };
}

export function integrationStatus(
  db: SqliteDatabase,
  env?: NodeJS.ProcessEnv,
): Promise<IntegrationStatus> {
  return readIntegrationStatus(db, env);
}

export { findRepositoryByFullName, findRepositoryById };
