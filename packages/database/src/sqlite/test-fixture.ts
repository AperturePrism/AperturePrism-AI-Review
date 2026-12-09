import { DatabaseSync } from "node:sqlite";

/**
 * 本地测试用的最小 SQLite 库。
 *
 * 只建关键词召回/本地索引需要的表与 FTS5 外部内容索引，不依赖
 * `client.ts` / 迁移文件，避免测试对其他 PR 的目录结构产生耦合。
 */
export function createSqliteTestDatabase(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    create table repositories (
      id text primary key not null,
      github_id text not null,
      owner text not null,
      name text not null
    );

    create table issue_documents (
      id text primary key not null,
      repository_id text references repositories(id) on delete cascade,
      issue_number integer not null,
      title text not null,
      body text not null default '',
      versions text not null default '[]',
      error_codes text not null default '[]',
      paths text not null default '[]',
      languages text not null default '[]',
      has_stack_trace integer not null default 0,
      has_reproduction integer not null default 0,
      content_hash text,
      embedding text,
      indexed_at integer,
      created_at integer,
      updated_at integer not null default 0,
      unique (repository_id, issue_number)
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
