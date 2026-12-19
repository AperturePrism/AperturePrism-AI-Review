import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteDatabase, type SqliteClient } from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import { createSqliteTaskStore } from "@apertureprism/database/sqlite/task-store";
import { sqliteMigrations } from "./migrations.generated.js";
import { enqueueManualTask, getTaskDetail } from "./tasks-api.js";
import { upsertSubjectResult } from "./local-store.js";
import { cancelTasks, deleteResults, rerunTasks } from "./task-actions-api.js";

describe("task actions", () => {
  let dir: string;
  let client: SqliteClient;
  let store: ReturnType<typeof createSqliteTaskStore>;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aprism-local-actions-"));
    client = createSqliteDatabase(join(dir, "app.db"));
    applySqliteMigrations(client.raw, sqliteMigrations);
    store = createSqliteTaskStore(client.db);
  });
  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function enqueue(number: number) {
    return enqueueManualTask(
      { db: client.db, store, env: {} },
      { repositoryFullName: "octo/demo", number, taskType: "issue_analysis" },
    );
  }

  it("cancels queued tasks, then reruns them; unknown ids are skipped", async () => {
    const task = await enqueue(1);
    const canceled = await cancelTasks(client.db, { taskIds: [task.id, "nope"] }, "tester");
    expect(canceled).toEqual({ status: "ok", canceled: 1, skipped: 1 });
    expect((await getTaskDetail(client.db, task.id))?.status).toBe("canceled");

    const rerun = await rerunTasks(client.db, { taskIds: [task.id] }, "tester");
    expect(rerun).toMatchObject({ rerun: 1, skipped: 0 });
    expect((await getTaskDetail(client.db, task.id))?.status).toBe("queued");

    // 排队中的任务不能重跑
    expect(await rerunTasks(client.db, { taskIds: [task.id] }, "tester")).toMatchObject({ rerun: 0, skipped: 1 });
  });

  it("rejects malformed bodies", async () => {
    await expect(cancelTasks(client.db, { taskIds: [] }, "t")).rejects.toMatchObject({ status: 400 });
    await expect(deleteResults(client.db, { items: [{}] }, "t")).rejects.toMatchObject({ status: 400 });
  });

  it("deletes a stored result by subject and revision", async () => {
    const task = await enqueue(2);
    await upsertSubjectResult(client.db, {
      taskId: task.id,
      subjectType: "issue",
      subjectNumber: 2,
      repositoryFullName: "octo/demo",
      revision: "r1",
      result: {},
      published: false,
    });
    const item = { subjectType: "issue", subjectNumber: 2, repositoryFullName: "octo/demo", revision: "r1" };
    expect(await deleteResults(client.db, { items: [item] }, "t")).toMatchObject({ deleted: 1, notFound: 0 });
    expect(await deleteResults(client.db, { items: [item] }, "t")).toMatchObject({ deleted: 0, notFound: 1 });
  });
});
