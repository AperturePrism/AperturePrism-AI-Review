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
  type ClaimedTask,
  type SqliteTaskStore,
} from "@apertureprism/database/sqlite/task-store";
import { sqliteMigrations } from "./migrations.generated.js";
import { createLocalAnalysisHandler } from "./analysis-handler.js";
import { findSubjectResult } from "./local-store.js";
import { saveLabelRule } from "./labels-api.js";
import { ISSUE_POLICY_VERSION } from "./analysis-contract.js";

const MODEL_URL = "https://model.test/v1/chat/completions";

const MODEL_ANSWER = JSON.stringify({
  contractVersion: "issue-analysis/v1",
  category: "bug",
  summary: "启动崩溃",
  severity: "S2",
  priority: "P2",
  quality: "complete",
  troubleshooting: [],
  proposedChanges: [],
  evidence: [{ kind: "logs", excerpt: "TypeError: x is null" }],
  missingInformation: [],
  suggestedLabels: ["bug"],
  suggestedActions: [],
  confidence: { severity: 0.8, rootCause: 0.6, suggestion: 0.5 },
});

type Call = { method: string; url: string; body: string | null };

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function issuePayload(): Record<string, unknown> {
  return {
    number: 3,
    title: "启动崩溃",
    body: "启动时报 TypeError: x is null",
    state: "open",
    html_url: "https://github.com/octo/demo/issues/3",
    user: { login: "octocat" },
    labels: [{ name: "bug" }],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
  };
}

