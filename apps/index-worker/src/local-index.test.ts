import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { createSqliteTestDatabase } from "../../../packages/database/src/sqlite/test-fixture.js";
import {
  recallByKeyword,
  type IssueSignals,
} from "../../../packages/duplicate-detection/src/index.js";
import {
  shouldSkipEmbedding,
  upsertIssueDocumentLocal,
} from "./local-index.js";

const signals: IssueSignals = {
  versions: ["1.2.3"],
  errorCodes: ["E_CONN"],
  paths: ["src/db.ts"],
  languages: ["ts"],
  hasStackTrace: true,
  hasReproduction: false,
  templateFields: [],
};

describe("local index adapter", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = createSqliteTestDatabase();
    db.prepare(
      `insert into repositories (id, github_id, owner, name)
         values (?, ?, ?, ?)`,
    ).run("repo-a", "1", "acme", "api");
  });

  afterEach(() => {
    db.close();
  });

  it("skips embeddings only in local runtime", () => {
    expect(shouldSkipEmbedding("local")).toBe(true);
    expect(shouldSkipEmbedding("server")).toBe(false);
  });

  it("makes a newly upserted document immediately searchable via FTS", () => {
    upsertIssueDocumentLocal(db, {
      repositoryId: "repo-a",
      issueNumber: 1,
      title: "数据库连接失败",
      body: "启动后仪表盘一直显示连接中断",
      signals,
      contentHash: "hash-1",
    });

    const rows = recallByKeyword(db, {
      text: "连接失败",
      repositoryId: "repo-a",
    });
    expect(rows.map((row) => row.issueNumber)).toEqual([1]);
    expect(rows[0]?.repositoryFullName).toBe("acme/api");
  });

  it("updates an existing document and refreshes the FTS index", () => {
    upsertIssueDocumentLocal(db, {
      repositoryId: "repo-a",
      issueNumber: 1,
      title: "数据库连接失败",
      body: "启动后仪表盘一直显示连接中断",
      signals,
      contentHash: "hash-1",
    });
    upsertIssueDocumentLocal(db, {
      repositoryId: "repo-a",
      issueNumber: 1,
      title: "登录循环",
      body: "页面反复跳转到登录页",
      signals,
      contentHash: "hash-2",
    });

    const count = db.prepare("select count(*) as n from issue_documents").get();
    expect(Number(count?.n)).toBe(1);

    expect(recallByKeyword(db, { text: "连接失败" })).toHaveLength(0);
    expect(
      recallByKeyword(db, { text: "登录循环" }).map((row) => row.issueNumber),
    ).toEqual([1]);
  });
});
