/**
 * 一键撤回：删除已发布的评论、撤销 PR Review、移除建议标签。
 *
 * 镜像 `apps/api/src/commands/repositories.ts` 的 `POST /repos/revoke` 契约，
 * 单机模式改用个人访问令牌（PAT），不依赖 GitHub App 安装。
 * 撤回是尽力而为：单个对象失败不阻塞其余对象，计数只统计真正成功的动作。
 */
import { and, desc, eq } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { subjectResults } from "@apertureprism/database/sqlite/schema";
import { createPatGithubClient } from "../../../packages/github-adapter/src/index.js";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import { getTaskPublications, splitRepositoryFullName } from "./local-store.js";
import { readGithubPat } from "./model-runtime.js";

export type RevokeResult = {
  status: "ok";
  revoked: { comments: number; reviews: number; labels: number };
};

export type RevokeOptions = {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
};

function parseType(raw: unknown): "issue" | "pr" {
  if (raw === "issue" || raw === "pr") return raw;
  throw new LocalApiError(400, "type must be issue or pr");
}

/**
 * 撤回指定仓库某个 Issue/PR 最近一次分析发布出去的内容。
 *
 * 找不到分析结果时回 404 result_not_found（前端会显示「撤回失败」），
 * 而不是静默成功 —— 静默成功会让用户以为评论已经被删掉。
 */
export async function revokeSubject(
  db: SqliteDatabase,
  body: Record<string, unknown>,
  actor = "local",
  options: RevokeOptions = {},
): Promise<RevokeResult> {
  const type = parseType(body.type);
  const repositoryFullName =
    typeof body.repositoryFullName === "string"
      ? body.repositoryFullName.trim()
      : "";
  const identity = splitRepositoryFullName(repositoryFullName);
  if (!identity) {
    throw new LocalApiError(400, "repositoryFullName must be owner/repo");
  }
  const subjectNumber = typeof body.number === "number" ? body.number : Number.NaN;
  if (!Number.isInteger(subjectNumber) || subjectNumber <= 0) {
    throw new LocalApiError(400, "number must be a positive integer");
  }

  const [subject] = await db
    .select({ taskId: subjectResults.taskId, result: subjectResults.result })
    .from(subjectResults)
    .where(
      and(
        eq(subjectResults.subjectType, type),
        eq(subjectResults.subjectNumber, subjectNumber),
        eq(subjectResults.repositoryFullName, repositoryFullName),
      ),
    )
    .orderBy(desc(subjectResults.createdAt))
    .limit(1);
  if (!subject?.taskId) {
    throw new LocalApiError(404, "result_not_found", "未找到该对象的分析结果");
  }

  const pat = await readGithubPat(db, options.env ?? process.env);
  if (!pat) {
    throw new LocalApiError(
      503,
      "github_not_configured",
      "请先在设置中填写 GitHub 访问令牌",
    );
  }
  const github = createPatGithubClient(pat, {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });

  const revoked = { comments: 0, reviews: 0, labels: 0 };
  const publications = await getTaskPublications(db, subject.taskId);
  for (const publication of publications) {
    if (publication.externalObjectId === null) continue;
    const externalId = Number(publication.externalObjectId);
    if (!Number.isInteger(externalId)) continue;
    try {
      if (publication.channel === "github_issue_comment") {
        await github.deleteIssueComment({
          installationId: "",
          owner: identity.owner,
          name: identity.name,
          commentId: externalId,
        });
        revoked.comments += 1;
      } else if (publication.channel === "github_pull_request_review") {
        const reviews = await github.listPullRequestReviews({
          installationId: "",
          owner: identity.owner,
          name: identity.name,
          pullNumber: subjectNumber,
        });
        const review = reviews.find((item) => item.id === externalId);
        if (review && review.state !== "DISMISSED") {
          await github.dismissPullRequestReview({
            installationId: "",
            owner: identity.owner,
            name: identity.name,
            pullNumber: subjectNumber,
            reviewId: externalId,
            message: "已由管理员在 WebUI 撤回本次 AI 审查",
          });
          revoked.reviews += 1;
        }
      }
      // check_run 无法由客户端删除，保留用于追溯。
    } catch {
      // 评论可能已被手动删除；单个对象失败不影响其余撤回动作。
    }
  }

  // Issue 标签：只移除该次分析结果自己建议的标签，规则标签可能被人工复用。
  if (type === "issue") {
    const result = subject.result as { suggestedLabels?: unknown } | null;
    const labels = Array.isArray(result?.suggestedLabels)
      ? result.suggestedLabels.filter(
          (label): label is string => typeof label === "string" && label.length > 0,
        )
      : [];
    if (labels.length > 0) {
      try {
        await github.removeIssueLabels({
          installationId: "",
          owner: identity.owner,
          name: identity.name,
          number: subjectNumber,
          labels,
        });
        revoked.labels += labels.length;
      } catch {
        // 标签可能已不存在；撤回的核心是删评论/撤 Review。
      }
    }
  }

  await recordAudit(db, {
    actor,
    action: "result.revoke",
    target: `${repositoryFullName}#${subjectNumber}`,
    detail: revoked,
  });
  return { status: "ok", revoked };
}