describe("createLocalAnalysisHandler", () => {
  let dir: string;
  let client: SqliteClient;
  let store: SqliteTaskStore;
  let calls: Call[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aprism-local-analysis-"));
    client = createSqliteDatabase(join(dir, "app.db"));
    applySqliteMigrations(client.raw, sqliteMigrations);
    store = createSqliteTaskStore(client.db);
    calls = [];
  });

  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function stubFetch(): typeof fetch {
    return async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : null;
      calls.push({ method, url, body });
      if (url === MODEL_URL) {
        return jsonResponse({
          choices: [{ message: { content: MODEL_ANSWER } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        });
      }
      if (url.endsWith("/repos/octo/demo/issues/3")) {
        return jsonResponse(issuePayload());
      }
      if (url.endsWith("/repos/octo/demo/issues/3/comments") && method === "GET") {
        return jsonResponse([]);
      }
      if (url.endsWith("/repos/octo/demo/issues/3/comments") && method === "POST") {
        return jsonResponse({
          id: 501,
          body: "created",
          html_url: "https://github.com/octo/demo/issues/3#issuecomment-501",
          user: { login: "bot" },
          created_at: "2026-01-02T00:00:00.000Z",
          updated_at: "2026-01-02T00:00:00.000Z",
        });
      }
      if (url.endsWith("/repos/octo/demo/issues/comments/501") && method === "PATCH") {
        return jsonResponse({
          id: 501,
          body: "updated",
          html_url: "https://github.com/octo/demo/issues/3#issuecomment-501",
          user: { login: "bot" },
          created_at: "2026-01-02T00:00:00.000Z",
          updated_at: "2026-01-02T00:00:00.000Z",
        });
      }
      if (url.endsWith("/repos/octo/demo/issues/3/labels") && method === "POST") {
        return jsonResponse([]);
      }
      return jsonResponse({ message: "not found" }, 404);
    };
  }

  async function enqueueAndClaim(dedupeKey: string): Promise<ClaimedTask> {
    await store.enqueue({
      taskType: "issue_analysis",
      subjectNumber: 3,
      subjectRevision: "rev-1",
      policyVersion: ISSUE_POLICY_VERSION,
      dedupeKey,
      payload: {
        repositoryFullName: "octo/demo",
        subjectNumber: 3,
        subjectRevision: "rev-1",
        sourceEvent: "manual",
      },
    });
    const claimed = await store.claimNext("test-worker", 60_000);
    if (!claimed) throw new Error("task was not claimable");
    return claimed;
  }

  it("analyzes an issue and publishes an idempotent hidden-marker comment", async () => {
    const env = {
      GITHUB_PAT: "pat",
      LOCAL_LLM_BASE_URL: "https://model.test/v1",
      LOCAL_LLM_MODEL: "test-model",
    };
    const handler = createLocalAnalysisHandler({
      db: client.db,
      store,
      env,
      fetchImpl: stubFetch(),
    });

    const first = await enqueueAndClaim("issue:1");
    await expect(handler(first, new AbortController().signal)).resolves.toEqual({
      outcome: "completed",
    });
    const result = await findSubjectResult(client.db, first.id);
    expect(result?.published).toBe(true);
    expect(
      calls.filter(
        (call) =>
          call.url.endsWith("/issues/3/comments") && call.method === "POST",
      ),
    ).toHaveLength(1);
    const postedBody = calls.find(
      (call) => call.method === "POST" && call.url.endsWith("/issues/3/comments"),
    )?.body;
    expect(postedBody).toContain("apertureprism:local:issue-analysis");

    // 同一 Issue 的第二个任务必须复用书签走 PATCH，而不是再发一条评论。
    const second = await enqueueAndClaim("issue:2");
    await expect(handler(second, new AbortController().signal)).resolves.toEqual({
      outcome: "completed",
    });
    expect(
      calls.filter(
        (call) =>
          call.url.endsWith("/repos/octo/demo/issues/comments/501") &&
          call.method === "PATCH",
      ),
    ).toHaveLength(1);
    expect(
      calls.filter(
        (call) =>
          call.url.endsWith("/issues/3/comments") && call.method === "POST",
      ),
    ).toHaveLength(1);
  });

  it("按标签配置给 Issue 打标签：规则匹配加模型建议，去重", async () => {
    await saveLabelRule(client.db, { key: "severity:S2", label: "major" });
    await saveLabelRule(client.db, { key: "category:bug", label: "bug" });
    await saveLabelRule(client.db, { key: "priority:P2", label: "off", enabled: false });
    const handler = createLocalAnalysisHandler({
      db: client.db,
      store,
      env: {
        GITHUB_PAT: "pat",
        LOCAL_LLM_BASE_URL: "https://model.test/v1",
        LOCAL_LLM_MODEL: "test-model",
      },
      fetchImpl: stubFetch(),
    });
    const task = await enqueueAndClaim("issue:labels");
    await expect(handler(task, new AbortController().signal)).resolves.toEqual({
      outcome: "completed",
    });
    const posted = calls.filter(
      (call) => call.method === "POST" && call.url.endsWith("/issues/3/labels"),
    );
    expect(posted).toHaveLength(1);
    expect(JSON.parse(posted[0]?.body ?? "{}")).toEqual({ labels: ["bug", "major"] });
  });

  it("打标签失败不影响分析任务完成", async () => {
    const base = stubFetch();
    const handler = createLocalAnalysisHandler({
      db: client.db,
      store,
      env: {
        GITHUB_PAT: "pat",
        LOCAL_LLM_BASE_URL: "https://model.test/v1",
        LOCAL_LLM_MODEL: "test-model",
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith("/issues/3/labels")) return jsonResponse({ message: "forbidden" }, 403);
        return base(input, init);
      },
    });
    await saveLabelRule(client.db, { key: "category:bug", label: "bug" });
    const task = await enqueueAndClaim("issue:labels-fail");
    await expect(handler(task, new AbortController().signal)).resolves.toEqual({
      outcome: "completed",
    });
    expect((await findSubjectResult(client.db, task.id))?.published).toBe(true);
  });

  it("fails as configuration_missing instead of faking success", async () => {
    const handler = createLocalAnalysisHandler({
      db: client.db,
      store,
      env: {},
      fetchImpl: stubFetch(),
    });
    const task = await enqueueAndClaim("issue:missing-config");
    await expect(handler(task, new AbortController().signal)).resolves.toEqual({
      outcome: "failed",
      errorCategory: "configuration_missing",
      errorMessage: "GITHUB_PAT is not configured",
    });
    expect(calls).toHaveLength(0);
  });

  it("times out a stalled issue model call instead of holding the worker forever", async () => {
    const base = stubFetch();
    let modelSignal: AbortSignal | null | undefined;
    const handler = createLocalAnalysisHandler({
      db: client.db,
      store,
      env: {
        GITHUB_PAT: "pat",
        LOCAL_LLM_BASE_URL: "https://model.test/v1",
        LOCAL_LLM_MODEL: "test-model",
        LOCAL_LLM_TIMEOUT_MS: "25",
      },
      fetchImpl: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url === MODEL_URL) {
          // 模拟网关已接收请求却永不返回，也不主动关闭连接。
          modelSignal = init?.signal;
          return new Promise<Response>(() => undefined);
        }
        return base(input, init);
      },
    });
    const task = await enqueueAndClaim("issue:model-timeout");

    await expect(
      handler(task, new AbortController().signal),
    ).resolves.toMatchObject({
      outcome: "failed",
      errorCategory: "model_timeout",
    });
    // 不只是让 handler 返回：底层请求必须被真正中止，不能继续占着连接。
    expect(modelSignal?.aborted).toBe(true);
  });
});
