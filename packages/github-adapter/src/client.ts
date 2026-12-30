import { createSign } from "node:crypto";

export type GitHubIssue = {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  htmlUrl: string;
  author: string | null;
  createdAt: string;
  updatedAt: string;
  labels: readonly string[];
};

/**
 * GitHub `author_association`：评论者与本仓库的关系。用于判断一条评论是
 * 维护者确认还是路人猜测——两者的可信度完全不同。
 */
export const githubAuthorAssociations = [
  "OWNER",
  "MEMBER",
  "COLLABORATOR",
  "CONTRIBUTOR",
  "NONE",
] as const;
export type GitHubAuthorAssociation = (typeof githubAuthorAssociations)[number];

export type GitHubIssueComment = {
  id: number;
  body: string;
  htmlUrl: string;
  author: string | null;
  authorAssociation?: GitHubAuthorAssociation | null;
  createdAt: string;
  updatedAt: string;
};

export type GitHubCreatedComment = {
  id: number;
  htmlUrl: string;
};

export type GitHubCreatedIssue = {
  number: number;
  htmlUrl: string;
};

export type GitHubPullRequest = {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  headSha: string;
  headRef: string;
  changedFiles: number;
  additions: number;
  deletions: number;
};

/** 自动合并专用快照；不改变既有审查读取契约。 */
export type GitHubPullRequestMergeState = {
  number: number;
  state: "open" | "closed";
  headSha: string;
  draft: boolean;
  merged: boolean;
  mergeCommitSha: string | null;
  mergeable: boolean | null;
  mergeableState: string;
  baseRef: string;
};

export type GitHubCommitCheck = {
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: string | null;
  source: "check_run" | "status";
};

export type GitHubPullRequestReviewState = {
  user: string;
  state: string;
  submittedAt: string;
  commitId: string;
  userType: string | null;
};

export type GitHubMergeMethod = "merge" | "squash" | "rebase";

/** A repository installed to the GitHub App, from `GET /installation/repositories`. */
export type InstalledRepository = {
  id: number;
  owner: string;
  name: string;
  fullName: string;
};

export type GitHubErrorCategory =
  | "rate_limited"
  | "authentication_failed"
  | "not_found"
  | "server_error"
  | "invalid_request"
  | "network"
  | "canceled";

/**
 * A GitHub API failure mapped onto stable categories so callers can decide
 * whether a retry could ever help instead of swallowing provider specifics.
 */
export class GitHubApiError extends Error {
  readonly category: GitHubErrorCategory;
  readonly status: number | null;
  readonly retryAfterMs: number | undefined;

