import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteDatabase, type SqliteClient } from "./client.js";
import { migrateSqlite } from "./migrate.js";
import { issueDocuments, repositories } from "./schema.js";

describe("sqlite 方言层", () => {
  let client: SqliteClient;

  beforeEach(() => {
    client = createSqliteDatabase(":memory:");
    migrateSqlite(client.raw);
  });

  afterEach(() => {
    client.close();
  });

  it("重复迁移幂等", () => {
    expect(migrateSqlite(client.raw)).toEqual([]);
  });

  it("文件路径数据库启用 WAL", () => {
    const dir = mkdtempSync(join(tmpdir(), "sqlite-dialect-"));
    const instance = createSqliteDatabase(join(dir, "test.db"));
    try {
      migrateSqlite(instance.raw);
      const mode = instance.raw.prepare("PRAGMA journal_mode").get();
      expect(String(mode?.journal_mode)).toBe("wal");
      const count = instance.raw
        .prepare("SELECT count(*) AS n FROM __sqlite_migrations")
        .get();
      expect(count?.n).toBe(3);
    } finally {
      instance.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("关联表往返 json / boolean / timestamp_ms", async () => {
    const now = new Date("2026-01-02T03:04:05.123Z");
    const [repo] = await client.db
      .insert(repositories)
      .values({
        id: "repo-1",
        githubId: "100",
        owner: "acme",
        name: "demo",
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    expect(repo?.createdAt).toEqual(now);

    await client.db.insert(issueDocuments).values({
      id: "doc-1",
      repositoryId: "repo-1",
      issueNumber: 7,
      title: "启动失败",
      body: "应用启动时无法启动服务，报错 stack trace",
      versions: ["1.2.3"],
      errorCodes: ["E42"],
      paths: ["src/main.ts"],
      languages: ["typescript"],
      hasStackTrace: true,
      hasReproduction: false,
      indexedAt: now,
      updatedAt: now,
    });

    const [doc] = await client.db.select().from(issueDocuments);
    expect(doc?.repositoryId).toBe("repo-1");
    expect(doc?.versions).toEqual(["1.2.3"]);
    expect(doc?.errorCodes).toEqual(["E42"]);
    expect(doc?.paths).toEqual(["src/main.ts"]);
    expect(doc?.languages).toEqual(["typescript"]);
    expect(doc?.hasStackTrace).toBe(true);
    expect(doc?.hasReproduction).toBe(false);
    expect(doc?.indexedAt).toEqual(now);
  });

  it("FTS5 中文子串命中", async () => {
    const [repo] = await client.db
      .insert(repositories)
      .values({ id: "repo-2", githubId: "200", owner: "acme", name: "fts" })
      .returning();
    expect(repo?.id).toBe("repo-2");

    await client.db.insert(issueDocuments).values({
      id: "doc-2",
      repositoryId: "repo-2",
      issueNumber: 9,
      title: "服务异常",
      body: "应用启动时无法启动服务，堆栈信息如下",
      versions: [],
      errorCodes: [],
      paths: [],
      languages: [],
      hasStackTrace: true,
      hasReproduction: false,
      indexedAt: new Date(),
      updatedAt: new Date(),
    });

    const hits = client.raw
      .prepare(
        "SELECT rowid FROM issue_documents_fts WHERE issue_documents_fts MATCH ?",
      )
      .all('"无法启动"');
    expect(hits.length).toBe(1);

    const misses = client.raw
      .prepare(
        "SELECT rowid FROM issue_documents_fts WHERE issue_documents_fts MATCH ?",
      )
      .all('"不存在的词"');
    expect(misses.length).toBe(0);
  });

  it("外键约束生效", async () => {
    await expect(
      client.db.insert(issueDocuments).values({
        id: "doc-3",
        repositoryId: "missing-repo",
        issueNumber: 1,
        title: "t",
        body: "b",
        versions: [],
        errorCodes: [],
        paths: [],
        languages: [],
        hasStackTrace: false,
        hasReproduction: false,
        indexedAt: new Date(),
        updatedAt: new Date(),
      }),
    ).rejects.toThrow();
  });
});
