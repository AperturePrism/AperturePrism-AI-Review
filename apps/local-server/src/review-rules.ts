/**
 * 单机模式的审核规则。全局正文和每个仓库的 Markdown 文件都留在 SQLite；
 * 仓库规则文件在保存/删除后还会镜像到仓库默认分支的 `.apertureprism/rules/`，
 * 让 APP 与本仓库里的规则文件保持一致（镜像失败不回滚本地保存）。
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
  REPO_RULES_DIR,
  createPatGithubClient,
  fetchRepoRules,
  type GitHubClient,
} from "../../../packages/github-adapter/src/index.js";
import {
  fetchPublicRuleSourceText,
  RuleSourceError,
} from "../../../packages/github-adapter/src/rule-source.js";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import { readGithubPat } from "./model-runtime.js";
import {
  findRepositoryByFullName,
  findRepositoryById,
  getSetting,
  listRepositories,
  listSettingValues,
  splitRepositoryFullName,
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

function timedOut(error: unknown): boolean {
  let current = error;
  const seen = new Set<unknown>();
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const value = current as {
      name?: unknown;
      code?: unknown;
      cause?: unknown;
    };
    if (
      value.name === "TimeoutError" ||
      value.code === "ETIMEDOUT" ||
      value.code === "ESOCKETTIMEDOUT" ||
      value.code === "UND_ERR_CONNECT_TIMEOUT"
    )
      return true;
    if (seen.size >= 8) break;
    current = value.cause;
  }
  return false;
}

/** RuleSourceError 的原因文案是英文；这里按 code 换成用户能自己改正的中文提示。 */
function importDetail(error: RuleSourceError, limits: Limits): string {
  switch (error.code) {
    case "invalid_url":
      return "请填写不含账号密码的公开 HTTP(S) 链接";
    case "non_public_url":
      return "该链接解析到了内网或保留地址（常见于本机代理、DNS 劫持），请换用公网可直接访问的链接";
    case "redirect_limit":
      return "链接跳转次数过多，请直接填写最终的文件地址";
    case "protocol_upgrade":
      return "不支持 WebSocket 等协议升级链接，请使用普通文本链接";
    case "http_error":
      return error.status === undefined
        ? "链接返回了错误状态码，请确认它是可直接访问的文本文件"
        : `链接返回 HTTP ${error.status}，请确认链接公开可访问、不指向需要登录的页面`;
    case "unsupported_response":
      return "链接返回的不是纯文本（Content-Type 不是 text/* 或被压缩），请改用 raw 纯文本地址";
    case "invalid_utf8":
      return "链接内容不是有效的 UTF-8 文本，请改用纯文本文件";
    case "byte_limit":
    case "character_limit":
      return `规则内容超过上限：最多 ${limits.maxChars} 字符`;
    default:
      return "无法导入规则，请稍后重试";
  }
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
      throw new LocalApiError(
        tooLarge ? 413 : 400,
        error.code,
        importDetail(error, limits),
      );
    }
    // 剩下的都是 DNS/连接/超时这类网络层失败：区分开，避免统一报「无法获取规则」。
    if (timedOut(error))
      throw new LocalApiError(
        504,
        "import_timeout",
        "读取规则链接超时，请检查设备网络，或确认该链接在当前网络下可访问后重试",
      );
    throw new LocalApiError(
      502,
      "import_failed",
      "无法连接规则链接：DNS 解析或网络连接失败，请检查设备网络/代理，或换用可访问的镜像链接",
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

/** 规则文件镜像到仓库的结果；只用于界面提示，不影响本地保存是否成功。 */
export type RuleFileRepoSync =
  | {
      status: "synced";
      path: string;
      action: "created" | "updated" | "deleted";
    }
  | { status: "skipped"; reason: "github_pat_missing" | "repo_file_not_found" | "unchanged" }
  | { status: "failed"; reason: string; detail?: string };

export type ReviewRulesDeps = {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
};

async function defaultBranch(
  github: GitHubClient,
  owner: string,
  name: string,
): Promise<string> {
  try {
    const meta = await github.getRepository({
      installationId: "",
      owner,
      name,
    });
    return meta?.defaultBranch ?? "main";
  } catch {
    return "main";
  }
}

/**
 * 把 APP 端的仓库规则文件镜像到仓库默认分支的 `.apertureprism/rules/<name>`。
 * 用 PAT 调 Contents API；未配置 PAT、无写权限、分支保护或网络失败都只降级为
 * 一条提示，本地规则照常保存，绝不因此回滚或阻断。
 */
async function syncRuleFileToRepo(
  db: SqliteDatabase,
  repo: LocalRepository,
  name: string,
  content: string | null,
  deps: ReviewRulesDeps,
): Promise<RuleFileRepoSync> {
  const pat = await readGithubPat(db, deps.env);
  if (!pat) return { status: "skipped", reason: "github_pat_missing" };
  const github = createPatGithubClient(
    pat,
    deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl },
  );
  const path = `${REPO_RULES_DIR}/${name}`;
  const input = { installationId: "", owner: repo.owner, name: repo.name };
  try {
    const ref = await defaultBranch(github, repo.owner, repo.name);
    const existing = await github.getFileContents({ ...input, path, ref });

    if (content === null) {
      if (!existing?.sha)
        return { status: "skipped", reason: "repo_file_not_found" };
      const removed = await github.deleteFileContents({
        ...input,
        path,
        ref,
        sha: existing.sha,
      });
      return removed
        ? { status: "synced", path, action: "deleted" }
        : { status: "failed", reason: "delete_failed" };
    }

    // 内容一致时不制造空提交，避免每次保存都在仓库里留一条无意义 commit。
    if (existing && existing.content === content)
      return { status: "skipped", reason: "unchanged" };

    let written = await github.writeFileContents({
      ...input,
      path,
      ref,
      content,
      ...(existing?.sha ? { sha: existing.sha } : {}),
    });
    if (!written && !existing?.sha) {
      // 并发下文件可能刚被别处创建：重新取 sha 后再更新一次。
      const reread = await github.getFileContents({ ...input, path, ref });
      if (reread?.sha) {
        written = await github.writeFileContents({
          ...input,
          path,
          ref,
          content,
          sha: reread.sha,
        });
      }
    }
    if (!written) return { status: "failed", reason: "write_failed" };
    return {
      status: "synced",
      path,
      action: existing ? "updated" : "created",
    };
  } catch (error) {
    return {
      status: "failed",
      reason: "github_error",
      detail: errorMessage(error),
    };
  }
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

export async function handleReviewRules(
  db: SqliteDatabase,
  { method, url, actor, body }: ReviewRulesRequest,
  deps: ReviewRulesDeps = {},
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
  // 本地已保存；再把同一份内容镜像到仓库的规则目录，保持两边一致。
  const repoSync = await syncRuleFileToRepo(db, repo, name, value, deps);
  if (repoSync.status === "failed") {
    await recordAudit(db, {
      actor,
      action: "review_rules_file.repo_sync_failed",
      target: id,
      detail: { path: `${REPO_RULES_DIR}/${name}`, reason: repoSync.reason },
    });
  }
  return { status: "ok", repoSync };
}

export type LoadReviewRulesOptions = {
  env?: NodeJS.ProcessEnv | undefined;
  fetchImpl?: typeof fetch | undefined;
  signal?: AbortSignal | undefined;
};

/**
 * 仓库开关只控制仓库规则（本机保存的文件，以及仓库 `.apertureprism/rules/` 目录里的文件）。
 * 全局规则独立生效，每次新任务都重新读取。读取仓库目录失败不影响分析。
 */
export async function loadLocalReviewRules(
  db: SqliteDatabase,
  fullName: string,
  options: LoadReviewRulesOptions = {},
) {
  const settings = await listSettingValues(db, [GLOBAL, ENABLED]);
  const global = settings.get(GLOBAL)?.slice(0, MAX_GLOBAL_REVIEW_RULES_CHARS);
  const parts = global?.trim() ? [`## 全局审核规则\n${global}`] : [];
  const repo = await findRepositoryByFullName(db, fullName);
  const store = createSqliteSettingsStore(db);
  const override = repo
    ? await store.getRepositorySetting(repo.id, ENABLED)
    : null;
  if (enabled(override ?? settings.get(ENABLED))) {
    const localNames = new Set<string>();
    if (repo) {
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
        const name = file.key.slice(FILE_PREFIX.length);
        localNames.add(name.toLowerCase());
        if (file.value.trim())
          parts.push(
            `### ${name}\n${file.value.slice(0, MAX_RULE_FILE_CHARS)}`,
          );
      }
    }
    const remote = await loadRepositoryDirRules(db, fullName, localNames, options);
    if (remote) parts.push(remote);
  }
  return parts.join("\n\n");
}

/** 读取 GitHub 仓库里的规则目录，与服务器模式一致；本机已有同名文件时以本机为准。 */
async function loadRepositoryDirRules(
  db: SqliteDatabase,
  fullName: string,
  skipNames: ReadonlySet<string>,
  options: LoadReviewRulesOptions,
): Promise<string | undefined> {
  const identity = splitRepositoryFullName(fullName);
  if (!identity) return undefined;
  try {
    const pat = await readGithubPat(db, options.env);
    if (!pat) return undefined;
    const github = createPatGithubClient(pat, {
      ...(options.fetchImpl === undefined
        ? {}
        : { fetchImpl: options.fetchImpl }),
    });
    return await fetchRepoRules(
      github,
      { installationId: "", owner: identity.owner, name: identity.name },
      options.signal,
      skipNames,
    );
  } catch {
    return undefined; // 规则是增强项，读取失败不能打断分析。
  }
}
