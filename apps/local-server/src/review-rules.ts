/**
 * 单机模式的审核规则。全局正文和每个仓库的 Markdown 文件都留在 SQLite，
 * 不需要 GitHub 写权限，也不自动创建远端目录。
 */
import { createHash } from "node:crypto";
import { and, eq, or, sql } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import {
  repositorySettings,
  systemSettings,
} from "@apertureprism/database/sqlite/schema";
import { createSqliteSettingsStore } from "../../../packages/database/src/sqlite/settings-store.js";
import {
  BOOLEAN_DEFAULTS,
  MAX_GLOBAL_REVIEW_RULES_CHARS,
  resolveGlobalReviewRulesLimits,
} from "../../../packages/config/src/settings-registry.js";
import {
  MAX_RULE_FILE_CHARS,
  MAX_RULE_FILES,
} from "../../../packages/github-adapter/src/rules.js";
import {
  fetchPublicRuleSourceText,
  RuleSourceError,
} from "../../../packages/github-adapter/src/rule-source.js";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import {
  findRepositoryByFullName,
  findRepositoryById,
  getSetting,
  listRepositories,
  listSettingValues,
  type LocalRepository,
} from "./local-store.js";

const GLOBAL = "review_rules_global";
const ENABLED = "repo_rules_enabled";
const FILE_PREFIX = "review_rule_file:";
const fileLimits = {
  maxChars: MAX_RULE_FILE_CHARS,
  maxBytes: MAX_RULE_FILE_CHARS * 4,
};
type Limits = typeof fileLimits;
type Body = Record<string, unknown>;

export const RULES_BODY_MAX_BYTES = MAX_GLOBAL_REVIEW_RULES_CHARS * 6 + 1024;

function validateText(value: unknown, limits: Limits): string {
  if (typeof value !== "string")
    throw new LocalApiError(400, "invalid_content", "规则必须是文本");
  if (
    value.length > limits.maxChars ||
    Buffer.byteLength(value) > limits.maxBytes
  )
    throw new LocalApiError(
      413,
      "rules_too_large",
      `规则最多 ${limits.maxChars} 字符`,
    );
  if (
    Buffer.from(value).toString() !== value ||
    [...value].some((ch) => {
      const code = ch.charCodeAt(0);
      return (code < 32 && ![9, 10, 13].includes(code)) || code === 127;
    })
  )
    throw new LocalApiError(
      400,
      "invalid_content",
      "请使用不含二进制控制字符的 UTF-8 文本",
    );
  return value;
}

async function importText(url: unknown, limits: Limits) {
  if (typeof url !== "string" || !url.trim() || url.length > 4096)
    throw new LocalApiError(
      400,
      "invalid_url",
      "请提供不超过 4096 字符的规则 URL",
    );
  try {
    const result = await fetchPublicRuleSourceText(url, {
      ...limits,
      strictUtf8: true,
      rejectTruncation: true,
    });
    return {
      content: validateText(result.content, limits),
      sourceUrl: result.sourceUrl,
    };
  } catch (error) {
    if (error instanceof LocalApiError) throw error;
    if (error instanceof RuleSourceError) {
      const tooLarge =
        error.code === "character_limit" || error.code === "byte_limit";
      throw new LocalApiError(tooLarge ? 413 : 400, error.code, error.message);
    }
    throw new LocalApiError(
      502,
      "import_failed",
      "无法获取规则，请检查链接后重试",
    );
  }
}

function snapshot(
  row: { value: string; updatedAt: Date } | undefined,
  limits: Limits,
) {
  const content = row?.value ?? "";
  return {
    content,
    contentHash: createHash("sha256").update(content).digest("hex"),
    updatedAt: row?.updatedAt.toISOString() ?? null,
    canManage: true,
    ...limits,
  };
}

