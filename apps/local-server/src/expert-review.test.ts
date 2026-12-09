import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSqliteDatabase,
  type SqliteClient,
} from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import type { ModelRuntime } from "./model-runtime.js";
import { sqliteMigrations } from "./migrations.generated.js";
import { setSetting } from "./local-store.js";
import { isExpertTeamEnabled, reviewWithExpertTeam } from "./expert-review.js";

const EXPERT_ANSWER = JSON.stringify({
  summary: "发现一处问题",
  findings: [
    { file: "src/a.ts", line: 3, severity: "warning", message: "未处理错误", why: "吞错" },
  ],
});

const LEAD_ANSWER = JSON.stringify({
  contractVersion: "pr-review/v1",
  summary: "合并后的结论",
  changedFileCount: 1,
  additions: 2,
  deletions: 0,
  overallTone: "comment",
  findings: [
    {
      rule: "missing-error-handling",
      severity: "medium",
      file: "src/a.ts",
      message: "未处理错误",
      evidence: "+ await run()",
      impact: "错误被吞掉",
      confidence: 0.7,
      suggestion: "显式处理错误",
      afterLine: 3,
    },
  ],
});

function fakeRuntime(leadAnswer: string): { model: ModelRuntime; leadCalls: () => number } {
  let leadCalls = 0;
  const candidate = { provider: "local", model: "m", accountName: "local" };
  return {
    leadCalls: () => leadCalls,
    model: {
      configured: true,
      source: "environment",
      provider: "local",
      model: "m",
      candidates: [candidate],
      missing: [],
      adapters: new Map([
        [
          "local",
          {
            provider: "local",
            invoke: async (_candidate, request) => {
              const system = request.messages[0]?.content ?? "";
              const isLead = system.includes("代码审查主编");
              if (isLead) leadCalls += 1;
              return {
                content: isLead ? leadAnswer : EXPERT_ANSWER,
                usage: { inputTokens: 1, outputTokens: 1 },
              };
            },
          },
        ],
      ]),
    },
  };
}

describe("local expert team", () => {
  let dir: string;
  let client: SqliteClient;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aprism-local-experts-"));
    client = createSqliteDatabase(join(dir, "app.db"));
    applySqliteMigrations(client.raw, sqliteMigrations);
  });

  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is off by default and follows agent_team_enabled", async () => {
    await expect(isExpertTeamEnabled(client.db)).resolves.toBe(false);
    await setSetting(client.db, "agent_team_enabled", "true");
    await expect(isExpertTeamEnabled(client.db)).resolves.toBe(true);
  });

  it("merges expert conclusions into the local review contract", async () => {
    const { model, leadCalls } = fakeRuntime(LEAD_ANSWER);
    const review = await reviewWithExpertTeam(
      model,
      { rendered: "diff --git a/src/a.ts b/src/a.ts\n+ await run()" },
      new AbortController().signal,
    );
    expect(review?.summary).toBe("合并后的结论");
    expect(review?.findings).toHaveLength(1);
    expect(leadCalls()).toBeGreaterThanOrEqual(1);
  });

  it("returns null when the lead never produces a valid review", async () => {
    const { model } = fakeRuntime("not json");
    await expect(
      reviewWithExpertTeam(model, { rendered: "diff" }, new AbortController().signal),
    ).resolves.toBeNull();
  });
});