  constructor(
    category: GitHubErrorCategory,
    message: string,
    status: number | null,
    retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GitHubApiError";
    this.category = category;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * App 模式用 App JWT 换 installation token；PAT 模式直接使用个人访问令牌。
 * 两者互斥，避免在 PAT 模式下读写私钥或签发 JWT。
 */
export type GitHubClientOptions =
  | {
      appId: string;
      /** PEM-encoded GitHub App private key, used only to mint JWTs. */
      privateKeyPem: string;
      apiBaseUrl?: string;
      fetchImpl?: typeof fetch;
      now?: () => number;
      /** 连接类故障的重试策略；传 false 关闭。 */
      retry?: GitHubRetryPolicy | false;
    }
  | {
      personalAccessToken: string;
      apiBaseUrl?: string;
      fetchImpl?: typeof fetch;
      now?: () => number;
      /** 连接类故障的重试策略；传 false 关闭。 */
      retry?: GitHubRetryPolicy | false;
    };

export type InstallationToken = {
  token: string;
  expiresAt: string;
};

export type GitHubClient = {
  getInstallationToken: (
    installationId: string,
    signal?: AbortSignal,
  ) => Promise<InstallationToken>;
  /**
   * 读取 App 自身信息（GET /app，用 App JWT 认证）。用于在保存凭据时验证
   * appId 与私钥是否匹配 —— 不需要任何安装或仓库权限。
   */
  getAppMetadata: (
    signal?: AbortSignal,
  ) => Promise<{ id: number; slug: string; name: string }>;
  /**
   * 读取 App 级 webhook 配置（GET /app/hook/config，App JWT 认证）。
   * Webhook 自检第一步：先让用户看到 GitHub 侧实际配的 URL 是什么。
   */
  getWebhookConfig: (signal?: AbortSignal) => Promise<{
    url: string;
    contentType: string;
  }>;
  /**
   * 触发 App webhook 测试投递（POST /app/hook/pings，App JWT 认证）。GitHub
   * 会向配置的 URL 投递一个 ping 事件；204 表示 GitHub 已受理投递，实际到不到
   * 本服务还要看签名与入口连通性 —— 由随后查询最近投递结果来闭环。
   */
  pingAppWebhook: (signal?: AbortSignal) => Promise<void>;
  /** Webhook 最近投递概要（GET /app/hook/deliveries，App JWT 认证），新→旧。 */
  listRecentWebhookDeliveries: (signal?: AbortSignal) => Promise<
    readonly {
      id: string;
      event: string;
      statusCode: number | null;
      deliveredAt: string;
    }[]
  >;
  /**
   * Reads repository metadata (GET /repos/{owner}/{name}), primarily to learn
   * the default branch so repo-scoped file reads (rules folder etc.) can pin a
   * stable ref. Returns null when the repo is unknown to this installation.
   */
  getRepository: (
    input: {
      installationId: string;
      owner: string;
      name: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ defaultBranch: string } | null>;
  getIssue: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
    },
    signal?: AbortSignal,
  ) => Promise<GitHubIssue>;
  /** Lists repository issues (PRs excluded), newest first, paged. */
  listIssues: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      state?: "open" | "closed" | "all";
      perPage?: number;
      page?: number;
    },
    signal?: AbortSignal,
  ) => Promise<GitHubIssue[]>;
  /**
   * Lists accounts with push access, used as the default assignee set. Requires
   * the installation to have repository admin/metadata access; callers degrade
   * to the owner alone when it fails.
   */
  listCollaborators: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      perPage?: number;
    },
    signal?: AbortSignal,
  ) => Promise<string[]>;
  getPullRequest: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
    },
    signal?: AbortSignal,
  ) => Promise<GitHubPullRequest>;
  getPullRequestMergeState: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      pullNumber: number;
    },
    signal?: AbortSignal,
  ) => Promise<GitHubPullRequestMergeState>;
  /** 读取所有页；只保留每个 legacy context 最新状态，读取不完整时拒绝返回。 */
  getCommitChecks: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      ref: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ checks: readonly GitHubCommitCheck[] }>;
  listPullRequestReviewStates: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      pullNumber: number;
    },
    signal?: AbortSignal,
  ) => Promise<readonly GitHubPullRequestReviewState[]>;
  /** 必传已审查 head 的 SHA；GitHub 在写入时再次比较版本。 */
  mergePullRequest: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      pullNumber: number;
      expectedHeadSha: string;
      method: GitHubMergeMethod;
    },
    signal?: AbortSignal,
  ) => Promise<{ merged: boolean; sha: string | null; message: string }>;
  /** Lists pull requests (PRs only, unlike `/issues`), newest first, paged. */
  listPullRequests: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      state?: "open" | "closed" | "all";
      perPage?: number;
      page?: number;
    },
    signal?: AbortSignal,
  ) => Promise<GitHubPullRequest[]>;
  /** Creates a new issue in the repository and returns its number + URL. */
  createIssue: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      title: string;
      body: string;
      labels?: readonly string[];
    },
    signal?: AbortSignal,
  ) => Promise<GitHubCreatedIssue>;
  /**
   * Patches an existing issue (rewrite title and/or assign users). Idempotent:
   * GitHub ignores unchanged fields and re-assigning the same assignee is a no-op.
   */
  updateIssue: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
      title?: string;
      assignees?: readonly string[];
    },
    signal?: AbortSignal,
  ) => Promise<{ number: number; htmlUrl: string }>;
  /** Returns the raw unified diff text of a pull request. */
  getPullRequestDiff: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
    },
    signal?: AbortSignal,
  ) => Promise<string>;
  /** Reads a single file's UTF-8 content at a ref via the contents API. */
  getFileContents: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      path: string;
      ref: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ content: string; truncated?: boolean; sha?: string } | null>;
  /** Lists directory entries at a ref via the contents API. */
  listDirectory: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      path: string;
      ref: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ name: string; path: string; type: string }[]>;
  /**
   * Searches code in a repository using GitHub's code search API. Optional so
   * lightweight test clients and older transports can omit it; callers fall
   * back to searching files that were already preloaded into context.
   */
  searchCode?: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      query: string;
      pathPrefix?: string;
      limit?: number;
    },
    signal?: AbortSignal,
  ) => Promise<{ path: string; fragments: string[] }[]>;
  /**
   * Lists recent commits, optionally touching one path. Used to spot recent
   * regressions during issue root-cause analysis.
   */
  listCommits?: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      ref: string;
      path?: string;
      limit?: number;
    },
    signal?: AbortSignal,
  ) => Promise<
    {
      sha: string;
      message: string;
      date: string | null;
      author: string | null;
      htmlUrl: string | null;
    }[]
  >;
  /**
   * Creates or updates a file via the contents API (PUT /repos/{owner}/{name}/contents/{path}).
   * `sha` present → update (must match current blob sha); absent → create (fails if exists).
   * Used to seed an example rules file on a repo's first analysis and to edit rules from the WebUI.
   * Returns false if the file already exists (create mode) or the blob sha mismatched.
   */
  writeFileContents: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      path: string;
      ref: string;
      content: string;
      sha?: string;
    },
    signal?: AbortSignal,
  ) => Promise<boolean>;
  /**
   * Deletes a file via the contents API (DELETE /repos/{owner}/{name}/contents/{path}).
   * Requires the current blob sha. Returns false when the file does not exist.
   */
  deleteFileContents: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      path: string;
      ref: string;
      sha: string;
    },
    signal?: AbortSignal,
  ) => Promise<boolean>;
  listIssueComments: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
    },
    signal?: AbortSignal,
  ) => Promise<GitHubIssueComment[]>;
  getIssueComment: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      commentId: number;
    },
    signal?: AbortSignal,
  ) => Promise<Pick<GitHubIssueComment, "id" | "body">>;
  createIssueComment: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
      body: string;
    },
    signal?: AbortSignal,
  ) => Promise<GitHubCreatedComment>;
  /**
   * Closes an issue. When `body` is given, a closing comment is posted first
   * (best-effort, failures do not block the close) and then the issue state
   * is patched to "closed".
   */
  closeIssue: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
      body?: string;
    },
    signal?: AbortSignal,
  ) => Promise<void>;
  /**
   * Deletes an issue. GitHub requires the token to have write/admin access to
   * the repository; otherwise it responds 403, which surfaces as a
   * `authentication_failed` GitHubApiError so callers can degrade to close.
   */
  deleteIssue: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
    },
    signal?: AbortSignal,
  ) => Promise<void>;
  /**
   * Adds labels to an issue. Idempotent: GitHub ignores labels that already
   * exist. Used by the worker to apply configured label rules after analysis.
   */
  addIssueLabels: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
      labels: readonly string[];
    },
    signal?: AbortSignal,
  ) => Promise<void>;
  updateIssueComment: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      commentId: number;
      body: string;
    },
    signal?: AbortSignal,
  ) => Promise<GitHubCreatedComment>;
  /** Submits an immutable PR review tied to a commit (head) SHA. */
  createPullRequestReview: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      pullNumber: number;
      commitId: string;
      body: string;
      event: "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
      /** Optional inline review comments (diff position by new-file line). */
      comments?: readonly { path: string; line: number; body: string }[];
    },
    signal?: AbortSignal,
  ) => Promise<{ id: number }>;
  /** Lists the reviews already submitted on a pull request. */
  listPullRequestReviews: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      pullNumber: number;
    },
    signal?: AbortSignal,
  ) => Promise<{ id: number; state: string }[]>;
  /** Dismisses a submitted PR review (one-click revoke support). */
  dismissPullRequestReview: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      pullNumber: number;
      reviewId: number;
      message: string;
    },
    signal?: AbortSignal,
  ) => Promise<void>;
  /**
   * Creates a GitHub Check Run tied to a head SHA so the analysis state is
   * visible in the PR checks UI. Requires `checks: write` on the App.
   */
  createCheckRun: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      headSha: string;
      runName: string;
      status: "queued" | "in_progress" | "completed";
      conclusion?:
        | "success"
        | "failure"
        | "neutral"
        | "cancelled"
        | "timed_out"
        | "action_required";
      title?: string;
      summary?: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ id: number; htmlUrl: string }>;
  /** Updates an existing check run (e.g. in_progress -> completed). */
  updateCheckRun: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      checkRunId: number;
      status: "queued" | "in_progress" | "completed";
      conclusion?:
        | "success"
        | "failure"
        | "neutral"
        | "cancelled"
        | "timed_out"
        | "action_required";
      title?: string;
      summary?: string;
    },
    signal?: AbortSignal,
  ) => Promise<{ id: number; htmlUrl: string }>;
  /** Fetches the live status of a check run (for WebUI polling). */
  getCheckRun: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      checkRunId: number;
    },
    signal?: AbortSignal,
  ) => Promise<{
    id: number;
    status: "queued" | "in_progress" | "completed";
    conclusion: string | null;
    title: string | null;
    htmlUrl: string | null;
  }>;
  /** Removes the given labels from an issue (idempotent). */
  removeIssueLabels: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      number: number;
      labels: readonly string[];
    },
    signal?: AbortSignal,
  ) => Promise<void>;
  /** Deletes an issue comment by id. */
  deleteIssueComment: (
    input: {
      installationId: string;
      owner: string;
      name: string;
      commentId: number;
    },
    signal?: AbortSignal,
  ) => Promise<void>;
  /** Lists every repository installed to the app for a given installation. */
  listInstallationRepositories: (
    installationId: string,
    signal?: AbortSignal,
  ) => Promise<InstalledRepository[]>;
  /**
   * 列出当前个人访问令牌能访问的仓库（最近有更新的在前，最多 `limit` 个）。
   * 仅个人令牌可用；单机模式用它给手动触发提供仓库下拉。
   */
  listAccessibleRepositories: (
    limit?: number,
    signal?: AbortSignal,
  ) => Promise<InstalledRepository[]>;
  /**
   * 列出 App 的所有安装（用 App JWT，非安装令牌）。同步用它对账：本地表的
   * 安装 ID 只能反映「已经同步过的」，新用户安装 App 后必须靠这里发现。
   */
  listInstallations: (signal?: AbortSignal) => Promise<{ id: string }[]>;
};

