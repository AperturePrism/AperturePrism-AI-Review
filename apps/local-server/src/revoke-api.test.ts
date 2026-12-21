import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteDatabase, type SqliteClient } from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import { createSqliteTaskStore, type SqliteTaskStore } from "@apertureprism/database/sqlite/task-store";
import { sqliteMigrations } from "./migrations.generated.js";
import { enqueueManualTask } from "./tasks-api.js";
import { recordPublication, upsertSubjectResult } from "./local-store.js";
import { revokeSubject } from "./revoke-api.js";

type Call = { method: string; url: string; body: string | null };

describe("revokeSubject", () => {
  let dir: string;
  let client: SqliteClient;
  let store: SqliteTaskStore;
  let calls: Call[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aprism-local-revoke-"));
    client = createSqliteDatabase(join(dir, "app.db"));
    applySqliteMigrations(client.raw, sqliteMigrations);
    store = createSqliteTaskStore(client.db);
    calls = [];
  });
  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function stubFetch(status = 204): typeof fetch {
    return async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      calls.push({
        method: init?.method ?? "GET",
        url,
        body: typeof init?.body === "string" ? init.body : null,
      });
      return new Response(status === 204 ? null : "[]", {
        status,
        headers: { "content-type": "application/json" },
      });
    };
  }

  async function publishIssueResult(
    number: number,
    input: {
      commentId: string;
      suggestedLabels?: string[];
    },
  ) {
    const task = await enqueueManualTask(
      { db: client.db, store, env: {} },
      { repositoryFullName: "octo/demo", number, taskType: "issue_analysis" },
    );
    await upsertSubjectResult(client.db, {
      taskId: task.id,
      subjectType: "issue",
      subjectNumber: number,
      repositoryFullName: "octo/demo",
      revision: "r1",
      result: { suggestedLabels: input.suggestedLabels ?? [] },
      published: true,
    });
    await recordPublication(client.db, {
      taskId: task.id,
      idempotencyKey: `issue-comment:${number}`,
      externalObjectId: input.commentId,
      channel: "github_issue_comment",
    });
    return task;
  }

  it("deletes the published comment and removes suggested labels", async () => {
    await publishIssueResult(3, {
      commentId: "9001",
      suggestedLabels: ["bug", "triage"],
    });

    const result = await revokeSubject(
      client.db,
      { type: "issue", repositoryFullName: "octo/demo", number: 3 },
      "tester",
      { env: { GITHUB_PAT: "ghp_local_test" }, fetchImpl: stubFetch() },
    );

    expect(result).toEqual({
      status: "ok",
      revoked: { comments: 1, reviews: 0, labels: 2 },
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "DELETE https://api.github.com/repos/octo/demo/issues/comments/9001",
      "DELETE https://api.github.com/repos/octo/demo/issues/3/labels/bug",
      "DELETE https://api.github.com/repos/octo/demo/issues/3/labels/triage",
    ]);
  });

  it("treats an already deleted comment as done instead of failing", async () => {
    await publishIssueResult(4, { commentId: "9002" });

    const result = await revokeSubject(
      client.db,
      { type: "issue", repositoryFullName: "octo/demo", number: 4 },
      "tester",
      {
        env: { GITHUB_PAT: "ghp_local_test" },
        fetchImpl: stubFetch(404),
      },
    );

    expect(result.revoked).toEqual({ comments: 0, reviews: 0, labels: 0 });
  });

  it("returns 404 when the subject has no stored analysis result", async () => {
    await expect(
      revokeSubject(
        client.db,
        { type: "issue", repositoryFullName: "octo/demo", number: 99 },
        "tester",
        { env: { GITHUB_PAT: "ghp_local_test" }, fetchImpl: stubFetch() },
      ),
    ).rejects.toMatchObject({ status: 404, reason: "result_not_found" });
  });

  it("returns 503 when no GitHub token is configured", async () => {
    await publishIssueResult(5, { commentId: "9003" });
    await expect(
      revokeSubject(
        client.db,
        { type: "issue", repositoryFullName: "octo/demo", number: 5 },
        "tester",
        { env: {}, fetchImpl: stubFetch() },
      ),
    ).rejects.toMatchObject({ status: 503, reason: "github_not_configured" });
  });

  it("rejects malformed bodies", async () => {
    await expect(
      revokeSubject(client.db, { type: "issue" }, "tester"),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      revokeSubject(
        client.db,
        { type: "pr", repositoryFullName: "not-a-repo", number: 1 },
        "tester",
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      revokeSubject(
        client.db,
        { type: "pr", repositoryFullName: "octo/demo", number: 0 },
        "tester",
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});
