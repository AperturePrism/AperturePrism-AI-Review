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
  taskRow(
    taskId: string,
  ): { status: string; attemptCount: number; maxAttempts: number } | undefined;
  /** 把 next_attempt_at 提前到当前可领取，避免测试等待真实退避。 */
  makeDueNow(taskId: string): void;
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
      taskRow(taskId) {
        const row = client.raw
          .prepare(
            "SELECT status, attempt_count, max_attempts FROM analysis_tasks WHERE id = ?",
          )
          .get(taskId);
        if (!row) return undefined;
        return {
          status: String(row.status),
          attemptCount: Number(row.attempt_count),
          maxAttempts: Number(row.max_attempts),
        };
      },
      makeDueNow(taskId) {
        client.raw
          .prepare("UPDATE analysis_tasks SET next_attempt_at = 0 WHERE id = ?")
          .run(taskId);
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

  it("模型连接类失败不消耗重试预算，连接恢复后继续执行", async () => {
    const dataDir = makeDataDir();
    let connectionDown = true;
    const runtime = makeRuntime(dataDir, {
      analysis: async () =>
        connectionDown
          ? {
              outcome: "failed",
              errorCategory: "model_connection_failed",
              errorMessage: "connect ECONNREFUSED",
            }
          : { outcome: "completed" },
    });
    runtime.start();

    const secondary = openSecondaryStore(dataDir);
    const enqueued = await secondary.store.enqueue({
      ...baseInput,
      dedupeKey: "runtime:model-retry:1",
      maxAttempts: 1,
    });

    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    expect(secondary.taskStatus(enqueued.id)).toBe("retry_wait");
    // 次数上限被顺延，不会因为 maxAttempts=1 就落 failed。
    expect(secondary.taskRow(enqueued.id)?.maxAttempts).toBe(2);

    secondary.makeDueNow(enqueued.id);
    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    expect(secondary.taskStatus(enqueued.id)).toBe("retry_wait");
    expect(secondary.taskRow(enqueued.id)?.maxAttempts).toBe(3);

    connectionDown = false;
    secondary.makeDueNow(enqueued.id);
    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    expect(secondary.taskStatus(enqueued.id)).toBe("completed");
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
});
