import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSqliteDatabase,
  type SqliteClient,
} from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import { sqliteMigrations } from "./migrations.generated.js";
import { ensureRepository } from "./local-store.js";
import {
  consolidateRepoMemory,
  getRepoMemorySummary,
  parseConsolidation,
  writeReflection,
} from "./local-memory.js";

describe("local repo memory", () => {
  let dir: string;
  let client: SqliteClient;
  let repositoryId: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "aprism-local-memory-"));
    client = createSqliteDatabase(join(dir, "app.db"));
    applySqliteMigrations(client.raw, sqliteMigrations);
    const repository = await ensureRepository(client.db, "octo/demo");
    repositoryId = repository?.id ?? "";
  });

  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function addReflections(count: number): Promise<void> {
    for (let index = 1; index <= count; index += 1) {
      await writeReflection(client.db, {
        repositoryId,
        title: `Issue #${index}`,
        content: "摘要",
        sourceType: "issue_analysis",
        sourceRef: `#${index}`,
      });
    }
  }

  it("keeps raw reflections out of the summary", async () => {
    await addReflections(1);
    await expect(getRepoMemorySummary(client.db, repositoryId)).resolves.toBeUndefined();
  });

  it("does nothing below the threshold", async () => {
    await addReflections(2);
    let called = false;
    const written = await consolidateRepoMemory(client.db, repositoryId, async () => {
      called = true;
      return "[]";
    });
    expect(written).toBe(0);
    expect(called).toBe(false);
  });

  it("merges reflections into rules and feeds them back", async () => {
    await addReflections(5);
    const answer = JSON.stringify([
      { title: "错误必须处理", content: "异步逻辑不得吞错", kind: "rule" },
      { title: "", content: "无标题会被丢弃", kind: "rule" },
    ]);
    const written = await consolidateRepoMemory(
      client.db,
      repositoryId,
      async () => answer,
    );
    expect(written).toBe(1);
    await expect(getRepoMemorySummary(client.db, repositoryId)).resolves.toContain(
      "[规则] 错误必须处理",
    );
    // 反思已标记合并，不会重复触发。
    await expect(
      consolidateRepoMemory(client.db, repositoryId, async () => answer),
    ).resolves.toBe(0);
  });

  it("keeps reflections pending when the model output is unusable", async () => {
    await addReflections(5);
    await expect(
      consolidateRepoMemory(client.db, repositoryId, async () => "not json"),
    ).resolves.toBe(0);
    const answer = JSON.stringify([
      { title: "恢复后可合并", content: "反思仍待处理", kind: "knowledge" },
    ]);
    await expect(
      consolidateRepoMemory(client.db, repositoryId, async () => answer),
    ).resolves.toBe(1);
  });

  it("parses at most three valid entries", () => {
    const entries = Array.from({ length: 5 }, (_, index) => ({
      title: `t${index}`,
      content: "c",
      kind: "knowledge",
    }));
    expect(parseConsolidation(JSON.stringify(entries))).toHaveLength(3);
    expect(parseConsolidation("{}")).toEqual([]);
  });
});
