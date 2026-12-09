/**
 * 本地 PR 审查通过后的自动合并：设置解析、检查门槛与 GitHub 合并调用。
 *
 * 任何一步不满足都返回 skipped/error 结果，由调用方记录到任务事件与
 * external_publications；本模块从不抛出，任务仍按审查成功处理。
 */
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import type { GitHubClient } from "../../../packages/github-adapter/src/index.js";
import { GitHubApiError } from "../../../packages/github-adapter/src/index.js";
import {
  AUTO_MERGE_SETTING_KEYS,
  resolveAutoMergeSettings,
  type PullRequestMergeMethod,
} from "../../../packages/config/src/auto-merge.js";
import {
  getRepositorySettingValues,
  listSettingValues,
} from "./local-store.js";

type MergeClient = Pick<
  GitHubClient,
  "getPullRequestMergeState" | "getCommitChecks" | "mergePullRequest"
>;

type Check = Awaited<ReturnType<MergeClient["getCommitChecks"]>>["checks"][number];

export type LocalAutoMergeOutcome = {
  status: "merged" | "skipped" | "error";
  reason: string;
  message: string;
  method: PullRequestMergeMethod;
  sha?: string | null;
};

export type LocalAutoMergeInput = {
  db: SqliteDatabase;
  github: MergeClient;
  /** 任务关联的仓库 ID；为 null 时只使用全局设置。 */
  repositoryId: string | null;
  owner: string;
  name: string;
  pullNumber: number;
  headSha: string;
  signal: AbortSignal;
};

function truncate(value: string, max = 300): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * 检查门槛：requiredChecks 非空时只看这些名称；全部 completed 且 success 才通过。
 * 空检查列表等待而非放行，避免「没有 CI」被当成检查全绿。
 */
export function evaluateAutoMergeChecks(
  checks: readonly Check[],
  requiredChecks: readonly string[],
):
  | { ok: true }
  | { ok: false; reason: string; message: string } {
  const scoped =
    requiredChecks.length === 0
      ? checks
      : checks.filter((check) => requiredChecks.includes(check.name));
  if (requiredChecks.length > 0) {
    const present = new Set(scoped.map((check) => check.name));
    const missing = requiredChecks.filter((name) => !present.has(name));
    if (missing.length > 0) {
      return {
        ok: false,
        reason: "required_checks_missing",
        message: `缺少必需检查：${missing.join("、")}`,
      };
    }
  }
  if (scoped.length === 0) {
    return {
      ok: false,
      reason: "no_checks",
      message: "GitHub 尚未上报任何检查",
    };
  }
  const pending = scoped.filter((check) => check.status !== "completed");
  if (pending.length > 0) {
    return {
      ok: false,
      reason: "checks_pending",
      message: `等待检查完成：${pending.map((check) => check.name).join("、")}`,
    };
  }
  const failing = scoped.filter((check) => check.conclusion !== "success");
  if (failing.length > 0) {
    return {
      ok: false,
      reason: "checks_failed",
      message: `检查未成功：${failing.map((check) => check.name).join("、")}`,
    };
  }
  return { ok: true };
}

/** 解析生效设置：仓库覆盖优先，未覆盖的键回落全局，最后回落应用默认。 */
export async function resolveLocalAutoMergeSettings(
  db: SqliteDatabase,
  repositoryId: string | null,
) {
  const [repoOverrides, globals] = await Promise.all([
    repositoryId === null
      ? Promise.resolve(new Map<string, string>())
      : getRepositorySettingValues(db, repositoryId, AUTO_MERGE_SETTING_KEYS),
    listSettingValues(db, AUTO_MERGE_SETTING_KEYS),
  ]);
  return resolveAutoMergeSettings(repoOverrides, globals);
}

/** 在审查发布成功后调用；不满足条件时返回 skipped，不抛异常。 */
export async function maybeAutoMergePullRequest(
  input: LocalAutoMergeInput,
): Promise<LocalAutoMergeOutcome> {
  let method: PullRequestMergeMethod = "squash";
  const identity = {
    installationId: "",
    owner: input.owner,
    name: input.name,
    pullNumber: input.pullNumber,
  };
  try {
    const settings = await resolveLocalAutoMergeSettings(
      input.db,
      input.repositoryId,
    );
    method = settings.method;
    if (!settings.enabled) {
      return {
        status: "skipped",
        reason: "disabled",
        message: "未开启自动合并（全局与仓库设置均未启用）",
        method,
      };
    }

    input.signal.throwIfAborted();
    const state = await input.github.getPullRequestMergeState(
      identity,
      input.signal,
    );
    if (state.headSha !== input.headSha) {
      return {
        status: "skipped",
        reason: "stale_head",
        message: "PR 已有新提交，不再合并审查过的版本",
        method,
      };
    }
    if (state.merged) {
      return {
        status: "merged",
        reason: "already_merged",
        message: "GitHub 已确认该版本已合并",
        method,
        sha: state.mergeCommitSha,
      };
    }
    if (state.state !== "open") {
      return {
        status: "skipped",
        reason: "pr_closed",
        message: "PR 已关闭",
        method,
      };
    }
    if (state.draft) {
      return {
        status: "skipped",
        reason: "draft",
        message: "草稿 PR 不自动合并",
        method,
      };
    }
    if (state.mergeable === null || state.mergeableState === "unknown") {
      return {
        status: "skipped",
        reason: "mergeability_pending",
        message: "等待 GitHub 计算可合并状态",
        method,
      };
    }
    if (!state.mergeable) {
      return {
        status: "skipped",
        reason: "not_mergeable",
        message: "PR 当前不可合并（可能有冲突或分支保护未满足）",
        method,
      };
    }

    const { checks } = await input.github.getCommitChecks(
      {
        installationId: "",
        owner: input.owner,
        name: input.name,
        ref: input.headSha,
      },
      input.signal,
    );
    const decision = evaluateAutoMergeChecks(checks, settings.requiredChecks);
    if (!decision.ok) {
      return {
        status: "skipped",
        reason: decision.reason,
        message: decision.message,
        method,
      };
    }

    input.signal.throwIfAborted();
    const result = await input.github.mergePullRequest(
      { ...identity, expectedHeadSha: input.headSha, method },
      input.signal,
    );
    if (!result.merged) {
      return {
        status: "skipped",
        reason: "merge_refused",
        message: result.message || "GitHub 暂未允许合并",
        method,
      };
    }
    return {
      status: "merged",
      reason: "merged",
      message: "全部检查通过且 PR 可合并，已自动合并",
      method,
      sha: result.sha,
    };
  } catch (error) {
    const message =
      error instanceof GitHubApiError
        ? `${error.category}: ${error.message}`
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      status: "error",
      reason: "auto_merge_error",
      message: truncate(message),
      method,
    };
  }
}