async function globalRules(
  db: SqliteDatabase,
  method: string,
  body: Body,
  actor: string,
) {
  const tier = await getSetting(db, "review_rules_global_tier");
  const limits = resolveGlobalReviewRulesLimits(tier ?? undefined);
  if (method === "POST") return importText(body.url, limits);
  const [row] = await db
    .select()
    .from(systemSettings)
    .where(eq(systemSettings.key, GLOBAL));
  const current = snapshot(row, limits);
  if (method === "GET") return current;

  const content = validateText(body.content, limits);
  const hash = body.expectedContentHash;
  if (
    Object.keys(body).length !== 2 ||
    typeof hash !== "string" ||
    !/^[0-9a-f]{64}$/i.test(hash)
  )
    throw new LocalApiError(400, "invalid_update", "请先读取当前规则版本");
  const conflict = new LocalApiError(
    409,
    "global_rules_conflict",
    "规则已更新，请重新加载",
  );
  if (current.contentHash !== hash.toLowerCase()) throw conflict;

  // 条件更新也覆盖首次并发保存，避免两次读取同一指纹后相互覆盖。
  const updatedAt = new Date();
  const [saved] = await db
    .insert(systemSettings)
    .values({ key: GLOBAL, value: content, updatedAt })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: { value: content, updatedAt },
      setWhere: eq(systemSettings.value, current.content),
    })
    .returning();
  if (!saved) throw conflict;
  const result = snapshot(saved, limits);
  await recordAudit(db, {
    actor,
    action: "review_rules_global.update",
    target: GLOBAL,
    detail: { length: content.length, contentHash: result.contentHash },
  });
  return result;
}

function enabled(value: string | undefined) {
  return value === undefined
    ? (BOOLEAN_DEFAULTS[ENABLED] ?? true)
    : value === "true";
}

// 列表只读取开关和文件名，避免将所有仓库的规则正文都加载到手机内存。
async function ruleIndex(db: SqliteDatabase, id?: string) {
  const { repositoryId, key, value } = repositorySettings;
  const rows = await db
    .select({
      repositoryId,
      key,
      flag: sql<string | null>`case when ${key} = ${ENABLED} then ${value} end`,
    })
    .from(repositorySettings)
    .where(
      and(
        id ? eq(repositoryId, id) : undefined,
        or(eq(key, ENABLED), sql`${key} glob ${FILE_PREFIX + "*"}`),
      ),
    )
    .orderBy(key);
  const index = new Map<string, { flag?: string; names: string[] }>();
  for (const row of rows) {
    const item = index.get(row.repositoryId) ?? { names: [] as string[] };
    if (row.flag !== null) item.flag = row.flag;
    else item.names.push(row.key.slice(FILE_PREFIX.length));
    index.set(row.repositoryId, item);
  }
  return index;
}

function summary(
  repo: LocalRepository,
  index: Awaited<ReturnType<typeof ruleIndex>>,
  fallback: string | undefined,
) {
  const rules = index.get(repo.id);
  const names = rules?.names ?? [];
  return {
    id: repo.id,
    owner: repo.owner,
    name: repo.name,
    fullName: `${repo.owner}/${repo.name}`,
    enabled: enabled(rules?.flag ?? fallback),
    hasRulesDir: names.length > 0,
    files: names.map((name) => ({ name, path: name })),
  };
}

function fileName(path: unknown): string {
  if (
    typeof path !== "string" ||
    path.length > 200 ||
    !/^[^/\\]+\.md$/i.test(path) ||
    path.includes("..") ||
    /\p{Cc}/u.test(path)
  )
    throw new LocalApiError(400, "invalid_path", "请使用单个 .md 文件名");
  return path;
}

export type ReviewRulesRequest = {
  method: string;
  url: URL;
  actor: string;
  body: Body;
};

