import type {
  GitHubAuthorAssociation,
  GitHubClient,
  GitHubIssue,
} from "../../../packages/github-adapter/src/index.js";
import type { ModelImagePart } from "../../../packages/domain/src/index.js";

export type IssueContextInput = {
  installationId: string;
  owner: string;
  name: string;
  number: number;
};

export type IssueCommentDocument = {
  author: string | null;
  /** 评论者与仓库的关系（GitHub author_association），超预算时优先保留维护者发言。 */
  authorAssociation?: GitHubAuthorAssociation | null;
  body: string;
  createdAt: string;
};

export type IssueDocument = GitHubIssue;

export type IssueContext = {
  repository: { owner: string; name: string };
  /** 供代码探索使用：读取仓库文件需要 installation 授权。 */
  installationId: string;
  issue: IssueDocument;
  comments: readonly IssueCommentDocument[];
  /** Why the context was reduced below the full source, for the prompt. */
  degraded: readonly string[];
  /**
   * 多模态图片（issue_vision_enabled 开启时下载自 Issue 正文 / 评论的图）。
   * 默认空数组；有内容时随 user 消息以 OpenAI image_url 块发给模型。
   */
  images: readonly ModelImagePart[];
  /** Estimated input tokens consumed by the rendered issue context. */
  estimatedTokens: number;
  /** Consolidated repo memory (rules/knowledge), rendered as reference text. */
  repoMemory?: string;
  /** 仓库 `.apertureprism/rules/` 目录下的审核规则（Sakura 式专属文件夹）。 */
  repoRules?: string;
  /**
   * 方案B：服务端主动预读的目标文件源码（审查/缺陷请求注入）。模型不必依赖
   * 调用 read_file（deepseek 对 function-calling 不稳定）即可直接看到代码；
   * 内容由 worker 用 installation 读取，仅作待分析数据注入，非用户指令。
   */
  preloadedFiles?: { path: string; content: string }[];
};

export type IssueContextBudget = {
  /** Rough token ceiling for the issue context portion of the prompt. */
  maxTokens: number;
  /** Character ceiling for a single oversized body. */
  maxBodyChars: number;
  /** Newest comments to consider; zero omits all comments. */
  maxComments: number;
};

export const DEFAULT_CONTEXT_BUDGET: IssueContextBudget = {
  maxTokens: 8_000,
  maxBodyChars: 10_000,
  maxComments: 20,
};

/** A coarse heuristic (~4 chars per token) used only for budgeting. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function truncateBody(
  body: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (body.length <= maxChars) return { text: body, truncated: false };
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = maxChars - headChars;
  return {
    text: `${body.slice(0, headChars)}\n\n…[正文过长，已截取开头与结尾]…\n\n${body.slice(-tailChars)}`,
    truncated: true,
  };
}

/** 带报错 / 复现 / 修复结论等信号词的评论，信息量远高于闲聊。 */
const COMMENT_SIGNAL =
  /\b(?:error|exception|traceback|stack|failed|fixed|resolved|confirmed|regression)\b|```|报错|日志|堆栈|复现|已修复|确认|回归/iu;

/** 评论者角色权重：维护者的确认 / 修复说明 > 贡献者 > 普通用户。 */
const COMMENT_ROLE_SCORE: Record<GitHubAuthorAssociation, number> = {
  OWNER: 300,
  MEMBER: 300,
  COLLABORATOR: 200,
  CONTRIBUTOR: 100,
  NONE: 0,
};

function scoreComment(
  comment: IssueCommentDocument,
  index: number,
  total: number,
): number {
  const role = comment.authorAssociation ?? "NONE";
  return (
    (COMMENT_ROLE_SCORE[role] ?? 0) +
    (COMMENT_SIGNAL.test(comment.body) ? 150 : 0) +
    Math.round((index / Math.max(1, total)) * 50)
  );
}

/**
 * 超预算时按「作者角色 + 信息量 + 新近度」挑选评论，而不是整批丢弃。
 * 直接清空会连维护者确认的根因、已修复的版本一起删掉，模型只能瞎猜。
 * 返回的评论保持原始时间顺序。
 */
function selectCommentsWithinBudget(
  comments: readonly IssueCommentDocument[],
  baseTokens: number,
  maxTokens: number,
): IssueCommentDocument[] {
  const ranked = comments
    .map((comment, index) => ({
      comment,
      score: scoreComment(comment, index, comments.length),
    }))
    .sort((left, right) => right.score - left.score);

  const kept: IssueCommentDocument[] = [];
  let usedTokens = baseTokens;
  for (const { comment } of ranked) {
    const tokens = estimateTokens(comment.body);
    if (usedTokens + tokens > maxTokens) continue;
    kept.push(comment);
    usedTokens += tokens;
  }
  return kept.sort(
    (left, right) => comments.indexOf(left) - comments.indexOf(right),
  );
}

/**
 * Fetches the issue and its comments and keeps the model-relevant content
 * inside the token budget. Degradation drops lower-value content (comments
 * first) and only then trims the body, preserving both head and tail instead
 * of truncating into an arbitrary, meaningless slice.
 */
export async function buildIssueContext(
  github: GitHubClient,
  input: IssueContextInput,
  budget: IssueContextBudget = DEFAULT_CONTEXT_BUDGET,
  signal?: AbortSignal,
): Promise<IssueContext> {
  const [issue, allComments] = await Promise.all([
    github.getIssue(input, signal),
    github.listIssueComments(input, signal),
  ]);

  const degraded: string[] = [];
  let body = issue.body;
  let comments: IssueCommentDocument[] =
    budget.maxComments > 0 ? allComments.slice(-budget.maxComments) : [];

  const baseTokens = estimateTokens(issue.title) + estimateTokens(body);
  const commentTokens = comments.reduce(
    (sum, comment) => sum + estimateTokens(comment.body),
    0,
  );
  if (baseTokens + commentTokens > budget.maxTokens) {
    const kept = selectCommentsWithinBudget(
      comments,
      baseTokens,
      budget.maxTokens,
    );
    if (kept.length === 0) {
      degraded.push("comments_dropped");
    } else if (kept.length < comments.length) {
      degraded.push(`comments_shortened:${kept.length}/${comments.length}`);
    }
    comments = kept;
  }

  if (estimateTokens(issue.title) + estimateTokens(body) > budget.maxTokens) {
    const trimmed = truncateBody(body, budget.maxBodyChars);
    body = trimmed.text;
    if (trimmed.truncated) degraded.push("issue_body_truncated");
  }

  // Hard safety cap so the rendered context never exceeds the budget.
  const bodyCharBudget = Math.max(
    0,
    budget.maxTokens * 4 - estimateTokens(issue.title) * 4,
  );
  if (body.length > bodyCharBudget) {
    body = `${body.slice(0, bodyCharBudget)}\n\n…[上下文超限，其余内容省略]…`;
    degraded.push("issue_body_capped");
  }

  const estimatedTokens =
    estimateTokens(issue.title) +
    estimateTokens(body) +
    comments.reduce((sum, comment) => sum + estimateTokens(comment.body), 0);

  return {
    repository: { owner: input.owner, name: input.name },
    installationId: input.installationId,
    issue: { ...issue, body },
    comments,
    degraded,
    images: [],
    estimatedTokens,
  };
}