function signAppJwt(
  appId: string,
  privateKeyPem: string,
  nowMs: number,
): string {
  const nowSec = Math.floor(nowMs / 1_000);
  const header = Buffer.from(
    JSON.stringify({ alg: "RS256", typ: "JWT" }),
  ).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({ iat: nowSec - 60, exp: nowSec + 600, iss: appId }),
  ).toString("base64url");
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claims}`);
  const signature = signer.sign(privateKeyPem, "base64url");
  return `${header}.${claims}.${signature}`;
}

function retryAfterMs(headers: Headers): number | undefined {
  const header = headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function categorizeStatus(
  status: number,
  retryAfter: number | undefined,
  rateLimitRemaining: string | null,
): GitHubApiError {
  if (status === 429)
    return new GitHubApiError(
      "rate_limited",
      `GitHub responded with ${status}`,
      status,
      retryAfter,
    );
  // GitHub 二级限流通常返回 403 并带 Retry-After 或耗尽额度；与权限失败区分。
  if (
    status === 403 &&
    (retryAfter !== undefined || rateLimitRemaining === "0")
  )
    return new GitHubApiError(
      "rate_limited",
      `GitHub responded with ${status}`,
      status,
      retryAfter,
    );
  if (status === 401 || status === 403)
    return new GitHubApiError(
      "authentication_failed",
      `GitHub responded with ${status}`,
      status,
    );
  if (status === 404)
    return new GitHubApiError("not_found", "GitHub object not found", status);
  if (status >= 500)
    return new GitHubApiError(
      "server_error",
      `GitHub responded with ${status}`,
      status,
    );
  return new GitHubApiError(
    "invalid_request",
    `GitHub responded with ${status}`,
    status,
  );
}

/**
 * 连接类故障的重试规则：
 * - 只重试暂时性故障：网络错误或超时、GitHub 5xx、限流（429，或带 Retry-After 的 403）；
 *   鉴权失败、404、参数错误和调用方取消不重试。
 * - 只读请求（GET）才重试网络错误和 5xx；写请求可能已经生效，重试会重复发布，
 *   所以写请求只在 GitHub 明确拒绝并给出 Retry-After 或 429 时重试。
 * - 指数退避并带少量随机抖动；Retry-After 超过 maxRetryAfterMs 时不等待，直接报错。
 * - 总尝试次数有上限，重试等待期间调用方取消会立即结束。
 */
export type GitHubRetryPolicy = {
  /** 含首次请求的总尝试次数，默认 4。 */
  maxAttempts?: number;
  /** 首次退避时长，默认 500ms，之后每次翻倍。 */
  baseDelayMs?: number;
  /** 单次退避上限，默认 8s。 */
  maxDelayMs?: number;
  /** GitHub 要求等待的最长时间，默认 30s；超过则不重试。 */
  maxRetryAfterMs?: number;
  /** 测试用：替换等待与随机数。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
};

const DEFAULT_RETRY = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 8_000,
  maxRetryAfterMs: 30_000,
} as const;

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** 返回下一次重试前要等待的毫秒数；不应重试时返回 null。 */
export function githubRetryDelay(
  error: GitHubApiError,
  method: string,
  attempt: number,
  policy: GitHubRetryPolicy = {},
): number | null {
  const maxAttempts = policy.maxAttempts ?? DEFAULT_RETRY.maxAttempts;
  if (attempt >= maxAttempts) return null;
  const readOnly = method === "GET";
  const rateLimited =
    error.category === "rate_limited" &&
    (error.status === 429 || error.retryAfterMs !== undefined);
  const transient =
    readOnly &&
    (error.category === "network" || error.category === "server_error");
  if (!rateLimited && !transient) return null;
  const maxRetryAfter = policy.maxRetryAfterMs ?? DEFAULT_RETRY.maxRetryAfterMs;
  if (error.retryAfterMs !== undefined && error.retryAfterMs > maxRetryAfter)
    return null;
  const base = policy.baseDelayMs ?? DEFAULT_RETRY.baseDelayMs;
  const cap = policy.maxDelayMs ?? DEFAULT_RETRY.maxDelayMs;
  const backoff = Math.min(cap, base * 2 ** (attempt - 1));
  const jitter = 1 + (policy.random ?? Math.random)() * 0.2;
  return Math.round(Math.max(error.retryAfterMs ?? 0, backoff * jitter));
}

/** 超大 PR 分片拉取：GitHub 的文件列表接口每页最多 100 个、总共最多 3000 个文件。 */
const PULL_FILES_PAGE_SIZE = 100;
const PULL_FILES_MAX_PAGES = 30;
/** 分页接口能给出的文件上限；超过后只能改用仓库树对比补全文件名。 */
const PULL_FILES_API_LIMIT = PULL_FILES_PAGE_SIZE * PULL_FILES_MAX_PAGES;
/** 没有 patch 但并非二进制的占位标记；解析端据此把文件记为「仅列出」而不是二进制。 */
const PATCH_UNAVAILABLE_MARKER = "# apertureprism: patch-not-available";

type PullFileEntry = {
  filename: string;
  previous_filename?: string;
  status?: string;
  patch?: string;
  /** 只补到文件名：GitHub 对超过 3000 个文件的 PR 不再返回 patch。 */
  patchUnavailable?: boolean;
};

/** 把按文件分页取回的 patch 拼成标准 unified diff；没有 patch 的文件（二进制或过大）只留文件头。 */
export function assemblePullDiff(files: readonly PullFileEntry[]): string {
  const chunks: string[] = [];
  for (const file of files) {
    const oldPath = file.previous_filename ?? file.filename;
    const added = file.status === "added";
    const removed = file.status === "removed";
    const lines = [`diff --git a/${oldPath} b/${file.filename}`];
    if (added) lines.push("new file mode 100644");
    if (removed) lines.push("deleted file mode 100644");
    if (file.previous_filename && !added && !removed) {
      lines.push(`rename from ${oldPath}`, `rename to ${file.filename}`);
    }
    if (file.patch === undefined || file.patch === "") {
      lines.push(
        file.patchUnavailable
          ? PATCH_UNAVAILABLE_MARKER
          : `Binary files a/${oldPath} and b/${file.filename} differ`,
      );
    } else {
      lines.push(
        added ? "--- /dev/null" : `--- a/${oldPath}`,
        removed ? "+++ /dev/null" : `+++ b/${file.filename}`,
        file.patch,
      );
    }
    chunks.push(lines.join("\n"));
  }
  return chunks.length > 0 ? `${chunks.join("\n")}\n` : "";
}

const REQUEST_TIMEOUT_MS = 15_000;
/** PAT 没有真实过期时间；换 token 接口按 365 天给出稳定占位。 */
const PAT_TTL_MS = 365 * 24 * 60 * 60 * 1_000;

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.apiBaseUrl ?? "https://api.github.com").replace(
    /\/$/,
    "",
  );
  const now = options.now ?? (() => Date.now());
  // 判别模式：PAT 模式下不触碰 App 凭据，也不签发 JWT。
  const appOptions = "appId" in options ? options : null;
  const personalAccessToken =
    "personalAccessToken" in options ? options.personalAccessToken : null;
  /** App 专属端点（/app、/app/hook、/app/installations）在 PAT 模式下不可用。 */
  const appOnlyUnavailable = (): GitHubApiError =>
    new GitHubApiError(
      "invalid_request",
      "not available with personal access token",
      null,
    );

  const requestOnce = async <T>(
    path: string,
    init: {
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      token: string;
      body?: unknown | undefined;
      signal?: AbortSignal | undefined;
      /** Override the Accept header, e.g. for a diff (text/plain). */
      accept?: string | undefined;
      rawText?: boolean | undefined;
      /** PAT 使用 `token` 方案，App installation token 使用 `Bearer`。 */
      authScheme?: "Bearer" | "token" | undefined;
    },
  ): Promise<T> => {
    // Keep the deadline active through body consumption, not just until headers.
    const timeout = new AbortController();
    const signal = init.signal
      ? AbortSignal.any([init.signal, timeout.signal])
      : timeout.signal;
    const timer = setTimeout(() => timeout.abort(), REQUEST_TIMEOUT_MS);
    try {
      signal.throwIfAborted();
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method: init.method,
        headers: {
          accept: init.accept ?? "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          authorization: `${init.authScheme ?? "Bearer"} ${init.token}`,
          ...(init.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal,
      });
      signal.throwIfAborted();
      if (!response.ok) {
        // Only the headers are used for error categorization; do not leave the
        // unused error stream consuming a connection.
        void response.body?.cancel().catch(() => {});
        throw categorizeStatus(
          response.status,
          retryAfterMs(response.headers),
          response.headers.get("x-ratelimit-remaining"),
        );
      }
      if (response.status === 204) return null as T;
      const body = await response.text();
      signal.throwIfAborted();
      if (init.rawText) return body as T;
      try {
        return JSON.parse(body) as T;
      } catch {
        throw new GitHubApiError(
          "invalid_request",
          "GitHub response was not JSON",
          response.status,
        );
      }
    } catch (error) {
      if (init.signal?.aborted)
        throw new GitHubApiError("canceled", "request was canceled", null);
      if (timeout.signal.aborted)
        throw new GitHubApiError("network", "GitHub request timed out", null);
      if (error instanceof GitHubApiError) throw error;
      throw new GitHubApiError(
        "network",
        error instanceof Error ? error.message : "GitHub request failed",
        null,
      );
    } finally {
      clearTimeout(timer);
    }
  };

  const retryPolicy = options.retry === false ? null : (options.retry ?? {});
  const request = async <T>(
    path: string,
    init: Parameters<typeof requestOnce>[1],
  ): Promise<T> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await requestOnce<T>(path, init);
      } catch (error) {
        const delay =
          retryPolicy !== null && error instanceof GitHubApiError
            ? githubRetryDelay(error, init.method, attempt, retryPolicy)
            : null;
        if (delay === null) throw error;
        try {
          await (retryPolicy?.sleep ?? sleepWithSignal)(delay, init.signal);
        } catch {
          throw new GitHubApiError("canceled", "request was canceled", null);
        }
      }
    }
  };

  /**
   * The installation access_tokens endpoint intermittently returns 401 even
   * with a valid App JWT (observed repeatedly on the live test repo). Re-sign
   * a fresh JWT and retry once before giving up, so a transient rejection
   * never fails the whole operation.
   */
  const getInstallationToken = async (
    installationId: string,
    signal?: AbortSignal,
    attempt = 0,
  ): Promise<string> => {
    // PAT 模式不需要也不应该有安装令牌交换；安装 ID 直接忽略。
    if (personalAccessToken !== null) return personalAccessToken;
    if (!appOptions) throw appOnlyUnavailable();
    try {
      const response = await request<{ token: string }>(
        `/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
        {
          method: "POST",
          token: signAppJwt(appOptions.appId, appOptions.privateKeyPem, now()),
          body: {},
          signal,
        },
      );
      return response.token;
    } catch (error) {
      if (
        attempt === 0 &&
        error instanceof GitHubApiError &&
        error.category === "authentication_failed"
      ) {
        return getInstallationToken(installationId, signal, 1);
      }
      throw error;
    }
  };

  /**
   * Mints an installation token and issues a request, retrying once on a 401:
   * GitHub intermittently rejects a freshly-minted installation token on the
   * API call itself (observed repeatedly). A fresh token + one retry covers it.
   */
  const authorized = async <T>(
    installationId: string,
    init: {
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
      path: string;
      body?: unknown;
      accept?: string;
      rawText?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<T> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await getInstallationToken(installationId, signal);
      try {
        return await request<T>(init.path, {
          method: init.method,
          token,
          body: init.body,
          accept: init.accept,
          rawText: init.rawText,
          signal,
          authScheme: personalAccessToken !== null ? "token" : "Bearer",
        });
      } catch (error) {
        if (
          attempt === 0 &&
          error instanceof GitHubApiError &&
          error.category === "authentication_failed"
        )
          continue;
        throw error;
      }
    }
    throw new GitHubApiError(
      "authentication_failed",
      "authorized request failed after retry",
      401,
    );
  };

  /** 递归读取一个提交的完整文件树；GitHub 截断返回时给 null，不能假装枚举完整。 */
  const listTreeBlobs = async (
    installationId: string,
    owner: string,
    name: string,
    sha: string,
    signal?: AbortSignal,
  ): Promise<Map<string, string> | null> => {
    const data = await authorized<Record<string, unknown>>(
      installationId,
      {
        method: "GET",
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/git/trees/${encodeURIComponent(sha)}?recursive=1`,
      },
      signal,
    );
    if (data.truncated === true) return null;
    const entries = Array.isArray(data.tree) ? data.tree : [];
    const blobs = new Map<string, string>();
    for (const raw of entries) {
      const entry = objectOr(raw);
      const path = stringValue(entry.path);
      if (entry.type !== "blob" || !path) continue;
      blobs.set(path, stringValue(entry.sha));
    }
    return blobs;
  };

  /**
   * PR 文件列表分页到 3000 个之后 GitHub 不再提供更多文件与 patch。
   * 这里用 base/head 两棵完整树对比补出剩余变更文件名：审查报告能看到并如实标注
   * 这些「未读到内容」的文件，而不是把它们静默丢弃。
   */
  const listPullFilesBeyondApiLimit = async (
    installationId: string,
    owner: string,
    name: string,
    number: number,
    knownPaths: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<PullFileEntry[]> => {
    const pull = await authorized<Record<string, unknown>>(
      installationId,
      {
        method: "GET",
        path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`,
      },
      signal,
    );
    const baseSha = stringValue(objectOr(pull.base).sha);
    const headSha = stringValue(objectOr(pull.head).sha);
    if (!baseSha || !headSha) return [];
    const [baseTree, headTree] = await Promise.all([
      listTreeBlobs(installationId, owner, name, baseSha, signal),
      listTreeBlobs(installationId, owner, name, headSha, signal),
    ]);
    if (!baseTree || !headTree) return [];
    const entries: PullFileEntry[] = [];
    const paths = [...new Set([...baseTree.keys(), ...headTree.keys()])].sort();
    for (const path of paths) {
      if (knownPaths.has(path)) continue;
      const before = baseTree.get(path);
      const after = headTree.get(path);
      if (before === after) continue;
      entries.push({
        filename: path,
        status:
          before === undefined
            ? "added"
            : after === undefined
              ? "removed"
              : "modified",
        patchUnavailable: true,
      });
    }
    return entries;
  };

  return {
    getInstallationToken: async (installationId, signal) => {
      const token = await getInstallationToken(installationId, signal);
      return {
        token,
        // PAT 无真实过期时间，按 365 天给出一个稳定的占位值。
        expiresAt: new Date(
          now() + (personalAccessToken !== null ? PAT_TTL_MS : 60_000),
        ).toISOString(),
      };
    },

    getAppMetadata: async (signal) => {
      if (!appOptions) throw appOnlyUnavailable();
      // 用 App JWT（而非 installation token）直调 /app：这是验证 appId 与私钥
      // 是否匹配的最轻量方式，不需要任何仓库或安装。
      const app = await request<{
        id?: unknown;
        slug?: unknown;
        name?: unknown;
      }>("/app", {
        method: "GET",
        token: signAppJwt(appOptions.appId, appOptions.privateKeyPem, now()),
        ...(signal ? { signal } : {}),
      });
      return {
        id: typeof app.id === "number" ? app.id : 0,
        slug: typeof app.slug === "string" ? app.slug : "",
        name: typeof app.name === "string" ? app.name : "",
      };
    },

    getWebhookConfig: async (signal) => {
      if (!appOptions) throw appOnlyUnavailable();
      // /app/hook/config 返回的是扁平配置对象：{url, content_type, secret, ...}，
      // 没有 config 包裹，也没有 active 字段（active 在 /app/hook 里，但该端点对
      // App JWT 实测返回 401——scope 限制）。因此这里只读 url 与 content_type。
      const hook = await request<{
        url?: unknown;
        content_type?: unknown;
      }>("/app/hook/config", {
        method: "GET",
        token: signAppJwt(appOptions.appId, appOptions.privateKeyPem, now()),
        ...(signal ? { signal } : {}),
      });
      return {
        url: typeof hook.url === "string" ? hook.url : "",
        contentType:
          typeof hook.content_type === "string" ? hook.content_type : "",
      };
    },

    pingAppWebhook: async (signal) => {
      if (!appOptions) throw appOnlyUnavailable();
      // 说明：GitHub 的 App 级 webhook 没有可程序化触发的 ping 端点
      // （POST /app/hook/ping 与 /pings 均 404，实测于 App 4486804；仓库级
      // /repos/*/hooks/{id}/pings 对 App token 返回 403）。自检流程因此不
      // 触发新投递，而是回查最近投递记录判断链路健康度。
      await Promise.resolve(signal);
    },

    listRecentWebhookDeliveries: async (signal) => {
      if (!appOptions) throw appOnlyUnavailable();
      const deliveries = await request<
        {
          id?: unknown;
          event?: unknown;
          status_code?: unknown;
          delivered_at?: unknown;
        }[]
      >("/app/hook/deliveries?per_page=10", {
        method: "GET",
        token: signAppJwt(appOptions.appId, appOptions.privateKeyPem, now()),
        ...(signal ? { signal } : {}),
      });
      return deliveries.map((entry) => ({
        id:
          typeof entry.id === "string" || typeof entry.id === "number"
            ? String(entry.id)
            : "",
        event: typeof entry.event === "string" ? entry.event : "unknown",
        statusCode:
          typeof entry.status_code === "number" ? entry.status_code : null,
        deliveredAt:
          typeof entry.delivered_at === "string" ? entry.delivered_at : "",
      }));
    },

    getIssue: async ({ installationId, owner, name, number }, signal) => {
      const issue = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}`,
        },
        signal,
      );
      return mapIssue(issue);
    },

    getRepository: async ({ installationId, owner, name }, signal) => {
      try {
        const repo = await authorized<Record<string, unknown>>(
          installationId,
          {
            method: "GET",
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
          },
          signal,
        );
        return {
          defaultBranch:
            typeof repo.default_branch === "string"
              ? repo.default_branch
              : "main",
        };
      } catch (error) {
        if (error instanceof GitHubApiError && error.status === 404)
          return null;
        throw error;
      }
    },

    listIssues: async (
      { installationId, owner, name, state = "all", perPage = 100, page = 1 },
      signal,
    ) => {
      const query = new URLSearchParams({
        state,
        per_page: String(perPage),
        page: String(page),
      }).toString();
      const items = await authorized<Record<string, unknown>[]>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues?${query}`,
        },
        signal,
      );
      // The issues endpoint also returns pull requests; skip them.
      return items.filter((item) => !item.pull_request).map(mapIssue);
    },

    listCollaborators: async (
      { installationId, owner, name, perPage = 100 },
      signal,
    ) => {
      const query = new URLSearchParams({
        per_page: String(perPage),
      }).toString();
      const items = await authorized<Record<string, unknown>[]>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators?${query}`,
        },
        signal,
      );
      return items
        .map((item) => (typeof item.login === "string" ? item.login : ""))
        .filter((login) => login.length > 0);
    },

    getPullRequest: async ({ installationId, owner, name, number }, signal) => {
      const pullRequest = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`,
        },
        signal,
      );
      return mapPullRequest(pullRequest);
    },

    getPullRequestMergeState: async (
      { installationId, owner, name, pullNumber },
      signal,
    ) => {
      const value = mergeObject(
        await authorized<unknown>(
          installationId,
          {
            method: "GET",
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pullNumber}`,
          },
          signal,
        ),
      );
      const head = mergeObject(value.head);
      const base = mergeObject(value.base);
      if (
        value.number !== pullNumber ||
        (value.state !== "open" && value.state !== "closed") ||
        typeof value.draft !== "boolean" ||
        typeof value.merged !== "boolean" ||
        (value.mergeable !== null && typeof value.mergeable !== "boolean") ||
        (value.merge_commit_sha !== null &&
          typeof value.merge_commit_sha !== "string")
      )
        throw mergeResponseError("pull request merge state is incomplete");
      return {
        number: pullNumber,
        state: value.state,
        headSha: mergeString(head.sha),
        draft: value.draft,
        merged: value.merged,
        mergeCommitSha:
          value.merge_commit_sha === null
            ? null
            : mergeString(value.merge_commit_sha),
        mergeable: value.mergeable,
        mergeableState: mergeString(value.mergeable_state),
        baseRef: mergeString(base.ref),
      };
    },

    getCommitChecks: async ({ installationId, owner, name, ref }, signal) => {
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits/${encodeURIComponent(ref)}`;
      const checks: GitHubCommitCheck[] = [];
      const seenRuns = new Set<number>();
      let totalCount: number | undefined;
      for (let page = 1; ; page += 1) {
        if (page > mergeMaximumPages)
          throw mergeResponseError("check run pagination exceeded its bound");
        const value = mergeObject(
          await authorized<unknown>(
            installationId,
            {
              method: "GET",
              path: `${path}/check-runs?filter=latest&per_page=100&page=${page}`,
            },
            signal,
          ),
        );
        if (
          !Number.isSafeInteger(value.total_count) ||
          (value.total_count as number) < 0 ||
          (value.total_count as number) > mergeMaximumPages * 100 ||
          (totalCount !== undefined && totalCount !== value.total_count)
        )
          throw mergeResponseError("check run count changed or was invalid");
        totalCount = value.total_count as number;
        const rows = mergePage(value.check_runs);
        for (const entry of rows) {
          const row = mergeObject(entry);
          const id = mergeId(row.id);
          if (seenRuns.has(id))
            throw mergeResponseError("check run pagination repeated an item");
          seenRuns.add(id);
          const status = mergeString(row.status);
          if (!mergeCheckStatuses.has(status))
            throw mergeResponseError("check run status was unknown");
          const conclusion =
            row.conclusion === null ? null : mergeString(row.conclusion);
          if (conclusion !== null && !mergeCheckConclusions.has(conclusion))
            throw mergeResponseError("check run conclusion was unknown");
          if (
            /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(ref) &&
            row.head_sha !== ref
          )
            throw mergeResponseError("check run belongs to a different commit");
          checks.push({
            name: mergeString(row.name),
            status:
              status === "completed"
                ? "completed"
                : status === "in_progress"
                  ? "in_progress"
                  : "queued",
            conclusion,
            source: "check_run",
          });
        }
        if (seenRuns.size > totalCount)
          throw mergeResponseError("check run count was inconsistent");
        if (rows.length < 100) {
          if (seenRuns.size !== totalCount)
            throw mergeResponseError("check run pagination was incomplete");
          break;
        }
        if (seenRuns.size === totalCount) break;
      }
      const contexts = new Set<string>();
      const seenStatuses = new Set<number>();
      for (let page = 1; ; page += 1) {
        if (page > mergeMaximumPages)
          throw mergeResponseError(
            "commit status pagination exceeded its bound",
          );
        const rows = mergePage(
          await authorized<unknown>(
            installationId,
            {
              method: "GET",
              path: `${path}/statuses?per_page=100&page=${page}`,
            },
            signal,
          ),
        );
        for (const entry of rows) {
          const row = mergeObject(entry);
          const id = mergeId(row.id);
          if (seenStatuses.has(id))
            throw mergeResponseError(
              "commit status pagination repeated an item",
            );
          seenStatuses.add(id);
          const context = mergeString(row.context);
          const state = mergeString(row.state);
          if (!mergeLegacyStates.has(state))
            throw mergeResponseError("commit status state was unknown");
          // GitHub returns newest first. Older success cannot overwrite a new failure.
          if (contexts.has(context)) continue;
          contexts.add(context);
          checks.push({
            name: context,
            status: state === "pending" ? "queued" : "completed",
            conclusion:
              state === "success"
                ? "success"
                : state === "pending"
                  ? null
                  : "failure",
            source: "status",
          });
        }
        if (rows.length < 100) break;
      }
      return { checks };
    },

    listPullRequestReviewStates: async (
      { installationId, owner, name, pullNumber },
      signal,
    ) => {
      const reviews: GitHubPullRequestReviewState[] = [];
      const seen = new Set<number>();
      for (let page = 1; ; page += 1) {
        if (page > mergeMaximumPages)
          throw mergeResponseError("review pagination exceeded its bound");
        const rows = mergePage(
          await authorized<unknown>(
            installationId,
            {
              method: "GET",
              path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pullNumber}/reviews?per_page=100&page=${page}`,
            },
            signal,
          ),
        );
        for (const entry of rows) {
          const row = mergeObject(entry);
          const id = mergeId(row.id);
          if (seen.has(id))
            throw mergeResponseError("review pagination repeated an item");
          seen.add(id);
          const user = mergeObject(row.user);
          const state = mergeString(row.state);
          if (!mergeReviewStates.has(state))
            throw mergeResponseError("review state was unknown");
          const submittedAt =
            row.submitted_at === null && state === "PENDING"
              ? ""
              : mergeString(row.submitted_at);
          if (submittedAt !== "" && !Number.isFinite(Date.parse(submittedAt)))
            throw mergeResponseError("review submission time was invalid");
          if (user.type !== null && typeof user.type !== "string")
            throw mergeResponseError("reviewer type was invalid");
          reviews.push({
            user: mergeString(user.login),
            state,
            submittedAt,
            commitId: mergeString(row.commit_id),
            userType: user.type === null ? null : mergeString(user.type),
          });
        }
        if (rows.length < 100) break;
      }
      return reviews;
    },

    mergePullRequest: async (
      { installationId, owner, name, pullNumber, expectedHeadSha, method },
      signal,
    ) => {
      if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(expectedHeadSha))
        throw new GitHubApiError(
          "invalid_request",
          "merge requires an exact reviewed head SHA",
          null,
        );
      if (!["merge", "squash", "rebase"].includes(method))
        throw new GitHubApiError(
          "invalid_request",
          "merge method was invalid",
          null,
        );
      const value = mergeObject(
        await authorized<unknown>(
          installationId,
          {
            method: "PUT",
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pullNumber}/merge`,
            body: { sha: expectedHeadSha, merge_method: method },
          },
          signal,
        ),
      );
      if (
        typeof value.merged !== "boolean" ||
        (value.sha !== null && typeof value.sha !== "string")
      )
        throw mergeResponseError("merge result was incomplete");
      const sha = value.sha === null ? null : mergeString(value.sha);
      if (value.merged && !sha)
        throw mergeResponseError("successful merge omitted its commit SHA");
      return { merged: value.merged, sha, message: mergeString(value.message) };
    },

    listPullRequests: async (
      { installationId, owner, name, state = "open", perPage = 100, page = 1 },
      signal,
    ) => {
      const query = new URLSearchParams({
        state,
        per_page: String(perPage),
        page: String(page),
      }).toString();
      const items = await authorized<Record<string, unknown>[]>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?${query}`,
        },
        signal,
      );
      return items.map(mapPullRequest);
    },

    getPullRequestDiff: async (
      { installationId, owner, name, number },
      signal,
    ) => {
      const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`;
      try {
        return await authorized<string>(
          installationId,
          { method: "GET", path: base, accept: "application/vnd.github.diff", rawText: true },
          signal,
        );
      } catch (error) {
        // PR 过大时 GitHub 对整份 diff 返回 406（超出行数上限）；改为按文件分页拉取后拼接。
        if (!(error instanceof GitHubApiError) || error.status !== 406)
          throw error;
      }
      const files: PullFileEntry[] = [];
      for (let page = 1; page <= PULL_FILES_MAX_PAGES; page += 1) {
        const batch = await authorized<PullFileEntry[]>(
          installationId,
          {
            method: "GET",
            path: `${base}/files?per_page=${PULL_FILES_PAGE_SIZE}&page=${page}`,
          },
          signal,
        );
        files.push(...batch);
        if (batch.length < PULL_FILES_PAGE_SIZE) break;
      }
      if (files.length < PULL_FILES_API_LIMIT) return assemblePullDiff(files);
      // 触到 GitHub 的 3000 文件上限：补出剩余文件名，报告里按「仅列出」呈现。
      const known = new Set<string>();
      for (const file of files) {
        known.add(file.filename);
        if (file.previous_filename) known.add(file.previous_filename);
      }
      try {
        files.push(
          ...(await listPullFilesBeyondApiLimit(
            installationId,
            owner,
            name,
            number,
            known,
            signal,
          )),
        );
      } catch (error) {
        // 补全失败时保留已取到的文件，不能让一次可选调用把整次审查打掉。
        if (signal?.aborted) throw error;
      }
      return assemblePullDiff(files);
    },

    getFileContents: async (
      { installationId, owner, name, path, ref },
      signal,
    ) => {
      const safePath = String(path || "").replace(/^\/+/, "");
      if (!safePath) return null;
      const encoded = safePath.split("/").map(encodeURIComponent).join("/");
      let data: Record<string, unknown>;
      try {
        data = await authorized<Record<string, unknown>>(
          installationId,
          {
            method: "GET",
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
          },
          signal,
        );
      } catch (error) {
        if (error instanceof GitHubApiError && error.status === 404)
          return null;
        throw error;
      }
      // A directory path returns an array instead of a file object.
      if (Array.isArray(data)) return null;
      if (typeof data.type === "string" && data.type !== "file") return null;
      const base64 = typeof data.content === "string" ? data.content : "";
      if (!base64) return null;
      const sha = typeof data.sha === "string" ? data.sha : undefined;
      return {
        content: Buffer.from(base64, "base64").toString("utf8"),
        truncated: data.truncated === true,
        ...(sha ? { sha } : {}),
      };
    },

    listDirectory: async (
      { installationId, owner, name, path, ref },
      signal,
    ) => {
      const safePath = String(path || "")
        .replace(/^\/+/, "")
        .replace(/\/+$/, "");
      const encoded = safePath.split("/").map(encodeURIComponent).join("/");
      let data: unknown;
      try {
        data = await authorized<unknown>(
          installationId,
          {
            method: "GET",
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encoded}?ref=${encodeURIComponent(ref)}`,
          },
          signal,
        );
      } catch (error) {
        if (error instanceof GitHubApiError && error.status === 404) return [];
        throw error;
      }
      if (!Array.isArray(data)) return [];
      return (data as Record<string, unknown>[]).map((entry) => ({
        name: typeof entry.name === "string" ? entry.name : "",
        path: typeof entry.path === "string" ? entry.path : "",
        type: typeof entry.type === "string" ? entry.type : "file",
      }));
    },

    searchCode: async (
      { installationId, owner, name, query, pathPrefix, limit },
      signal,
    ) => {
      const max = Math.max(1, Math.min(20, Math.trunc(limit ?? 8)));
      const scope = `repo:${owner}/${name}`;
      const queryParts = [query.trim(), scope];
      if (pathPrefix) queryParts.push(`path:${pathPrefix}`);
      const q = queryParts.filter((part) => part.length > 0).join(" ");
      const data = await authorized<{
        items?: Array<{
          path?: unknown;
          text_matches?: Array<{ fragment?: unknown }>;
        }>;
      }>(
        installationId,
        {
          method: "GET",
          path: `/search/code?q=${encodeURIComponent(q)}&per_page=${max}`,
          accept: "application/vnd.github.text-match+json",
        },
        signal,
      );
      const items = Array.isArray(data?.items) ? data.items : [];
      return items
        .slice(0, max)
        .map((item) => ({
          path: typeof item.path === "string" ? item.path : "",
          fragments: (Array.isArray(item.text_matches) ? item.text_matches : [])
            .map((match) =>
              typeof match.fragment === "string" ? match.fragment.trim() : "",
            )
            .filter((fragment) => fragment.length > 0),
        }))
        .filter((hit) => hit.path.length > 0);
    },

    listCommits: async (
      { installationId, owner, name, ref, path, limit },
      signal,
    ) => {
      const max = Math.max(1, Math.min(20, Math.trunc(limit ?? 5)));
      const params = new URLSearchParams({
        sha: ref,
        per_page: String(max),
      });
      if (path) params.set("path", path);
      const data = await authorized<unknown[]>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/commits?${params.toString()}`,
        },
        signal,
      );
      return (Array.isArray(data) ? data : [])
        .slice(0, max)
        .map((entry) => {
          const record = entry as Record<string, unknown>;
          const commit = (record.commit ?? {}) as Record<string, unknown>;
          const author = (commit.author ?? {}) as Record<string, unknown>;
          const message =
            typeof commit.message === "string"
              ? (commit.message.split(/\r?\n/u)[0] ?? "")
              : "";
          return {
            sha: typeof record.sha === "string" ? record.sha : "",
            message,
            date: typeof author.date === "string" ? author.date : null,
            author: typeof author.name === "string" ? author.name : null,
            htmlUrl:
              typeof record.html_url === "string" ? record.html_url : null,
          };
        })
        .filter((commit) => commit.sha.length > 0);
    },

    writeFileContents: async (
      { installationId, owner, name, path, ref, content, sha },
      signal,
    ) => {
      const safePath = String(path || "").replace(/^\/+/, "");
      if (!safePath) return false;
      const encoded = safePath.split("/").map(encodeURIComponent).join("/");
      // GitHub contents API 只写文件，目录随文件的中间路径隐式创建（只支持单层：
      // 中间目录已存在才能创建更深文件，重复创建目录由先创建的规则文件保证）。
      try {
        await authorized<Record<string, unknown>>(
          installationId,
          {
            method: "PUT",
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encoded}`,
            // authorized -> request 会再做 JSON.stringify，这里传对象即可。
            body: {
              message: sha
                ? `chore: update AperturePrism review rule ${path}`
                : "chore: seed AperturePrism example review rules",
              content: Buffer.from(content, "utf8").toString("base64"),
              branch: ref,
              ...(sha ? { sha } : {}),
            },
          },
          signal,
        );
        return true;
      } catch (error) {
        // 文件已存在（422 或 conflict）或 sha 不匹配（409）视为「未成功」，不是致命错误。
        if (error instanceof GitHubApiError) return false;
        throw error;
      }
    },

    deleteFileContents: async (
      { installationId, owner, name, path, ref, sha },
      signal,
    ) => {
      const safePath = String(path || "").replace(/^\/+/, "");
      if (!safePath || !sha) return false;
      const encoded = safePath.split("/").map(encodeURIComponent).join("/");
      try {
        await authorized<Record<string, unknown>>(
          installationId,
          {
            method: "DELETE",
            path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${encoded}`,
            body: {
              message: `chore: remove AperturePrism review rule ${path}`,
              branch: ref,
              sha,
            },
          },
          signal,
        );
        return true;
      } catch (error) {
        // 文件不存在（404）或 sha 不匹配视为「未删除」，不是致命错误。
        if (error instanceof GitHubApiError) return false;
        throw error;
      }
    },

    listIssueComments: async (
      { installationId, owner, name, number },
      signal,
    ) => {
      const comments = await authorized<Record<string, unknown>[]>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}/comments`,
        },
        signal,
      );
      return comments.map(mapComment);
    },

    getIssueComment: async (
      { installationId, owner, name, commentId },
      signal,
    ) => {
      const comment = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/comments/${commentId}`,
        },
        signal,
      );
      const { id, body } = mapComment(comment);
      return { id, body };
    },

    createIssueComment: async (
      { installationId, owner, name, number, body },
      signal,
    ) => {
      const comment = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "POST",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}/comments`,
          body: { body },
        },
        signal,
      );
      return mapComment(comment);
    },

    createIssue: async (
      { installationId, owner, name, title, body, labels },
      signal,
    ) => {
      const issue = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "POST",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues`,
          body: {
            title,
            body,
            ...(labels && labels.length > 0 ? { labels: [...labels] } : {}),
          },
        },
        signal,
      );
      return {
        number: numberValue(issue.number),
        htmlUrl: stringValue(issue.html_url),
      };
    },

    updateIssue: async (
      { installationId, owner, name, number, title, assignees },
      signal,
    ) => {
      const body: Record<string, unknown> = {};
      if (title !== undefined && title.trim().length > 0)
        body.title = title.trim();
      if (assignees !== undefined && assignees.length > 0)
        body.assignees = [...assignees];
      if (Object.keys(body).length === 0)
        return {
          number,
          htmlUrl: `https://github.com/${owner}/${name}/issues/${number}`,
        };
      const issue = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "PATCH",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}`,
          body,
        },
        signal,
      );
      return {
        number: numberValue(issue.number),
        htmlUrl: stringValue(issue.html_url),
      };
    },

    closeIssue: async (
      { installationId, owner, name, number, body },
      signal,
    ) => {
      if (body && body.trim().length > 0) {
        try {
          await authorized<Record<string, unknown>>(
            installationId,
            {
              method: "POST",
              path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}/comments`,
              body: { body },
            },
            signal,
          );
        } catch (error) {
          // The closing comment is best-effort; never block the close on it.
          void error;
        }
      }
      await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "PATCH",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}`,
          body: { state: "closed" },
        },
        signal,
      );
    },

    deleteIssue: async ({ installationId, owner, name, number }, signal) => {
      await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "DELETE",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}`,
        },
        signal,
      );
    },

    addIssueLabels: async (
      { installationId, owner, name, number, labels },
      signal,
    ) => {
      const unique = [...new Set(labels)].filter(
        (label) => label.trim().length > 0,
      );
      if (unique.length === 0) return;
      await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "POST",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}/labels`,
          body: { labels: unique },
        },
        signal,
      );
    },

    updateIssueComment: async (
      { installationId, owner, name, commentId, body },
      signal,
    ) => {
      const comment = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "PATCH",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/comments/${commentId}`,
          body: { body },
        },
        signal,
      );
      return mapComment(comment);
    },

    createPullRequestReview: async (
      {
        installationId,
        owner,
        name,
        pullNumber,
        commitId,
        body,
        event,
        comments,
      },
      signal,
    ) => {
      const review = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "POST",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pullNumber}/reviews`,
          body: {
            commit_id: commitId,
            body,
            event,
            ...(comments && comments.length > 0
              ? { comments: [...comments] }
              : {}),
          },
        },
        signal,
      );
      return { id: numberValue(review.id) };
    },

    listPullRequestReviews: async (
      { installationId, owner, name, pullNumber },
      signal,
    ) => {
      const data = await authorized<Record<string, unknown>[]>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pullNumber}/reviews`,
        },
        signal,
      );
      return data.map((review) => ({
        id: numberValue(review.id),
        state: stringValue(review.state),
      }));
    },

    dismissPullRequestReview: async (
      { installationId, owner, name, pullNumber, reviewId, message },
      signal,
    ) => {
      await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "PUT",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${pullNumber}/reviews/${reviewId}/dismissals`,
          body: { message },
        },
        signal,
      );
    },

    createCheckRun: async (
      {
        installationId,
        owner,
        name,
        headSha,
        runName,
        status,
        conclusion,
        title,
        summary,
      },
      signal,
    ) => {
      const output =
        title || summary
          ? { title: title ?? runName, summary: summary ?? "" }
          : undefined;
      const run = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "POST",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/check-runs`,
          body: {
            head_sha: headSha,
            name: runName,
            status,
            ...(conclusion === undefined ? {} : { conclusion }),
            ...(output === undefined ? {} : { output }),
          },
        },
        signal,
      );
      return {
        id: numberValue(run.id),
        htmlUrl: stringValue(run.html_url),
      };
    },

    updateCheckRun: async (
      {
        installationId,
        owner,
        name,
        checkRunId,
        status,
        conclusion,
        title,
        summary,
      },
      signal,
    ) => {
      const output =
        title || summary
          ? { title: title ?? `Check ${checkRunId}`, summary: summary ?? "" }
          : undefined;
      const run = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "PATCH",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/check-runs/${checkRunId}`,
          body: {
            status,
            ...(conclusion === undefined ? {} : { conclusion }),
            ...(output === undefined ? {} : { output }),
          },
        },
        signal,
      );
      return {
        id: numberValue(run.id),
        htmlUrl: stringValue(run.html_url),
      };
    },

    getCheckRun: async (
      { installationId, owner, name, checkRunId },
      signal,
    ) => {
      const run = await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "GET",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/check-runs/${checkRunId}`,
        },
        signal,
      );
      const output = (run.output ?? {}) as { title?: unknown };
      return {
        id: numberValue(run.id),
        status: (["queued", "in_progress", "completed"].includes(
          String(run.status),
        )
          ? String(run.status)
          : "queued") as "queued" | "in_progress" | "completed",
        conclusion:
          typeof run.conclusion === "string" && run.conclusion.length > 0
            ? run.conclusion
            : null,
        title: typeof output.title === "string" ? output.title : null,
        htmlUrl: typeof run.html_url === "string" ? run.html_url : null,
      };
    },

    removeIssueLabels: async (
      { installationId, owner, name, number, labels },
      signal,
    ) => {
      for (const label of labels) {
        if (!label || label.trim().length === 0) continue;
        try {
          await authorized<Record<string, unknown>>(
            installationId,
            {
              method: "DELETE",
              path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/${number}/labels/${encodeURIComponent(label.trim())}`,
            },
            signal,
          );
        } catch {
          // Removing a label that is not present returns 404; treat as done.
        }
      }
    },

    deleteIssueComment: async (
      { installationId, owner, name, commentId },
      signal,
    ) => {
      await authorized<Record<string, unknown>>(
        installationId,
        {
          method: "DELETE",
          path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues/comments/${commentId}`,
        },
        signal,
      );
    },

    listInstallationRepositories: async (installationId, signal) => {
      const repositories: InstalledRepository[] = [];
      const perPage = 100;
      for (let page = 1; ; page += 1) {
        const data = await authorized<Record<string, unknown>>(
          installationId,
          {
            method: "GET",
            path: `/installation/repositories?per_page=${perPage}&page=${page}`,
          },
          signal,
        );
        const list = Array.isArray(data.repositories)
          ? (data.repositories as Record<string, unknown>[])
          : [];
        for (const repo of list) {
          const owner = objectOr(repo.owner);
          repositories.push({
            id: numberValue(repo.id),
            owner: stringValue(owner.login),
            name: stringValue(repo.name),
            fullName: stringValue(repo.full_name),
          });
        }
        if (list.length < perPage) return repositories;
      }
    },

    listAccessibleRepositories: async (limit = 100, signal) => {
      const perPage = Math.min(Math.max(limit, 1), 100);
      const items = await authorized<Record<string, unknown>[]>(
        "",
        {
          method: "GET",
          path: `/user/repos?per_page=${perPage}&sort=pushed&affiliation=owner,collaborator,organization_member`,
        },
        signal,
      );
      return (Array.isArray(items) ? items : []).map((repo) => {
        const owner = objectOr(repo.owner);
        return {
          id: numberValue(repo.id),
          owner: stringValue(owner.login),
          name: stringValue(repo.name),
          fullName: stringValue(repo.full_name),
        };
      });
    },

    listInstallations: async (signal) => {
      if (!appOptions) throw appOnlyUnavailable();
      // App 级端点：用 App JWT（每次现签），不需要安装令牌。
      const data = await request<Record<string, unknown>[]>(
        "/app/installations?per_page=100",
        {
          method: "GET",
          token: signAppJwt(appOptions.appId, appOptions.privateKeyPem, now()),
          signal,
        },
      );
      const list = Array.isArray(data) ? data : [];
      return list.map((installation) => ({
        id: String(numberValue(installation.id)),
      }));
    },
  };
}