export async function handleReviewRules(
  db: SqliteDatabase,
  { method, url, actor, body }: ReviewRulesRequest,
) {
  const path = url.pathname;
  if (
    (path === "/repo-rules/global" && (method === "GET" || method === "PUT")) ||
    (path === "/repo-rules/global/from-url" && method === "POST")
  )
    return globalRules(db, method, body, actor);

  const fallback = (await getSetting(db, ENABLED)) ?? undefined;
  if (path === "/repo-rules" && method === "GET") {
    const repos = await listRepositories(db);
    const index = await ruleIndex(db);
    return { items: repos.map((repo) => summary(repo, index, fallback)) };
  }

  const match = /^\/repo-rules\/([^/]+)(?:\/(file|from-url))?$/.exec(path);
  const setting = /^\/repositories\/([^/]+)\/settings$/.exec(path);
  const rawId = match?.[1] ?? setting?.[1];
  if (!rawId || rawId === "global") throw new LocalApiError(404, "not_found");
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    throw new LocalApiError(400, "invalid_repository_id");
  }
  const repo = await findRepositoryById(db, id);
  if (!repo) throw new LocalApiError(404, "repository_not_found");
  const store = createSqliteSettingsStore(db);
  if (setting && method === "PUT") {
    const value = body.value;
    if (
      body.key !== ENABLED ||
      (value !== "true" && value !== "false" && value !== null)
    )
      throw new LocalApiError(400, "invalid_repository_setting");
    await store.setRepositorySetting(id, ENABLED, value);
    await recordAudit(db, {
      actor,
      action: "repository.settings.update",
      target: id,
      detail: { key: ENABLED, value },
    });
    return { status: "ok" };
  }
  const action = match?.[2];
  if (!action && method === "GET")
    return {
      ...summary(repo, await ruleIndex(db, id), fallback),
      ref: "local",
    };
  const importing = action === "from-url" && method === "POST";
  if (
    !importing &&
    !(action === "file" && ["GET", "PUT", "DELETE"].includes(method))
  )
    throw new LocalApiError(404, "not_found");

  const writing = importing || method === "PUT";
  const name = fileName(writing ? body.path : url.searchParams.get("path"));
  if (!writing) {
    const content = await store.getRepositorySetting(id, FILE_PREFIX + name);
    if (content === null) throw new LocalApiError(404, "rule_file_not_found");
    if (method === "GET") return { path: name, content };
  }
  const value = importing
    ? (await importText(body.url, fileLimits)).content
    : writing
      ? validateText(body.content, fileLimits)
      : null;
  if (writing) {
    const names = (await ruleIndex(db, id)).get(id)?.names ?? [];
    if (names.length >= MAX_RULE_FILES && !names.includes(name))
      throw new LocalApiError(
        400,
        "too_many_files",
        `每个仓库最多 ${MAX_RULE_FILES} 个规则文件`,
      );
  }
  await store.setRepositorySetting(id, FILE_PREFIX + name, value);
  await recordAudit(db, {
    actor,
    action: writing ? "review_rules_file.save" : "review_rules_file.delete",
    target: id,
    detail: { length: value?.length ?? 0 },
  });
  return { status: "ok" };
}

/** 仓库开关只控制仓库文件。全局规则独立生效，每次新任务都重新读取。 */
export async function loadLocalReviewRules(
  db: SqliteDatabase,
  fullName: string,
) {
  const settings = await listSettingValues(db, [GLOBAL, ENABLED]);
  const global = settings.get(GLOBAL)?.slice(0, MAX_GLOBAL_REVIEW_RULES_CHARS);
  const parts = global?.trim() ? [`## 全局审核规则\n${global}`] : [];
  const repo = await findRepositoryByFullName(db, fullName);
  if (repo) {
    const store = createSqliteSettingsStore(db);
    const override = await store.getRepositorySetting(repo.id, ENABLED);
    if (enabled(override ?? settings.get(ENABLED))) {
      const { key, value, repositoryId } = repositorySettings;
      const files = await db
        .select({ key, value })
        .from(repositorySettings)
        .where(
          and(eq(repositoryId, repo.id), sql`${key} glob ${FILE_PREFIX + "*"}`),
        )
        .orderBy(key)
        .limit(MAX_RULE_FILES);
      for (const file of files) {
        if (file.value.trim())
          parts.push(
            `### ${file.key.slice(FILE_PREFIX.length)}\n${file.value.slice(0, MAX_RULE_FILE_CHARS)}`,
          );
      }
    }
  }
  return parts.join("\n\n");
}
