import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteDatabase, type SqliteClient } from "./client.js";
import { migrateSqlite } from "./migrate.js";
import { repositories } from "./schema.js";
import {
  createSqliteSettingsStore,
  type SqliteSettingsStore,
} from "./settings-store.js";

const repositoryId = "repo-settings";

describe("sqlite 设置存储", () => {
  let client: SqliteClient;
  let store: SqliteSettingsStore;

  beforeEach(async () => {
    client = createSqliteDatabase(":memory:");
    migrateSqlite(client.raw);
    store = createSqliteSettingsStore(client.db);
    await client.db.insert(repositories).values({
      id: repositoryId,
      githubId: "9001",
      owner: "acme",
      name: "settings",
    });
  });

  afterEach(() => {
    client.close();
  });

  it("system_settings 读取、写入与覆盖", async () => {
    expect(await store.getSetting("missing")).toBeNull();

    await store.setSetting("review.enabled", "true");
    expect(await store.getSetting("review.enabled")).toBe("true");

    await store.setSetting("review.enabled", "false");
    expect(await store.getSetting("review.enabled")).toBe("false");

    await store.setSetting("review.mode", JSON.stringify({ level: "strict" }));
    expect(await store.listSettings()).toEqual(
      new Map([
        ["review.enabled", "false"],
        ["review.mode", JSON.stringify({ level: "strict" })],
      ]),
    );
  });

  it("repository_settings 覆盖、覆盖更新与删除", async () => {
    expect(await store.getRepositorySetting(repositoryId, "scan.enabled")).toBe(
      null,
    );

    await store.setRepositorySetting(repositoryId, "scan.enabled", "true");
    expect(await store.getRepositorySetting(repositoryId, "scan.enabled")).toBe(
      "true",
    );

    await store.setRepositorySetting(repositoryId, "scan.enabled", "false");
    expect(await store.getRepositorySetting(repositoryId, "scan.enabled")).toBe(
      "false",
    );

    await store.setRepositorySetting(repositoryId, "scan.interval", "60");
    expect(await store.listRepositorySettings(repositoryId)).toEqual(
      new Map([
        ["scan.enabled", "false"],
        ["scan.interval", "60"],
      ]),
    );

    await store.setRepositorySetting(repositoryId, "scan.enabled", null);
    expect(await store.getRepositorySetting(repositoryId, "scan.enabled")).toBe(
      null,
    );
    expect(await store.listRepositorySettings(repositoryId)).toEqual(
      new Map([["scan.interval", "60"]]),
    );
  });

  it("空字符串覆盖与不存在是两种状态", async () => {
    await store.setSetting("empty", "");
    expect(await store.getSetting("empty")).toBe("");

    await store.setRepositorySetting(repositoryId, "empty", "");
    expect(await store.getRepositorySetting(repositoryId, "empty")).toBe("");
  });
});