const mergeMaximumPages = 100;
const mergeCheckStatuses = new Set([
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
]);
const mergeCheckConclusions = new Set([
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "success",
  "timed_out",
  "startup_failure",
]);
const mergeLegacyStates = new Set(["pending", "success", "failure", "error"]);
const mergeReviewStates = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
  "PENDING",
]);

function mergeResponseError(message: string): GitHubApiError {
  return new GitHubApiError(
    "invalid_request",
    `GitHub auto-merge response: ${message}`,
    200,
  );
}

function mergeObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw mergeResponseError("expected an object");
  return value as Record<string, unknown>;
}

function mergeString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0)
    throw mergeResponseError("expected a non-empty string");
  return value;
}

function mergeId(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw mergeResponseError("item ID was invalid");
  return value;
}

function mergePage(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > 100)
    throw mergeResponseError("page was incomplete or invalid");
  return value;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function numberValue(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function mapPullRequest(value: Record<string, unknown>): GitHubPullRequest {
  const head = objectOr(value.head);
  return {
    number: numberValue(value.number),
    title: stringValue(value.title),
    body: stringValue(value.body),
    state: value.state === "closed" ? "closed" : "open",
    headSha: stringValue(head.sha),
    headRef: stringValue(head.ref),
    changedFiles: numberValue(value.changed_files),
    additions: numberValue(value.additions),
    deletions: numberValue(value.deletions),
  };
}

function objectOr(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function mapIssue(value: Record<string, unknown>): GitHubIssue {
  const labels = Array.isArray(value.labels)
    ? value.labels
        .map((label) =>
          typeof label === "object" && label !== null
            ? stringValue((label as Record<string, unknown>).name)
            : stringValue(label),
        )
        .filter((label) => label.length > 0)
    : [];
  return {
    number: numberValue(value.number),
    title: stringValue(value.title),
    body: stringValue(value.body),
    state: value.state === "closed" ? "closed" : "open",
    htmlUrl: stringValue(value.html_url),
    author: stringOrNull(
      typeof value.user === "object" && value.user !== null
        ? (value.user as Record<string, unknown>).login
        : null,
    ),
    createdAt: stringValue(value.created_at),
    updatedAt: stringValue(value.updated_at),
    labels,
  };
}

function mapComment(value: Record<string, unknown>): GitHubIssueComment {
  return {
    id: numberValue(value.id),
    body: stringValue(value.body),
    htmlUrl: stringValue(value.html_url),
    author: stringOrNull(
      typeof value.user === "object" && value.user !== null
        ? (value.user as Record<string, unknown>).login
        : null,
    ),
    authorAssociation: authorAssociationValue(value.author_association),
    createdAt: stringValue(value.created_at),
    updatedAt: stringValue(value.updated_at),
  };
}

/** 只接受 GitHub 已知的取值；出现新取值时按未知（null）处理。 */
function authorAssociationValue(
  value: unknown,
): GitHubAuthorAssociation | null {
  return typeof value === "string" &&
    (githubAuthorAssociations as readonly string[]).includes(value)
    ? (value as GitHubAuthorAssociation)
    : null;
}
