import { randomUUID } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { IssueSignals } from "../../../packages/duplicate-detection/src/index.js";

/**
 * 本地单机版索引适配：
 * - 不生成 embedding（本地没有 embedding 服务，SQLite 也没有向量列）；
 * - 只写 `issue_documents`，FTS5 由迁移里的触发器自动同步。
 *
 * 服务器版索引链路（apps/index-worker/src/main.ts）保持不变。
 */

/**
 * 是否跳过 embedding。local 模式恒为 true：本地召回改走 FTS5 关键词，
 * 生成向量既无必要也会让离线安装依赖外部服务。
 */
export function shouldSkipEmbedding(runtime: "server" | "local"): boolean {
  return runtime === "local";
}

export type LocalIssueDocument = {
  repositoryId: string | null;
  issueNumber: number;
  title: string;
  body: string;
  signals: IssueSignals;
  contentHash?: string | null;
};

/**
 * 写入/更新一条索引文档。字段与服务器版 `indexIssueDocument` 的最小集合一致
 * （仓库、编号、标题、正文、信号、内容哈希），但不写 embedding。
 */
export function upsertIssueDocumentLocal(
  database: DatabaseSync,
  doc: LocalIssueDocument,
): void {
  const now = Date.now();
  const params: SQLInputValue[] = [
    randomUUID(),
    doc.repositoryId,
    doc.issueNumber,
    doc.title,
    doc.body,
    JSON.stringify(doc.signals.versions),
    JSON.stringify(doc.signals.errorCodes),
    JSON.stringify(doc.signals.paths),
    JSON.stringify(doc.signals.languages),
    doc.signals.hasStackTrace ? 1 : 0,
    doc.signals.hasReproduction ? 1 : 0,
    doc.contentHash ?? null,
    now,
    now,
  ];

  database
    .prepare(
      `insert into issue_documents
        (id, repository_id, issue_number, title, body, versions, error_codes, paths, languages, has_stack_trace, has_reproduction, content_hash, indexed_at, updated_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict (repository_id, issue_number) do update set
        title = excluded.title,
        body = excluded.body,
        versions = excluded.versions,
        error_codes = excluded.error_codes,
        paths = excluded.paths,
        languages = excluded.languages,
        has_stack_trace = excluded.has_stack_trace,
        has_reproduction = excluded.has_reproduction,
        content_hash = excluded.content_hash,
        updated_at = excluded.updated_at`,
    )
    .run(...params);
}
