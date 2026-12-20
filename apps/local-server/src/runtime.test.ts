import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteDatabase } from "@apertureprism/database/sqlite/client";
import {
  createSqliteTaskStore,
  type SqliteTaskStore,
} from "@apertureprism/database/sqlite/task-store";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import type { RuntimeHandlers } from "./runtime.js";
import { createLocalAnalysisHandler } from "./analysis-handler.js";
import { saveProvider } from "./providers-api.js";
import { enqueueManualTask } from "./tasks-api.js";

const baseInput = {
  taskType: "issue_analysis",
  subjectRevision: "rev-1",
  policyVersion: "policy-1",
  payload: { issueNumber: 1 },
};

const LONG_INTERVALS = {
  analysis: 3_600_000,
  scan: 3_600_000,
  index: 3_600_000,
};

interface SecondaryStore {
  store: SqliteTaskStore;
  taskStatus(taskId: string): string | undefined;
  close(): void;
}

describe("createLocalRuntime", () => {
  const runtimes: LocalRuntime[] = [];
  const stores: SecondaryStore[] = [];
  const dirs: string[] = [];

  function makeDataDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "aprism-runtime-"));
    dirs.push(dir);
    return dir;
  }

  function makeRuntime(
    dataDir: string,
    handlers: RuntimeHandlers = {},
  ): LocalRuntime {
    const runtime = createLocalRuntime({
      dataDir,
      handlers,
      intervals: LONG_INTERVALS,
    });
    runtimes.push(runtime);
    return runtime;
  }

  /** 用第二个连接模拟「别处入队」，避免依赖 runtime 的内部 store。 */
  function openSecondaryStore(dataDir: string): SecondaryStore {
    const client = createSqliteDatabase(join(dataDir, "app.db"));
    const secondary: SecondaryStore = {
      store: createSqliteTaskStore(client.db),
      taskStatus(taskId) {
        const row = client.raw
          .prepare("SELECT status FROM analysis_tasks WHERE id = ?")
          .get(taskId);
        return row ? String(row.status) : undefined;
      },
      close() {
        client.close();
      },
    };
    stores.push(secondary);
    return secondary;
  }

  afterEach(async () => {
    await Promise.all(runtimes.map((runtime) => runtime.close()));
    runtimes.length = 0;
    for (const store of stores) store.close();
    stores.length = 0;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  it("分析 handler 完成后任务落为 completed 并更新状态", async () => {
    const dataDir = makeDataDir();
    const runtime = makeRuntime(dataDir, {
      analysis: async () => ({ outcome: "completed" }),
    });
    runtime.start();

    const secondary = openSecondaryStore(dataDir);
    const enqueued = await secondary.store.enqueue({
      ...baseInput,
      dedupeKey: "runtime:complete:1",
    });

    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    expect(secondary.taskStatus(enqueued.id)).toBe("completed");

    const status = runtime.status();
    expect(status.database.ready).toBe(true);
    expect(status.database.file).toBe(join(dataDir, "app.db"));
    expect(existsSync(status.database.file)).toBe(true);
    expect(status.workers.analysis.runs).toBe(1);
    expect(status.workers.analysis.running).toBe(false);
    expect(status.workers.analysis.lastStartedAt).not.toBeNull();
    expect(status.workers.analysis.lastFinishedAt).not.toBeNull();
  });

  it("没有注入 handler 时 worker disabled，任务保持 queued", async () => {
    const dataDir = makeDataDir();
    const runtime = makeRuntime(dataDir);
    runtime.start();

    const secondary = openSecondaryStore(dataDir);
    const enqueued = await secondary.store.enqueue({
      ...baseInput,
      dedupeKey: "runtime:disabled:1",
    });

    expect(await runtime.runWorkerOnce("analysis")).toBe(false);
    expect(secondary.taskStatus(enqueued.id)).toBe("queued");

    const status = runtime.status();
    expect(status.workers.analysis.enabled).toBe(false);
    expect(status.workers.scan.enabled).toBe(false);
    expect(status.workers.index.enabled).toBe(false);
    expect(status.workers.analysis.runs).toBe(0);
  });

  it("失败 handler 让任务进入 retry_wait", async () => {
    const dataDir = makeDataDir();
    const runtime = makeRuntime(dataDir, {
      analysis: async () => ({
        outcome: "failed",
        errorCategory: "test_failure",
        errorMessage: "handler declined",
      }),
    });
    runtime.start();

    const secondary = openSecondaryStore(dataDir);
    const enqueued = await secondary.store.enqueue({
      ...baseInput,
      dedupeKey: "runtime:retry:1",
    });

    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    expect(secondary.taskStatus(enqueued.id)).toBe("retry_wait");
    expect(runtime.status().workers.analysis.runs).toBe(1);
  });

  it("close 幂等并释放数据库", async () => {
    const dataDir = makeDataDir();
    const runtime = makeRuntime(dataDir, {
      analysis: async () => ({ outcome: "completed" }),
    });
    runtime.start();

    await runtime.close();
    await expect(runtime.close()).resolves.toBeUndefined();
    expect(runtime.status().database.ready).toBe(false);
  });

  it("释放卡在模型请求上的分析 worker，让后续手动触发的 Issue 正常完成", async () => {
    const dataDir = makeDataDir();
    const env: NodeJS.ProcessEnv = {
      // 32 字节全零密钥的 base64；只用于临时测试库里的 provider 密文。
      CREDENTIAL_MASTER_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      GITHUB_PAT: "pat",
      LOCAL_LLM_TIMEOUT_MS: "25",
    };
    const answer = JSON.stringify({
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
    let modelCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const method = init?.method ?? "GET";
      const json = (value: unknown) =>
        new Response(JSON.stringify(value), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      if (url === "https://model.test/v1/chat/completions") {
        modelCalls += 1;
        // 第一次分析被网关吊住；超时释放 worker 后的下一条任务正常返回。
        if (modelCalls === 1) return new Promise<Response>(() => undefined);
        expect(new Headers(init?.headers).get("authorization")).toBe(
          "Bearer sk-test-secret",
        );
        return json({
          choices: [{ message: { content: answer } }],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        });
      }
      if (url.endsWith("/repos/octo/demo/issues/3") && method === "GET") {
        return json({
          number: 3,
          title: "启动崩溃",
          body: "启动时报 TypeError: x is null",
          state: "open",
          html_url: "https://github.com/octo/demo/issues/3",
          user: { login: "octocat" },
          labels: [{ name: "bug" }],
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-02T00:00:00.000Z",
        });
      }
      if (
        url.endsWith("/repos/octo/demo/issues/3/comments") &&
        method === "GET"
      ) {
        return json([]);
      }
      if (
        url.endsWith("/repos/octo/demo/issues/3/comments") &&
        method === "POST"
      ) {
        return json({
          id: 501,
          body: "created",
          html_url: "https://github.com/octo/demo/issues/3#issuecomment-501",
          user: { login: "bot" },
          created_at: "2026-01-02T00:00:00.000Z",
          updated_at: "2026-01-02T00:00:00.000Z",
        });
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }) as typeof fetch;
    const runtime = createLocalRuntime({
      dataDir,
      env,
      fetchImpl,
      intervals: LONG_INTERVALS,
      logger: { info: () => undefined, error: () => undefined },
      handlers: ({ db, store }) => ({
        analysis: createLocalAnalysisHandler({ db, store, env, fetchImpl }),
      }),
    });
    runtimes.push(runtime);
    runtime.start();
    const { db, store } = runtime.database();
    // 走 APP 真实使用的数据库路径：Base URL、模型、密钥、角色策略都在 SQLite。
    await saveProvider(db, env, {
      provider: "newapi",
      baseUrl: "https://model.test/v1",
      model: "test-model",
      apiKey: "sk-test-secret",
    });
    const input = { db, store, env, fetchImpl };
    const stalled = await enqueueManualTask(input, {
      repositoryFullName: "octo/demo",
      number: 3,
      taskType: "issue_analysis",
    });

    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    const first = (await runtime.getTaskDetail(stalled.id)) as {
      status: string;
      lastErrorCategory: string | null;
      attemptCount: number;
    };
    expect(first.status).toBe("retry_wait");
    expect(first.lastErrorCategory).toBe("model_timeout");
    expect(first.attemptCount).toBe(1);

    // 同一 Issue 再次手动触发会创建新任务；worker 已释放，下一轮即可完成。
    const retried = await enqueueManualTask(input, {
      repositoryFullName: "octo/demo",
      number: 3,
      taskType: "issue_analysis",
    });
    expect(retried.id).not.toBe(stalled.id);
    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    const second = (await runtime.getTaskDetail(retried.id)) as {
      status: string;
      result: unknown;
      publications: { channel: string }[];
    };
    expect(second.status).toBe("completed");
    expect(second.result).not.toBeNull();
    expect(second.publications.map((item) => item.channel)).toContain(
      "github_issue_comment",
    );
    expect(runtime.status().workers.analysis.running).toBe(false);
  });
});
