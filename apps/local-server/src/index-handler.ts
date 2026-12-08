/**
 * 本地 index worker：把仓库 open issue 文档写入 SQLite issue_documents。
 *
 * 配置了 EMBEDDING_* 时额外写入向量列（JSON 数组）；未配置或请求失败时降级
 * 为纯关键词索引，不阻断整个 worker。FTS5 触发器会同步关键词索引。
 */
import { createHash } from "node:crypto";
import { createPatGithubClient } from "../../../packages/github-adapter/src/index.js";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import type { GitHubIssue } from "../../../packages/github-adapter/src/index.js";
import {
  findIssueDocumentHash,
  listRepositories,
  upsertIssueDocument,
  type IssueDocumentInput,
} from "./local-store.js";
import { readEmbeddingConfig, readGithubPat } from "./model-runtime.js";
import type { RuntimeLogger } from "./runtime.js";

export type LocalIndexHandlerOptions = {
  db: SqliteDatabase;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  logger?: RuntimeLogger;
};

const LANGUAGE_HINTS: readonly [string, RegExp][] = [
  ["typescript", /\b(?:interface|type)\s+\w+|\bimport\s+.+\s+from\s+["']/],
  ["javascript", /\b(?:const|let|var)\s+\w+\s*=|\bfunction\s*\w*\s*\(/],
  ["python", /\bdef\s+\w+\(|\bimport\s+\w+|\bfrom\s+\w+\s+import\b/],
  ["go", /\bfunc\s+\w+\(|\bpackage\s+\w+/],
  ["rust", /\bfn\s+\w+\(|let\s+mut\s+|\bimpl\s+/],
  ["java", /\bpublic\s+(?:class|static)|\bimport\s+java\./],
  ["sql", /\b(?:select|insert|update|delete)\s+.+\bfrom\b/i],
];

function unique(values: readonly string[], max: number): string[] {
  return [...new Set(values.filter((value) => value.length > 0))].slice(0, max);
}

function matchAll(text: string, pattern: RegExp, group = 1): string[] {
  const values: string[] = [];
  const regex = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (const match of text.matchAll(regex)) {
    const value = match[group] ?? match[0];
    if (typeof value === "string" && value.trim().length > 0) values.push(value.trim());
  }
  return values;
}

export function extractIssueKeywords(issue: GitHubIssue): Omit<
  IssueDocumentInput,
  "repositoryId" | "embedding"
> {
  const text = `${issue.title}\n${issue.body}`;
  const versions = unique(
    matchAll(text, /\bv?(\d+\.\d+(?:\.\d+)?)\b/),
    10,
  );
  const errorCodes = unique(
    matchAll(text, /\b(?:E\d{3,}|[A-Z][A-Z0-9_]{4,}_[A-Z0-9_]+|[A-Z]{2,}_ERROR)\b/),
    20,
  );
  const paths = unique(
    matchAll(
      text,
      /(?:[\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|kt|rb|php|c|h|cpp|cs|md|json|yaml|yml|sql)\b/,
    ),
    20,
  );
  const languages: string[] = [];
  for (const [language, pattern] of LANGUAGE_HINTS) {
    if (pattern.test(text)) languages.push(language);
  }
  const hasStackTrace =
    /\bat\s+[\w.$<>]+\s*\(/.test(text) ||
    /Traceback \(most recent call last\)/.test(text) ||
    /\bpanic:/.test(text);
  const hasReproduction = /(复现|重现|reproduce|steps to reproduce)/i.test(text);
  const contentHash = createHash("sha256").update(text, "utf8").digest("hex");

  return {
    issueNumber: issue.number,
    title: issue.title.slice(0, 1_000),
    body: issue.body.slice(0, 40_000),
    versions,
    errorCodes,
    paths,
    languages,
    hasStackTrace,
    hasReproduction,
    contentHash,
  };
}

type EmbeddingResponse = {
  data?: { embedding?: unknown }[];
};

async function embedText(
  options: LocalIndexHandlerOptions,
  text: string,
  signal: AbortSignal,
): Promise<string | null> {
  const config = readEmbeddingConfig(options.env);
  if (!config) return null;
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetchImpl(`${config.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({ model: config.model, input: text.slice(0, 8_000) }),
      signal: controller.signal,
    });
    if (!response.ok) {
      options.logger?.error("[local-index] embedding request failed", {
        status: response.status,
      });
      return null;
    }
    const parsed = (await response.json()) as EmbeddingResponse;
    const vector = parsed.data?.[0]?.embedding;
    if (
      !Array.isArray(vector) ||
      vector.length === 0 ||
      !vector.every((value) => typeof value === "number")
    ) {
      options.logger?.error("[local-index] embedding response was malformed");
      return null;
    }
    return JSON.stringify(vector);
  } catch (error) {
    if (signal.aborted) throw error;
    options.logger?.error("[local-index] embedding request crashed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** 构造 RuntimeHandlers.index：未配置 PAT 时抛出，由 runtime 记录 lastError。 */
export function createLocalIndexHandler(
  options: LocalIndexHandlerOptions,
): (signal: AbortSignal) => Promise<void> {
  return async (signal) => {
    const pat = await readGithubPat(options.db, options.env);
    if (!pat) throw new Error("index skipped: GITHUB_PAT is not configured");
    const repositories = await listRepositories(options.db);
    if (repositories.length === 0) return;

    const github = createPatGithubClient(pat, {
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    });
    const embeddingConfigured = readEmbeddingConfig(options.env) !== null;
    const failures: string[] = [];

    for (const repository of repositories) {
      signal.throwIfAborted();
      let issues: GitHubIssue[];
      try {
        issues = await github.listIssues(
          {
            installationId: "",
            owner: repository.owner,
            name: repository.name,
            state: "open",
            perPage: 50,
          },
          signal,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        const message = error instanceof Error ? error.message : String(error);
        failures.push(`${repository.owner}/${repository.name}: ${message}`);
        options.logger?.error("[local-index] failed to list issues", {
          repository: `${repository.owner}/${repository.name}`,
          error: message,
        });
        continue;
      }

      for (const issue of issues) {
        signal.throwIfAborted();
        const keywords = extractIssueKeywords(issue);
        const existing = await findIssueDocumentHash(
          options.db,
          repository.id,
          issue.number,
        );
        if (existing === keywords.contentHash) continue;

        const embedding = embeddingConfigured
          ? await embedText(
              options,
              `${issue.title}\n${issue.body}`,
              signal,
            )
          : null;
        await upsertIssueDocument(options.db, {
          repositoryId: repository.id,
          ...keywords,
          embedding,
        });
      }
    }
    if (failures.length > 0) {
      throw new Error(
        `index failed for ${failures.length}/${repositories.length} repositories: ${failures[0]}`,
      );
    }
  };
}
