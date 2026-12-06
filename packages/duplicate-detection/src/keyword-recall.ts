import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { RelatedIssueRow } from "./recall.js";

/**
 * 本地单机版的关键词召回。服务器版走 PostgreSQL 全文/向量召回
 * （见 recall.ts），本地版没有 pgvector，也没有 embedding 服务，因此把
 * 「重复检测/巡检」的候选召回降级为 SQLite FTS5（trigram）关键词召回。
 *
 * 返回结构与 PG 的 `RelatedIssueRow` 兼容（前端 /index/related 与巡检链路
 * 都认识这一形状），并额外附带正文摘要与 bm25 分值，供本地展示与轻量裁决。
 */
export type KeywordRecallRow = RelatedIssueRow & {
  /** 正文摘要：MATCH 用 FTS5 snippet，LIKE 降级用正文截断。 */
  excerpt: string;
  /** FTS5 bm25 分值（越小越相关）；LIKE 降级固定为 0。 */
  bm25: number;
};

export type KeywordRecallInput = {
  /** 用户输入（标题、正文或拼接文本）。 */
  text: string;
  /** 只召回指定仓库；为 null/undefined 时不限仓库。 */
  repositoryId?: string | null;
  /** 返回条数，默认 20，最大 100。 */
  limit?: number;
};

export type KeywordRecallOptions = {
  /** LIKE 降级时正文摘要的最大字符数，默认 240。 */
  excerptLength?: number;
};

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DEFAULT_EXCERPT_LENGTH = 240;
/** trigram 分词至少 3 个字符，短于该长度的查询无法走 MATCH。 */
const MIN_TRIGRAM_LENGTH = 3;
/** 词边界：空白与常见中英文标点，避免整句被当成一个短语。 */
const TERM_SPLIT = /[\s,，.。;；:：、!！?？()（）【】{}<>《》"'“”‘’]+/u;

const SELECT_COLUMNS = `
  d.id as id,
  d.repository_id as repositoryId,
  r.owner || '/' || r.name as repositoryFullName,
  d.issue_number as issueNumber,
  d.title as title,
  d.body as body`;

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_LIMIT);
}

/** 把一段文本拆成 FTS5 查询短语；返回 null 表示没有可用的 trigram 词。 */
function buildMatchQuery(text: string): string | null {
  const terms = text
    .split(TERM_SPLIT)
    .map((term) => term.trim())
    .filter((term) => [...term].length >= MIN_TRIGRAM_LENGTH);
  if (terms.length === 0) return null;
  // 加引号避免 FTS5 语法字符（* - + ( ) " 等）被解释成查询语法；
  // 短语内的双引号按 FTS5 规则用两个双引号转义。
  return terms
    .map((term) => `"${term.replace(/"/gu, '""')}"`)
    .join(" ");
}

/** 转义 LIKE 通配符，配合 `escape '\'` 使用。 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/gu, (match) => `\\${match}`);
}

function mapRows(
  rows: Record<string, unknown>[],
  score: number,
): KeywordRecallRow[] {
  return rows.map((row) => ({
    id: String(row.id ?? ""),
    repositoryId: row.repositoryId === null ? null : String(row.repositoryId),
    repositoryFullName:
      row.repositoryFullName === null ? null : String(row.repositoryFullName),
    issueNumber: Number(row.issueNumber ?? 0),
    score,
    reasons: ["text"] as const,
    title: String(row.title ?? ""),
    body: String(row.body ?? ""),
    excerpt: String(row.excerpt ?? ""),
    bm25: Number(row.bm25 ?? 0),
  }));
}

/** 按 bm25 绝对值归一化到 0..1；最相关的一条为 1。 */
function normalizeScores(rows: KeywordRecallRow[]): KeywordRecallRow[] {
  let max = 0;
  for (const row of rows) max = Math.max(max, Math.abs(row.bm25));
  if (max === 0) return rows;
  return rows.map((row) => ({
    ...row,
    score: Math.round((Math.abs(row.bm25) / max) * 100) / 100,
  }));
}

