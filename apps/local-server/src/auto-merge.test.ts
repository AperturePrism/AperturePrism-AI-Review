import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSqliteDatabase,
  type SqliteClient,
} from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import { repositories, repositorySettings } from "@apertureprism/database/sqlite/schema";
import type { GitHubClient } from "../../../packages/github-adapter/src/index.js";
import { sqliteMigrations } from "./migrations.generated.js";
import { evaluateAutoMergeChecks, maybeAutoMergePullRequest } from "./auto-merge.js";
import { setSetting } from "./local-store.js";

type MergeClient = Pick<
  GitHubClient,
  "getPullRequestMergeState" | "getCommitChecks" | "mergePullRequest"
>;

const HEAD = "a".repeat(40);
const MERGE_SHA = "b".repeat(40);

function check(
  name: string,
  status: "queued" | "in_progress" | "completed",
  conclusion: string | null,
) {
  return { name, status, conclusion, source: "check_run" as const };
}

function client(checks: ReturnType<typeof check>[]) {
  const getPullRequestMergeState = vi.fn(async () => ({
    number: 7,
    state: "open" as const,
    headSha: HEAD,
    draft: false,
    merged: false,
    mergeCommitSha: null,
    mergeable: true,
    mergeableState: "clean",
    baseRef: "main",
  }));
  const getCommitChecks = vi.fn(async () => ({ checks }));
  const mergePullRequest = vi.fn(async () => ({
    merged: true,
    sha: MERGE_SHA,
    message: "merged",
  }));
  return {
    getPullRequestMergeState,
    getCommitChecks,
    mergePullRequest,
  } as unknown as MergeClient & {
    getPullRequestMergeState: typeof getPullRequestMergeState;
    getCommitChecks: typeof getCommitChecks;
    mergePullRequest: typeof mergePullRequest;
  };
}

function input(github: MergeClient, repositoryId: string | null = null) {
  return {
    db,
    github,
    repositoryId,
    owner: "octo",
    name: "demo",
    pullNumber: 7,
    headSha: HEAD,
    signal: new AbortController().signal,
  };
}

let dir: string;
let sqlite: SqliteClient;
let db: SqliteClient["db"];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aprism-local-auto-merge-"));
  sqlite = createSqliteDatabase(join(dir, "app.db"));
  applySqliteMigrations(sqlite.raw, sqliteMigrations);
  db = sqlite.db;
});

afterEach(() => {
  sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("evaluateAutoMergeChecks", () => {
  it("requires completed and successful checks, honouring required names", () => {
    expect(
      evaluateAutoMergeChecks([check("ci", "completed", "success")], []),
    ).toEqual({ ok: true });
    expect(evaluateAutoMergeChecks([], [])).toMatchObject({
      ok: false,
      reason: "no_checks",
    });
    expect(
      evaluateAutoMergeChecks([check("ci", "in_progress", null)], []),
    ).toMatchObject({ ok: false, reason: "checks_pending" });
    expect(
      evaluateAutoMergeChecks([check("ci", "completed", "failure")], []),
    ).toMatchObject({ ok: false, reason: "checks_failed" });
    expect(
      evaluateAutoMergeChecks([check("lint", "completed", "success")], ["lint", "test"]),
    ).toMatchObject({ ok: false, reason: "required_checks_missing" });
    // 只要求必需检查时，其他检查失败不阻塞。
    expect(
      evaluateAutoMergeChecks(
        [check("lint", "completed", "success"), check("other", "completed", "failure")],
        ["lint"],
      ),
    ).toEqual({ ok: true });
  });
});

describe("maybeAutoMergePullRequest", () => {
  it("merges when checks are green and the PR is mergeable", async () => {
    await setSetting(db, "pr_auto_merge_enabled", "true");
    await setSetting(db, "pr_auto_merge_method", "rebase");
    const github = client([check("ci", "completed", "success")]);

    const outcome = await maybeAutoMergePullRequest(input(github));

    expect(outcome).toMatchObject({
      status: "merged",
      reason: "merged",
      method: "rebase",
      sha: MERGE_SHA,
    });
    expect(github.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(github.mergePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: "octo",
        name: "demo",
        pullNumber: 7,
        expectedHeadSha: HEAD,
        method: "rebase",
      }),
      expect.any(AbortSignal),
    );
  });

  it("does not merge while checks are pending or failed", async () => {
    await setSetting(db, "pr_auto_merge_enabled", "true");

    const pending = client([check("ci", "in_progress", null)]);
    await expect(
      maybeAutoMergePullRequest(input(pending)),
    ).resolves.toMatchObject({
      status: "skipped",
      reason: "checks_pending",
    });
    expect(pending.mergePullRequest).not.toHaveBeenCalled();

    const failed = client([check("ci", "completed", "failure")]);
    await expect(maybeAutoMergePullRequest(input(failed))).resolves.toMatchObject({
      status: "skipped",
      reason: "checks_failed",
    });
    expect(failed.mergePullRequest).not.toHaveBeenCalled();
  });

  it("does nothing when auto merge is disabled", async () => {
    const github = client([check("ci", "completed", "success")]);
    await expect(maybeAutoMergePullRequest(input(github))).resolves.toMatchObject({
      status: "skipped",
      reason: "disabled",
    });
    expect(github.getPullRequestMergeState).not.toHaveBeenCalled();
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("lets a repository override disable a globally enabled merge", async () => {
    await setSetting(db, "pr_auto_merge_enabled", "true");
    const repositoryId = "repo-1";
    const now = new Date();
    await db.insert(repositories).values({
      id: repositoryId,
      githubId: "local:octo/demo",
      owner: "octo",
      name: "demo",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(repositorySettings).values({
      repositoryId,
      key: "pr_auto_merge_enabled",
      value: "false",
      updatedAt: now,
    });

    const github = client([check("ci", "completed", "success")]);
    await expect(
      maybeAutoMergePullRequest(input(github, repositoryId)),
    ).resolves.toMatchObject({ status: "skipped", reason: "disabled" });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });

  it("skips instead of throwing when GitHub reports the PR is not mergeable", async () => {
    await setSetting(db, "pr_auto_merge_enabled", "true");
    const github = client([check("ci", "completed", "success")]);
    github.getPullRequestMergeState.mockResolvedValueOnce({
      number: 7,
      state: "open",
      headSha: HEAD,
      draft: false,
      merged: false,
      mergeCommitSha: null,
      mergeable: false,
      mergeableState: "dirty",
      baseRef: "main",
    });

    await expect(maybeAutoMergePullRequest(input(github))).resolves.toMatchObject({
      status: "skipped",
      reason: "not_mergeable",
    });
    expect(github.mergePullRequest).not.toHaveBeenCalled();
  });
});
