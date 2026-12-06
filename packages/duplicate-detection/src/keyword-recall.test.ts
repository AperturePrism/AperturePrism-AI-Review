import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { recallByKeyword } from "./keyword-recall.js";

/** 与 packages/database/migrations-sqlite 保持一致的 trigram 外部内容表 + 触发器。 */
function createDatabase(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    create table repositories (
      id text primary key not null,
      owner text not null,
      name text not null
    );
    create table issue_documents (
      id text primary key not null,
      repository_id text,
      issue_number integer not null,
      title text not null,
      body text not null,
      updated_at integer not null
    );
    create virtual table issue_documents_fts using fts5(
      title,
      body,
      content = 'issue_documents',
      content_rowid = 'rowid',
      tokenize = 'trigram'
    );
    create trigger issue_documents_fts_ai after insert on issue_documents begin
      insert into issue_documents_fts(rowid, title, body)
      values (new.rowid, new.title, new.body);
    end;
    create trigger issue_documents_fts_ad after delete on issue_documents begin
      insert into issue_documents_fts(issue_documents_fts, rowid, title, body)
      values ('delete', old.rowid, old.title, old.body);
    end;
    create trigger issue_documents_fts_au after update on issue_documents begin
      insert into issue_documents_fts(issue_documents_fts, rowid, title, body)
      values ('delete', old.rowid, old.title, old.body);
      insert into issue_documents_fts(rowid, title, body)
      values (new.rowid, new.title, new.body);
    end;
  `);
  return database;
}

function addRepository(database: DatabaseSync, id: string) {
  database
    .prepare("insert into repositories (id, owner, name) values (?, ?, ?)")
    .run(id, "acme", id);
}

function addDocument(
  database: DatabaseSync,
  input: {
    id: string;
    repositoryId: string;
    issueNumber: number;
    title: string;
    body: string;
    updatedAt?: number;
  },
) {
  database
    .prepare(
      `insert into issue_documents
        (id, repository_id, issue_number, title, body, updated_at)
       values (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      input.repositoryId,
      input.issueNumber,
      input.title,
      input.body,
      input.updatedAt ?? Date.now(),
    );
}

describe("recallByKeyword (SQLite FTS5)", () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = createDatabase();
    addRepository(database, "repo-a");
    addRepository(database, "repo-b");
  });

  afterEach(() => {
    database.close();
  });

  it("finds Chinese documents by substring", () => {
    addDocument(database, {
      id: "a1",
      repositoryId: "repo-a",
      issueNumber: 1,
      title: "数据库连接失败",
      body: "启动后仪表盘一直显示连接中断，无法恢复",
    });

    const byTitle = recallByKeyword(database, { text: "连接失败" });
    expect(byTitle.map((row) => row.issueNumber)).toEqual([1]);

    const byBody = recallByKeyword(database, { text: "连接中断" });
    expect(byBody.map((row) => row.issueNumber)).toEqual([1]);
  });

  it("finds English keywords case-insensitively", () => {
    addDocument(database, {
      id: "a1",
      repositoryId: "repo-a",
      issueNumber: 2,
      title: "Connection stalls",
      body: "request timeout after 30 seconds",
    });
    addDocument(database, {
      id: "a2",
      repositoryId: "repo-a",
      issueNumber: 3,
      title: "Login loop",
      body: "redirects forever",
    });

    expect(recallByKeyword(database, { text: "TIMEOUT" })).toHaveLength(1);
    expect(
      recallByKeyword(database, { text: "TIMEOUT" })[0]?.issueNumber,
    ).toBe(2);
  });

  it("filters by repositoryId", () => {
    addDocument(database, {
      id: "a1",
      repositoryId: "repo-a",
      issueNumber: 1,
      title: "timeout alpha",
      body: "",
    });
    addDocument(database, {
      id: "b1",
      repositoryId: "repo-b",
      issueNumber: 1,
      title: "timeout beta",
      body: "",
    });

    const rows = recallByKeyword(database, {
      text: "timeout",
      repositoryId: "repo-b",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.repositoryId).toBe("repo-b");
    expect(rows[0]?.repositoryFullName).toBe("acme/repo-b");
  });

  it("respects limit", () => {
    for (let number = 1; number <= 4; number += 1) {
      addDocument(database, {
        id: `a${number}`,
        repositoryId: "repo-a",
        issueNumber: number,
        title: `timeout ${number}`,
        body: "timeout again",
      });
    }

    expect(recallByKeyword(database, { text: "timeout", limit: 2 })).toHaveLength(
      2,
    );
    expect(recallByKeyword(database, { text: "timeout", limit: 500 })).toHaveLength(
      4,
    );
  });

  it("degrades queries shorter than 3 characters to LIKE", () => {
    addDocument(database, {
      id: "a1",
      repositoryId: "repo-a",
      issueNumber: 1,
      title: "页面连接异常",
      body: "刷新后连接断开",
    });
    addDocument(database, {
      id: "a2",
      repositoryId: "repo-a",
      issueNumber: 2,
      title: "登录失败",
      body: "密码错误",
    });

    const rows = recallByKeyword(database, { text: "连接" });
    expect(rows.map((row) => row.issueNumber)).toEqual([1]);
    expect(rows[0]?.excerpt).toBe("刷新后连接断开");
    expect(rows[0]?.reasons).toEqual(["text"]);
  });

  it("does not throw on FTS5 syntax characters", () => {
    addDocument(database, {
      id: "a1",
      repositoryId: "repo-a",
      issueNumber: 1,
      title: "C++ timeout",
      body: 'error "(unexpected)"',
    });

    expect(() =>
      recallByKeyword(database, { text: 'C++ "timeout" (error) OR *' }),
    ).not.toThrow();
    expect(() =>
      recallByKeyword(database, { text: '"\'; drop table issue_documents; --' }),
    ).not.toThrow();

    // 表仍然存在，说明输入没有被当作 SQL 执行。
    const count = database
      .prepare("select count(*) as n from issue_documents")
      .get();
    expect(Number(count?.n)).toBe(1);
  });

  it("returns rows shaped like the PostgreSQL recall candidates", () => {
    addDocument(database, {
      id: "a1",
      repositoryId: "repo-a",
      issueNumber: 7,
      title: "timeout in worker",
      body: "worker keeps timing out",
    });

    const [row] = recallByKeyword(database, { text: "timeout" });
    expect(row).toMatchObject({
      id: "a1",
      repositoryId: "repo-a",
      repositoryFullName: "acme/repo-a",
      issueNumber: 7,
      title: "timeout in worker",
      body: "worker keeps timing out",
      reasons: ["text"],
    });
    expect(typeof row?.score).toBe("number");
    expect(row?.score).toBeGreaterThan(0);
    expect(typeof row?.excerpt).toBe("string");
    expect(typeof row?.bm25).toBe("number");
  });
});