/**
 * 用 FTS5 trigram 做关键词召回。
 *
 * - 查询至少 3 个字符时走 `MATCH`，按 `bm25(issue_documents_fts)` 升序排序；
 * - 查询短于 3 个字符（trigram 无法匹配，中文两字词很常见）时降级为
 *   `title/body LIKE '%x%'`，返回结构与 MATCH 完全一致；
 * - 清洗输入（拆词 + 加引号 + 转义）避免用户输入触发 FTS5 语法错误，
 *   万一仍失败也降级到 LIKE，而不是把异常抛给巡检链路。
 */
export function recallByKeyword(
  database: DatabaseSync,
  input: KeywordRecallInput,
  options: KeywordRecallOptions = {},
): KeywordRecallRow[] {
  const text = input.text.trim();
  if (text.length === 0) return [];

  const limit = clampLimit(input.limit);
  const repositoryId =
    input.repositoryId === undefined || input.repositoryId === ""
      ? null
      : input.repositoryId;
  const excerptLength = Math.max(
    Math.trunc(options.excerptLength ?? DEFAULT_EXCERPT_LENGTH),
    1,
  );

  const matchQuery = buildMatchQuery(text);
  if (matchQuery !== null) {
    const rows = queryByMatch(database, matchQuery, repositoryId, limit);
    if (rows !== null) return normalizeScores(rows);
  }
  return queryByLike(database, text, repositoryId, limit, excerptLength);
}

/** 执行 MATCH 查询；FTS5 语法/分词异常时返回 null 交给 LIKE 降级。 */
function queryByMatch(
  database: DatabaseSync,
  matchQuery: string,
  repositoryId: string | null,
  limit: number,
): KeywordRecallRow[] | null {
  const params: SQLInputValue[] = [matchQuery];
  let repositoryFilter = "";
  if (repositoryId !== null) {
    repositoryFilter = "and d.repository_id = ?";
    params.push(repositoryId);
  }
  params.push(limit);

  const statement = `
    select ${SELECT_COLUMNS},
      snippet(issue_documents_fts, 1, '', '', '…', 32) as excerpt,
      bm25(issue_documents_fts) as bm25
    from issue_documents_fts
    join issue_documents d on d.rowid = issue_documents_fts.rowid
    left join repositories r on r.id = d.repository_id
    where issue_documents_fts match ?
      ${repositoryFilter}
    order by bm25 asc
    limit ?`;

  try {
    const rows = database.prepare(statement).all(...params);
    return mapRows(rows as Record<string, unknown>[], 0);
  } catch {
    return null;
  }
}

/** <3 字符或 MATCH 失败时的 LIKE 降级。 */
function queryByLike(
  database: DatabaseSync,
  text: string,
  repositoryId: string | null,
  limit: number,
  excerptLength: number,
): KeywordRecallRow[] {
  const pattern = `%${escapeLike(text)}%`;
  const params: SQLInputValue[] = [excerptLength, pattern, pattern];
  let repositoryFilter = "";
  if (repositoryId !== null) {
    repositoryFilter = "and d.repository_id = ?";
    params.push(repositoryId);
  }
  params.push(limit);

  const statement = `
    select ${SELECT_COLUMNS},
      substr(d.body, 1, ?) as excerpt,
      0 as bm25
    from issue_documents d
    left join repositories r on r.id = d.repository_id
    where (d.title like ? escape '\\' or d.body like ? escape '\\')
      ${repositoryFilter}
    order by d.updated_at desc, d.issue_number desc
    limit ?`;

  try {
    const rows = database.prepare(statement).all(...params);
    // 没有 bm25 可排序，给一个固定分表示「降级命中」，避免前端显示 0%。
    return mapRows(rows as Record<string, unknown>[], 0.5);
  } catch {
    return [];
  }
}
