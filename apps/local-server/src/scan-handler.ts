/**
 * 本地 scan worker：读取 SQLite 中启用扫描的仓库，用 PAT 拉取 open issue/PR，
 * 按现有 dedupe_key 去重后入队 issue_analysis / pr_review。
 */
import { createPatGithubClient } from "../../../packages/github-adapter/src/index.js";
import type { GitHubClient } from "../../../packages/github-adapter/src/index.js";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import type { SqliteTaskStore } from "@apertureprism/database/sqlite/task-store";
import {
  finishScanRun,
  latestScanRunAt,
  listScanTargets,
  startScanRun,
  type ScanTarget,
} from "./local-store.js";
import { ISSUE_POLICY_VERSION, PR_REVIEW_POLICY_VERSION } from "./analysis-contract.js";
import {
  parseScanDailyTime,
  scanDailyDue,
} from "../../../packages/config/src/scan-schedule.js";
import { getSetting } from "./local-store.js";
import { readGithubPat } from "./model-runtime.js";
import type { RuntimeLogger } from "./runtime.js";

export type LocalScanHandlerOptions = {
  db: SqliteDatabase;
  store: SqliteTaskStore;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  logger?: RuntimeLogger;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function payloadFor(
  target: ScanTarget,
  subjectNumber: number,
  subjectRevision: string,
  sourceEvent: "scan",
): Record<string, unknown> {
  return {
    installationId: "",
    repositoryExternalId: target.repositoryId,
    repositoryFullName: `${target.owner}/${target.name}`,
    subjectNumber,
    subjectRevision,
    sourceEvent,
  };
}

async function scanRepository(
  options: LocalScanHandlerOptions,
  github: GitHubClient,
  target: ScanTarget,
  signal: AbortSignal,
): Promise<void> {
  const runId = await startScanRun(options.db, target.repositoryId);
  let scannedIssues = 0;
  let scannedPrs = 0;
  let createdIssueTasks = 0;
  let createdPrTasks = 0;
  let skipped = 0;
  try {
    if (target.autoAnalyzeIssues && target.maxIssues > 0) {
      const issues = await github.listIssues(
        {
          installationId: "",
          owner: target.owner,
          name: target.name,
          state: "open",
          perPage: Math.min(100, target.maxIssues),
        },
        signal,
      );
      const recent = [...issues]
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, target.maxIssues);
      scannedIssues = recent.length;
      for (const issue of recent) {
        signal.throwIfAborted();
        const revision = issue.updatedAt || new Date().toISOString();
        const result = await options.store.enqueue({
          taskType: "issue_analysis",
          repositoryId: target.repositoryId,
          subjectNumber: issue.number,
          subjectRevision: revision,
          policyVersion: ISSUE_POLICY_VERSION,
          dedupeKey: `issue-analysis:${target.repositoryId}:${issue.number}:${revision}:${ISSUE_POLICY_VERSION}`,
          payload: payloadFor(target, issue.number, revision, "scan"),
        });
        if (result.outcome === "created") createdIssueTasks += 1;
        else skipped += 1;
      }
    }

    if (target.autoAnalyzePrs && target.maxPrs > 0) {
      const pulls = await github.listPullRequests(
        {
          installationId: "",
          owner: target.owner,
          name: target.name,
          state: "open",
          perPage: Math.min(100, target.maxPrs),
        },
        signal,
      );
      const recent = pulls.slice(0, target.maxPrs);
      scannedPrs = recent.length;
      for (const pull of recent) {
        signal.throwIfAborted();
        const revision = pull.headSha;
        const result = await options.store.enqueue({
          taskType: "pr_review",
          repositoryId: target.repositoryId,
          subjectNumber: pull.number,
          subjectRevision: revision,
          policyVersion: PR_REVIEW_POLICY_VERSION,
          dedupeKey: `pr-review:${target.repositoryId}:${pull.number}:${revision}:${PR_REVIEW_POLICY_VERSION}`,
          payload: payloadFor(target, pull.number, revision, "scan"),
        });
        if (result.outcome === "created") createdPrTasks += 1;
        else skipped += 1;
      }
    }

    await finishScanRun(options.db, runId, {
      status: "completed",
      scannedIssues,
      scannedPrs,
      createdIssueTasks,
      createdPrTasks,
      skipped,
    });
  } catch (error) {
    await finishScanRun(options.db, runId, {
      status: "failed",
      scannedIssues,
      scannedPrs,
      createdIssueTasks,
      createdPrTasks,
      skipped,
      error: errorMessage(error),
    });
    throw error;
  }
}

let forceNextScan = false;

/** 手动「立即扫描」调用：本轮忽略每日时刻限制。 */
export function requestForcedScan(): void {
  forceNextScan = true;
}

/** 构造 RuntimeHandlers.scan：配置缺失/网络失败抛出，由 runtime 记录 lastError。 */
export function createLocalScanHandler(
  options: LocalScanHandlerOptions,
): (signal: AbortSignal) => Promise<void> {
  return async (signal) => {
    const pat = await readGithubPat(options.db, options.env);
    if (!pat) throw new Error("scan skipped: GITHUB_PAT is not configured");
    const force = forceNextScan;
    forceNextScan = false;
    const dailyTime = parseScanDailyTime(
      await getSetting(options.db, "scan_daily_time"),
    );
    const now = new Date();
    const targets = [];
    for (const target of await listScanTargets(options.db)) {
      if (
        force ||
        scanDailyDue(
          now,
          dailyTime,
          dailyTime === null
            ? null
            : await latestScanRunAt(options.db, target.repositoryId),
        )
      )
        targets.push(target);
    }
    if (targets.length === 0) return;

    const github = createPatGithubClient(pat, {
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
    const failures: string[] = [];
    for (const target of targets) {
      signal.throwIfAborted();
      try {
        await scanRepository(options, github, target, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        const message = errorMessage(error);
        failures.push(`${target.owner}/${target.name}: ${message}`);
        options.logger?.error("[local-scan] repository scan failed", {
          repository: `${target.owner}/${target.name}`,
          error: message,
        });
      }
    }
    // 让 runtime 把本轮故障写入 lastError，而不是静默吞掉。
    if (failures.length > 0) {
      throw new Error(
        `scan failed for ${failures.length}/${targets.length} repositories: ${failures[0]}`,
      );
    }
  };
}
