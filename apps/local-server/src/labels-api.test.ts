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
import {
  deleteLabelRule,
  listLabelRules,
  readLabelRules,
  saveLabelRule,
} from "./labels-api.js";

describe("labels-api", () => {
  let dir: string;
  let client: SqliteClient;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aprism-local-labels-"));
    client = createSqliteDatabase(join(dir, "app.db"));
    applySqliteMigrations(client.raw, sqliteMigrations);
  });

  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("首次读取写入默认规则，并返回可用前缀", async () => {
    const result = await listLabelRules(client.db);
    expect(result.items.map((item) => item.key)).toContain("category:bug");
    expect(result.prefixes).toEqual(["category", "severity", "priority", "quality"]);
    // 再读一次不会重复写入。
    const again = await listLabelRules(client.db);
    expect(again.items).toHaveLength(result.items.length);
  });

  it("保存会新增或覆盖规则，label 为空表示删除", async () => {
    await saveLabelRule(client.db, { key: "priority:P1", label: "urgent" }, "admin");
    await saveLabelRule(client.db, { key: "priority:P1", label: "p1", enabled: false });
    expect(await readLabelRules(client.db)).toEqual([
      { key: "priority:P1", label: "p1", enabled: false },
    ]);

    await saveLabelRule(client.db, { key: "priority:P1", label: "" });
    expect(await readLabelRules(client.db)).toEqual([]);
  });

  it("缺少 key 返回 400；删除不存在的规则返回 404", async () => {
    await expect(saveLabelRule(client.db, { label: "x" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(deleteLabelRule(client.db, "nope")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("按 key 删除已有规则", async () => {
    await saveLabelRule(client.db, { key: "severity:S1", label: "critical" });
    await expect(deleteLabelRule(client.db, "severity:S1")).resolves.toEqual({
      status: "ok",
    });
    expect(await readLabelRules(client.db)).toEqual([]);
  });
});
