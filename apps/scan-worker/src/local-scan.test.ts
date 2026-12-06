import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSqliteDatabase,
  type SqliteClient,
} from "../../../packages/database/src/sqlite/client.js";
import { migrateSqlite } from "../../../packages/database/src/sqlite/migrate.js";
import { findDuplicateCandidatesLocal } from "./local-scan.js";

function addRepository(client: SqliteClient, id: string) {
  client.raw
    .prepare(
      `insert into repositories (id, github_id, owner, name)
       values (?, ?, ?, ?)`,
    )
    .run(id, id, "acme", id);
}

function addDocument(
  client: SqliteClient,
  input: {
    id: string;
    repositoryId: string;
    issueNumber: number;
    title: string;
    body: string;
  },
) {
  client.raw
    .prepare(
      `insert into issue_documents
        (id, repository_id, issue_number, title, body, versions, error_codes, paths, languages, has_stack_trace, has_reproduction)
       values (?, ?, ?, ?, ?, '[]', '[]', '[]', '[]', 0, 0)`,
    )
    .run(
      input.id,
      input.repositoryId,
      input.issueNumber,
      input.title,
      input.body,
    );
}

describe("findDuplicateCandidatesLocal", () => {
  let client: SqliteClient;

  beforeEach(() => {
    client = createSqliteDatabase(":memory:");
    migrateSqlite(client.raw);
    addRepository(client, "repo-a");
    addRepository(client, "repo-b");
  });

  afterEach(() => {
    client.close();
  });

  it("returns candidates shaped like the server-side scan candidates", () => {
    addDocument(client, {
      id: "a1",
      repositoryId: "repo-a",
      issueNumber: 11,
      title: "数据库连接失败",
      body: "仪表盘一直显示连接中断",
    });

    const candidates = findDuplicateCandidatesLocal({
      database: client.raw,
      repositoryId: "repo-a",
      text: "连接失败",
    });

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      id: "a1",
      repositoryId: "repo-a",
      repositoryFullName: "acme/repo-a",
      issueNumber: 11,
      title: "数据库连接失败",
      reasons: ["text"],
    });
    expect(typeof candidates[0]?.score).toBe("number");
    expect(typeof candidates[0]?.body).toBe("string");
    expect(typeof candidates[0]?.excerpt).toBe("string");
  });

  it("filters candidates by repository", () => {
    addDocument(client, {
      id: "a1",
      repositoryId: "repo-a",
      issueNumber: 1,
      title: "timeout alpha",
      body: "",
    });
    addDocument(client, {
      id: "b1",
      repositoryId: "repo-b",
      issueNumber: 2,
      title: "timeout beta",
      body: "",
    });

    const scoped = findDuplicateCandidatesLocal({
      database: client.raw,
      repositoryId: "repo-a",
      text: "timeout",
    });
    expect(scoped.map((row) => row.issueNumber)).toEqual([1]);

    const all = findDuplicateCandidatesLocal({
      database: client.raw,
      repositoryId: null,
      text: "timeout",
    });
    expect(all.map((row) => row.repositoryId).sort()).toEqual([
      "repo-a",
      "repo-b",
    ]);
  });

  it("passes the limit through to keyword recall", () => {
    for (let number = 1; number <= 3; number += 1) {
      addDocument(client, {
        id: `a${number}`,
        repositoryId: "repo-a",
        issueNumber: number,
        title: `timeout ${number}`,
        body: "",
      });
    }

    expect(
      findDuplicateCandidatesLocal({
        database: client.raw,
        repositoryId: "repo-a",
        text: "timeout",
        limit: 2,
      }),
    ).toHaveLength(2);
  });
});
