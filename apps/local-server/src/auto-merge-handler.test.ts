/**
 * 审查成功后的自动合并闭环：真实 handler + SQLite + 模拟的 GitHub/模型网关。
 * 验证「检查全绿才 PUT merge」「其余情况记录 skip 且任务仍成功」。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSqliteDatabase,
  type SqliteClient,
} from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import {
  createSqliteTaskStore,
  type SqliteTaskStore,
} from "@apertureprism/database/sqlite/task-store";
import { sqliteMigrations } from "./migrations.generated.js";
import { createLocalAnalysisHandler } from "./analysis-handler.js";
import { getTaskTimeline, setSetting } from "./local-store.js";
import { PR_REVIEW_POLICY_VERSION } from "./analysis-contract.js";

const MODEL_URL = "https://model.test/v1/chat/completions";
const HEAD = "c".repeat(40);
const MERGE_SHA = "d".repeat(40);

const PR_ANSWER = JSON.stringify({
  contractVersion: "pr-review/v1",
  summary: "小改动，无阻塞问题",
  changedFileCount: 1,
  additions: 2,
  deletions: 1,
  overallTone: "comment",
  findings: [],
});

const PR_DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1,2 @@",
  "-const a = 1;",
  "+const a = 2;",
  "+export { a };",
].join("\n");

type CheckState = {
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
};

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function pullRequestPayload(): Record<string, unknown> {
  return {
    number: 7,
    title: "修复启动崩溃",
    body: "补充空值检查",
    state: "open",
    changed_files: 1,
    additions: 2,
    deletions: 1,
    draft: false,
    merged: false,
    mergeable: true,
    mergeable_state: "clean",
    merge_commit_sha: null,
    head: { sha: HEAD, ref: "fix/startup" },
    base: { sha: "base-sha", ref: "main" },
  };
}

function stubFetch(
  state: CheckState,
  calls: { method: string; url: string }[],
): typeof fetch {
  return async (input, init) => {
    const url = urlOf(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const accept = headers.get("accept") ?? "";
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ method, url });

    if (url === MODEL_URL) {
      expect(body).toContain("pr-review/v1");
      return jsonResponse({
        choices: [{ message: { content: PR_ANSWER } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });
    }
    if (url.endsWith("/repos/octo/demo/pulls/7") && method === "GET") {
      if (accept.includes("diff")) {
        return new Response(PR_DIFF, {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      }
      return jsonResponse(pullRequestPayload());
    }
    if (url.endsWith("/repos/octo/demo/pulls/7/reviews") && method === "POST") {
      return jsonResponse({ id: 901 });
    }
    if (
      url.includes(`/repos/octo/demo/commits/${HEAD}/check-runs`) &&
      method === "GET"
    ) {
      return jsonResponse({
        total_count: 1,
        check_runs: [
          {
            id: 1,
            name: "ci",
            status: state.status,
            conclusion: state.conclusion,
            head_sha: HEAD,
          },
        ],
      });
    }
    if (
      url.includes(`/repos/octo/demo/commits/${HEAD}/statuses`) &&
      method === "GET"
    ) {
      return jsonResponse([]);
    }
    if (url.endsWith("/repos/octo/demo/pulls/7/merge") && method === "PUT") {
      return jsonResponse({ merged: true, sha: MERGE_SHA, message: "merged" });
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  };
}

describe("PR review auto merge", () => {
  let dir: string;
  let client: SqliteClient;
  let store: SqliteTaskStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aprism-local-auto-merge-handler-"));
    client = createSqliteDatabase(join(dir, "app.db"));
    applySqliteMigrations(client.raw, sqliteMigrations);
    store = createSqliteTaskStore(client.db);
  });

  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function runReview(state: CheckState) {
    const calls: { method: string; url: string }[] = [];
    const fetchImpl = stubFetch(state, calls);
    const env = {
      GITHUB_PAT: "pat",
      LOCAL_LLM_BASE_URL: "https://model.test/v1",
      LOCAL_LLM_MODEL: "test-model",
    };
    const handler = createLocalAnalysisHandler({
      db: client.db,
      store,
      env,
      fetchImpl,
    });
    await store.enqueue({
      taskType: "pr_review",
      subjectNumber: 7,
      subjectRevision: HEAD,
      policyVersion: PR_REVIEW_POLICY_VERSION,
      dedupeKey: `pr:${state.status}:${state.conclusion}`,
      payload: {
        repositoryFullName: "octo/demo",
        subjectNumber: 7,
        subjectRevision: HEAD,
        sourceEvent: "manual",
      },
    });
    const task = await store.claimNext("test-worker", 60_000);
    if (!task) throw new Error("task was not claimable");
    const outcome = await handler(task, new AbortController().signal);
    const timeline = await getTaskTimeline(client.db, task.id);
    const event = timeline.find((entry) => entry.eventType === "task.auto_merge");
    return {
      outcome,
      calls,
      autoMerge: event?.data as Record<string, unknown> | undefined,
    };
  }

  it("merges and records the result when every check passed", async () => {
    await setSetting(client.db, "pr_auto_merge_enabled", "true");
    const result = await runReview({ status: "completed", conclusion: "success" });

    expect(result.outcome).toEqual({ outcome: "completed" });
    expect(
      result.calls.filter(
        (call) =>
          call.method === "PUT" && call.url.endsWith("/pulls/7/merge"),
      ),
    ).toHaveLength(1);
    expect(result.autoMerge).toMatchObject({
      status: "merged",
      reason: "merged",
      headSha: HEAD,
    });
  });

  it("skips and records the reason while checks are pending", async () => {
    await setSetting(client.db, "pr_auto_merge_enabled", "true");
    const result = await runReview({ status: "in_progress", conclusion: null });

    expect(result.outcome).toEqual({ outcome: "completed" });
    expect(
      result.calls.filter(
        (call) =>
          call.method === "PUT" && call.url.endsWith("/pulls/7/merge"),
      ),
    ).toHaveLength(0);
    expect(result.autoMerge).toMatchObject({
      status: "skipped",
      reason: "checks_pending",
    });
  });

  it("skips and records the reason when checks failed", async () => {
    await setSetting(client.db, "pr_auto_merge_enabled", "true");
    const result = await runReview({ status: "completed", conclusion: "failure" });

    expect(result.outcome).toEqual({ outcome: "completed" });
    expect(
      result.calls.filter(
        (call) =>
          call.method === "PUT" && call.url.endsWith("/pulls/7/merge"),
      ),
    ).toHaveLength(0);
    expect(result.autoMerge).toMatchObject({
      status: "skipped",
      reason: "checks_failed",
    });
  });

  it("does not call merge when auto merge is disabled", async () => {
    const result = await runReview({ status: "completed", conclusion: "success" });

    expect(result.outcome).toEqual({ outcome: "completed" });
    expect(
      result.calls.filter(
        (call) =>
          call.method === "PUT" && call.url.endsWith("/pulls/7/merge"),
      ),
    ).toHaveLength(0);
    expect(result.autoMerge).toMatchObject({
      status: "skipped",
      reason: "disabled",
    });
  });
});
