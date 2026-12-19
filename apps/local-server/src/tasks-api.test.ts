import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createSqliteDatabase, type SqliteClient } from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import { analysisTasks } from "@apertureprism/database/sqlite/schema";
import { createSqliteTaskStore } from "@apertureprism/database/sqlite/task-store";
import { sqliteMigrations } from "./migrations.generated.js";
import {
  enqueueManualTask,
  findRepositoryByFullName,
  getTaskDetail,
  integrationStatus,
  listAvailableRepositories,
  listRepoSubjects,
  listTasks,
} from "./tasks-api.js";
import {
  findPublicationExternalId,
  findSubjectResult,
  recordPublication,
  upsertSubjectResult,
} from "./local-store.js";

describe("local tasks api", () => {
  let dir: string;
  let client: SqliteClient;
  let store: ReturnType<typeof createSqliteTaskStore>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    dir = mkdtempSync(join(tmpdir(), "aprism-local-tasks-"));
    client = createSqliteDatabase(join(dir, "app.db"));
    applySqliteMigrations(client.raw, sqliteMigrations);
    store = createSqliteTaskStore(client.db);
  });

  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it("enqueues an issue task for an address that is not in the repository table yet", async () => {
    const first = await enqueueManualTask(
      { db: client.db, store, env: {} },
      {
        repositoryFullName: "octo/demo",
        number: 7,
        taskType: "issue_analysis",
      },
    );
    expect(first.outcome).toBe("created");
    expect(first.repositoryFullName).toBe("octo/demo");
    expect(first.subjectRevision).toBe("2026-01-02T03:04:05.000Z");
    expect(first.status).toBe("queued");

    const repository = await findRepositoryByFullName(client.db, "octo/demo");
    expect(repository?.id).toBe(first.repositoryId);
  });

  it("lists open issues for the manual trigger dropdown, and explains a missing token", async () => {
    await expect(
      listRepoSubjects({ db: client.db, store, env: {} }, "octo/demo", "issue", 20),
    ).rejects.toMatchObject({ status: 400 });

    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify([
          { number: 3, title: "崩溃", state: "open", body: "", user: { login: "a" }, labels: [], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", html_url: "https://github.com/octo/demo/issues/3" },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;
    const result = await listRepoSubjects(
      { db: client.db, store, env: { GITHUB_PAT: "t" }, fetchImpl },
      "octo/demo",
      "issue",
      20,
    );
    expect(result.items).toEqual([{ number: 3, title: "崩溃" }]);
  });

  it("lists repositories the token can reach, empty without a token", async () => {
    expect(await listAvailableRepositories({ db: client.db, store, env: {} })).toEqual({ items: [] });
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify([{ id: 1, name: "demo", full_name: "octo/demo", owner: { login: "octo" } }]),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;
    const result = await listAvailableRepositories({ db: client.db, store, env: { GITHUB_PAT: "t" }, fetchImpl });
    expect(result.items).toEqual([{ fullName: "octo/demo" }]);
  });

  it("deduplicates the same manual task and lists it by status", async () => {
    const input = {
      db: client.db,
      store,
      env: {},
    };
    const first = await enqueueManualTask(input, {
      repositoryFullName: "octo/demo",
      number: 7,
      taskType: "issue_analysis",
    });
    const second = await enqueueManualTask(input, {
      repositoryFullName: "octo/demo",
      number: 7,
      taskType: "issue_analysis",
    });
    expect(second.outcome).toBe("duplicate");
    expect(second.id).toBe(first.id);

    const listed = await listTasks(client.db, {
      statuses: ["queued"],
      limit: 10,
      offset: 0,
    });
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.id).toBe(first.id);

    const detail = await getTaskDetail(client.db, first.id);
    expect(detail).not.toBeNull();
    expect(detail?.result).toBeNull();
    expect(Array.isArray(detail?.timeline)).toBe(true);
  });

  it("requeues a failed PR task when retriggered manually", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          number: 7,
          title: "修复启动崩溃",
          body: "补充空值检查",
          state: "open",
          changed_files: 1,
          additions: 2,
          deletions: 1,
          head: { sha: "sha-pr-7", ref: "fix/startup" },
          base: { sha: "sha-base", ref: "main" },
          user: { login: "octo" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof fetch;
    const input = {
      db: client.db,
      store,
      env: { GITHUB_PAT: "t" },
      fetchImpl,
    };
    const first = await enqueueManualTask(input, {
      repositoryFullName: "octo/demo",
      number: 7,
      taskType: "pr_review",
    });
    await client.db
      .update(analysisTasks)
      .set({ status: "failed", attemptCount: 3 })
      .where(eq(analysisTasks.id, first.id));

    const retried = await enqueueManualTask(input, {
      repositoryFullName: "octo/demo",
      number: 7,
      taskType: "pr_review",
    });
    expect(retried.outcome).toBe("requeued");
    expect(retried.id).toBe(first.id);
    expect(retried.status).toBe("queued");

    const task = await getTaskDetail(client.db, first.id);
    expect(task?.status).toBe("queued");
    expect(task?.attemptCount).toBe(0);
  });

  it("keeps external publications idempotent per key", async () => {
    const task = await enqueueManualTask(
      { db: client.db, store, env: {} },
      {
        repositoryFullName: "octo/demo",
        number: 9,
        taskType: "issue_analysis",
      },
    );
    const key = "github-issue-comment:octo/demo:9";
    await recordPublication(client.db, {
      taskId: task.id,
      idempotencyKey: key,
      externalObjectId: "1001",
      channel: "github_issue_comment",
    });
    await recordPublication(client.db, {
      taskId: task.id,
      idempotencyKey: key,
      externalObjectId: "1002",
      channel: "github_issue_comment",
    });
    expect(await findPublicationExternalId(client.db, key)).toBe("1001");
    const row = client.raw
      .prepare(
        "SELECT COUNT(*) AS count FROM external_publications WHERE idempotency_key = ?",
      )
      .get(key) as { count: number };
    expect(row.count).toBe(1);
  });

  it("upserts one subject result per task", async () => {
    const task = await enqueueManualTask(
      { db: client.db, store, env: {} },
      {
        repositoryFullName: "octo/demo",
        number: 11,
        taskType: "issue_analysis",
      },
    );
    const base = {
      taskId: task.id,
      subjectType: "issue" as const,
      subjectNumber: 11,
      repositoryFullName: "octo/demo",
      revision: "rev-a",
      published: false,
    };
    await upsertSubjectResult(client.db, { ...base, result: { summary: "v1" } });
    await upsertSubjectResult(client.db, {
      ...base,
      result: { summary: "v2" },
      published: true,
    });
    expect(await findSubjectResult(client.db, task.id)).toMatchObject({
      published: true,
      result: { summary: "v2" },
    });
    const row = client.raw
      .prepare("SELECT COUNT(*) AS count FROM subject_results WHERE task_id = ?")
      .get(task.id) as { count: number };
    expect(row.count).toBe(1);
  });

  it("reports missing integrations without leaking secrets", async () => {
    const status = await integrationStatus(client.db, {
      GITHUB_PAT: "   ",
    });
    expect(status.github.configured).toBe(false);
    expect(status.model.configured).toBe(false);
    expect(status.embedding.configured).toBe(false);
    expect(JSON.stringify(status)).not.toContain("GITHUB_PAT");
  });

  it("rejects invalid manual requests", async () => {
    await expect(
      enqueueManualTask(
        { db: client.db, store, env: {} },
        { repositoryFullName: "bad-name", number: 1, taskType: "issue_analysis" },
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      enqueueManualTask(
        { db: client.db, store, env: {} },
        { repositoryFullName: "octo/demo", number: 0, taskType: "issue_analysis" },
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});
