import {
  parseIssueAnalysisJson,
  type GradedIssueAnalysis,
  type IssueAssessment,
  type IssueAnalysisResult,
  type IssueEvidenceLevel,
} from "../../../packages/contracts/src/index.js";
import type {
  ModelAttemptOutcome,
  ModelCandidate,
  ModelInvocationRequest,
  ModelProviderAdapter,
  ModelRoutingResult,
  ModelUsage,
} from "../../../packages/domain/src/index.js";
import {
  routeModelInvocation,
  type RetryPolicy,
} from "../../../packages/model-router/src/index.js";
import {
  builtinTools,
  runToolLoop,
  type ToolExecutionContext,
} from "../../../packages/pr-review/src/index.js";
import type { IssueContext } from "./context.js";
import {
  groundIssueAnalysis,
  type GroundingPolicy,
  type EvidenceAudit,
} from "./evidence.js";
import { buildEvidenceGaps, type EvidenceGap } from "./evidence-gaps.js";
import {
  applyHighGradeCritique,
  buildHighGradeCritiqueRequest,
  parseHighGradeCritique,
  shouldRequestHighGradeCritique,
  type HighGradeCritique,
  type IssueCriticOptions,
} from "./critic.js";
import {
  assessIssueTriage,
  type IssueTriage,
  type IssueTriagePolicy,
} from "./triage.js";

/** 分诊和引用审计跟着分析一同入库，原有 result 契约保持不变。 */
export type IssueAnalysisReport = GradedIssueAnalysis & {
  triage?: IssueTriage;
  evidenceAudit?: EvidenceAudit;
  sourceRead?: "unavailable";
  /**
   * 降级前的模型判断与证据等级。旧结果没有该字段；展示方应把它当作
   * “条件性判断 + 已核实程度”，不要把 claimed 当成已验证结论。
   */
  assessment?: IssueAssessment;
  /** 被证据门槛降级时，还缺哪一类证据；用于补证跟进，不参与自动打标。 */
  evidenceGaps?: EvidenceGap[];
  /** 高等级结果经过独立复核时的结论。keep 也保留，便于审计。 */
  critique?: HighGradeCritique;
};
import {
  buildIssueAnalysisMessages,
  buildIssueAnalysisRepairRequest,
  buildIssueAnalysisRequest,
  CODE_ACCESS_UNKNOWN_PATH,
  type IssueResultSection,
  type PromptMode,
} from "./prompt.js";

export type IssueAnalyzerOptions = {
  /**
   * 证据引用校验策略。缺省 **enforce**：把输入里找不到出处的引用剔除后重新评级，
   * 避免模型编造引用却仍拿到 S1/P1。历史上缺省是 report（只审计不降级），线上
   * 没有任何调用方显式传 enforce，等于这条防线默认关闭。
   */
  evidenceGrounding?: GroundingPolicy;
  /**
   * 高等级结果（最终仍为 S0/S1 或 P0/P1）的独立复核。只允许维持或降级；
   * 模型输出不合法/超时/失败时失败开放，保留主分析原结果。
   * 默认关闭；worker 会启用并传入候选集。
   */
  critic?: IssueCriticOptions;
  /** 可选的仓库分诊队列和必填信息策略。 */
  triagePolicy?: IssueTriagePolicy;
  adapters: ReadonlyMap<string, ModelProviderAdapter>;
  candidates: readonly ModelCandidate[];
  /** Shared logical deadline across main call, retries, and the repair. */
  deadlineMs: number;
  retryPolicy: RetryPolicy;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /**
   * Issue 系统提示词版本（如 "v6"）。缺省用当前版本；改「分析设置 → Issue 提示词
   * 版本」可在线回退到历史版本，无需重新部署。
   */
  promptVersion?: string;
  /**
   * 分析强度模式（adaptive / light / full）。缺省 adaptive（分类差异化）；
   * 改「分析设置 → Issue 提示词模式」可全局轻量或全量。
   */
  promptMode?: PromptMode;
  /**
   * 结果区块开关（summary / probable_cause / missing_information / …）。
   * 缺省全开。关闭的区块：prompt 不要求输出，且校验后强制清空对应字段，
   * 保证评论 / 结果页 / 标签都不再出现。
   */
  sections?: ReadonlySet<IssueResultSection>;
  /**
   * 按 Issue 类别分别配置的结果区块开关（#28）。
   * - prompt 阶段（前置）：用标题 / 标签的启发式猜测类别，取对应组的开关；
   * - 校验阶段（后置）：用模型输出的真实 category 取对应组的开关。
   * 缺省时回落到 `sections`（未配置该类别时也用 `sections` 兜底）。
   */
  sectionsByCategory?: Readonly<{
    bug?: ReadonlySet<IssueResultSection>;
    feature?: ReadonlySet<IssueResultSection>;
    default?: ReadonlySet<IssueResultSection>;
  }>;
  /**
   * 开启后主分析先做一轮工具探索，让模型读取仓库源码再作答。不开启时模型只能
   * 看到 Issue 文本，无法给出定位到文件与位置的修复建议。默认关闭：探索会显著
   * 增加 token 消耗与单任务耗时。
   *
   * 前提：模型网关必须支持 tools / function calling。NAS 上的 newapi 网关实测
   * 对携带 tools 的请求返回 5xx（与它对 response_format 的已知问题同类，见
   * model-router/src/openai-compatible.ts 中的注释），此时任务会重试直至失败。
   */
  tools?: {
    context: ToolExecutionContext;
    maxRounds?: number;
    /**
     * 强制读仓：审查/缺陷任务开启后，若模型未调用任何工具就打算收尾（输出
     * "无代码访问能力"等逃避模板），runToolLoop 会插入强制指令要求它先读取
     * 目标文件再作答。仅当 tools 注入时有意义。
     */
    forceToolUse?: boolean;
  };
};

/**
 * 是否为「代码审查请求」（issue #60 / #14）：
 * 用户请 bot 去检查某个文件 / 代码有没有 bug（常见于外部仓库「帮我看看 xxx 的
 * bug」），而不是报告一个带复现步骤的缺陷。这类请求的模型输出天然是一份自由
 * 格式缺陷清单，很多时候无法通过结构化 JSON 契约校验；命中时允许在 repair 仍
 * 失败后走宽松降级，把原始清单发布出去，而不是只回一条「分析未完成」。
 *
 * 只在 repair 两次都拿不到合法 JSON 之后才咨询这个判定，因此即使放宽也不会把
 * 正常输出 JSON 的分析降级——判定的是「模型确实在写自由文本」的审查请求。
 */
function isCodeReviewRequest(context: IssueContext): boolean {
  const title = context.issue.title ?? "";
  const body = context.issue.body ?? "";
  const hay = `${title}\n${body}`;
  // 点名了源码文件（如 main.py / app.js）并要求查问题。
  const namesFileWithBug =
    /[\w.-]+\.(py|js|ts|tsx|go|java|rs|c|cpp|h|sh|json)\b[\s\S]{0,24}(bug|错误|缺陷|问题|毛病|哪里不对|哪里有问题)/i.test(
      hay,
    );
  // 审查动作 + 代码/源码/文件 目标 + 缺陷词（字符序不限）。
  const reviewsCodeAgainstBug =
    /(找|查|检查|审查|审阅|看看|找找|查看|看下)[\s\S]{0,12}(代码|源码|文件|仓库)[\s\S]{0,12}(bug|错误|缺陷|问题|毛病)/i.test(
      hay,
    ) ||
    /(代码|源码)[\s\S]{0,12}(找|查|检查|审查|看看)[\s\S]{0,12}(bug|错误|缺陷|问题|毛病)/i.test(
      hay,
    );
  return namesFileWithBug || reviewsCodeAgainstBug;
}

/**
 * 清洗 reasoning 模型的思考样板（issue #60 补充）：deepseek-v4-pro 等模型的
 * 输出可能是「自述如何回答 / 复述 prompt / 规划输出」的思考过程混着真实缺陷
 * 条目。宽松降级发布前把纯思考行剥掉，只保留用户可读的缺陷清单（列表项、
 * 代码符号、中文说明等）。
 */
function stripReasoningProse(rawText: string): string {
  const lines = rawText.split(/\r?\n/).map((line) => line.trim());
  const kept: string[] = [];
  let sawSubstance = false;
  for (const line of lines) {
    if (line.length === 0) {
      if (sawSubstance && kept.length > 0 && kept[kept.length - 1] !== "")
        kept.push("");
      continue;
    }
    // 列出的缺陷条目：列表标记、代码符号、编号、行号引用等——视为实质内容。
    const isSubstance =
      /^[-*•]\s|^\d+[.)、]\s|`[^`]+`|\bdef\b|→|：/.test(line) ||
      // eslint-disable-next-line no-control-regex -- 有意匹配非 ASCII（中文等实质内容）
      /[^\x00-\x7F]/.test(line);
    // 纯英文思考样板：自我指令 / 复述任务 / 规划输出。
    const isRecap =
      /^(we|i|you|the|our|my)\s+(need|should|must|can|have|are|will|want)\b/i.test(
        line,
      ) ||
      /^(now|please|note|remember|careful|importantly|first|finally|in\s+conclusion|to\s+comply|let['’]?s)\b/i.test(
        line,
      ) ||
      /(must|need to|should)\s+(output|produce|return|follow|comply|provide|be)\b/i.test(
        line,
      ) ||
      /(output should|please output|valid json|json object|per contract|as required|according to (the )?(prompt|instruction|contract)|contract compliance|comply: category|category bug|produce valid)/i.test(
        line,
      );
    if (isSubstance || !isRecap) {
      kept.push(line);
      if (isSubstance) sawSubstance = true;
    }
  }
  const cleaned = kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  // 清洗后若连一条实质内容都没有（全是思考模板），退回原文兜底，不丢信息。
  return cleaned.length >= 40 || rawText.trim().length < 40
    ? cleaned
    : rawText.trim();
}

/**
 * 宽松降级：把模型输出的原始缺陷清单包装成一份合法分析结果，使评论能展示真实
 * 的代码审查产出，而不是「分析未完成」的泛化失败消息（issue #60）。structured
 * 信息（severity/priority/evidence）无法从自由文本中可靠提取，统一保守取值，
 * 并把降级原因记入 adjustments 以便用户知情。
 */
function lenientCodeReviewOutcome(
  rawText: string,
  usage: ModelUsage,
  candidate: ModelCandidate,
  attempts: readonly ModelAttemptOutcome[],
  durationMs: number,
): {
  outcome: "valid";
  analysis: GradedIssueAnalysis;
  usage: ModelUsage;
  candidate: ModelCandidate;
  attempts: readonly ModelAttemptOutcome[];
  durationMs: number;
} {
  const trimmed = stripReasoningProse(rawText ?? "");
  const summary =
    trimmed.length > 0 ? trimmed.slice(0, 2_000) : "（模型未返回具体缺陷清单）";
  const analysis: GradedIssueAnalysis = {
    result: {
      contractVersion: "issue-analysis/v1",
      category: "bug",
      summary,
      severity: "unknown",
      priority: "needs_triage",
      quality: trimmed.length > 0 ? "actionable" : "invalid",
      proposedChanges: [],
      evidence: [],
      missingInformation: [],
      troubleshooting: [],
      suggestedLabels: ["code-review"],
      suggestedActions:
        trimmed.length > 0
          ? ["请人工核对上方缺陷清单，确认后再实施修改。"]
          : [],
      confidence: { severity: 0, rootCause: 0, suggestion: 0.5 },
    },
    adjustments: [
      {
        field: "severity",
        from: "schema-json",
        to: "raw-text",
        reason:
          "代码审查请求的模型输出未通过结构化契约校验，已按原始缺陷清单发布（issue #60）。",
      },
    ],
  };
  return {
    outcome: "valid",
    analysis,
    usage,
    candidate,
    attempts,
    durationMs,
  };
}

export type IssueAnalysisOutcome =
  | {
      outcome: "valid";
      analysis: IssueAnalysisReport;
      usage: ModelUsage;
      candidate: ModelCandidate;
      attempts: readonly ModelAttemptOutcome[];
      /** Wall-clock time consumed by the model phase, including the repair. */
      durationMs: number;
    }
  | {
      outcome: "invalid";
      usage: ModelUsage;
      attempts: readonly ModelAttemptOutcome[];
      durationMs: number;
    };

function totalUsage(...usage: readonly ModelUsage[]): ModelUsage {
  return usage.reduce(
    (total, entry) => ({
      inputTokens: total.inputTokens + entry.inputTokens,
      outputTokens: total.outputTokens + entry.outputTokens,
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
}

/**
 * 前置：prompt 阶段取**所有分类组的并集**。
 *
 * 早期实现用标题 / 标签的关键词猜类别再取对应组，猜错就等于不让模型输出某些
 * 字段（例如把 bug 猜成 feature，missing_information 被整段禁掉），再准的后置
 * 过滤也救不回来。prompt 阶段放宽到并集，只保留后置按真实 category 的裁剪。
 */
function resolvePromptSections(
  options: Pick<IssueAnalyzerOptions, "sections" | "sectionsByCategory">,
): ReadonlySet<IssueResultSection> | undefined {
  if (!options.sectionsByCategory) return options.sections;
  const union = new Set<IssueResultSection>(options.sections ?? []);
  for (const group of Object.values(options.sectionsByCategory)) {
    for (const section of group ?? []) union.add(section);
  }
  return union;
}

/**
 * 后置：按模型输出的真实 category 选择区块组。未配置该类别时回落到 default / options.sections。
 */
function resolveResultSections(
  options: Pick<IssueAnalyzerOptions, "sections" | "sectionsByCategory">,
  category: string,
): ReadonlySet<IssueResultSection> | undefined {
  if (!options.sectionsByCategory) return options.sections;
  const key =
    category === "bug" || category === "feature" ? category : "default";
  return (
    options.sectionsByCategory[key] ??
    options.sectionsByCategory.default ??
    options.sections
  );
}

/**
 * 结果区块后置过滤：关闭的区块在 prompt 里已不要求输出，但模型仍可能不守约，
 * 这里对校验后的结果强制清空对应字段，保证评论 / 结果页 / 标签都不再出现。
 * summary 始终保留（契约硬性要求）。缺省（sections 未传）不修改原结果。
 */
function applyResultSections(
  graded: GradedIssueAnalysis,
  sections?: ReadonlySet<IssueResultSection>,
): GradedIssueAnalysis {
  if (!sections) return graded;
  const result = graded.result;
  // 先剔除可选字段：条件展开只能「加」不能「删」，留着会在 ...result 时被原样带回。
  const {
    suggestedTitle: _title,
    probableCause: _cause,
    suggestedAssignee: _assignee,
    ...rest
  } = result;

  const next: IssueAnalysisResult = {
    ...rest,
    rootCauseHypotheses: sections.has("probable_cause")
      ? (result.rootCauseHypotheses ?? [])
      : [],
    troubleshooting: sections.has("troubleshooting")
      ? result.troubleshooting
      : [],
    proposedChanges: sections.has("proposed_changes")
      ? result.proposedChanges
      : [],
    evidence: sections.has("evidence") ? result.evidence : [],
    missingInformation: sections.has("missing_information")
      ? result.missingInformation
      : [],
    suggestedLabels: sections.has("suggested_labels")
      ? result.suggestedLabels
      : [],
    suggestedActions: sections.has("suggested_actions")
      ? result.suggestedActions
      : [],
    ...(sections.has("suggested_title") && result.suggestedTitle !== undefined
      ? { suggestedTitle: result.suggestedTitle }
      : {}),
    ...(sections.has("probable_cause") && result.probableCause !== undefined
      ? { probableCause: result.probableCause }
      : {}),
    ...(sections.has("suggested_assignee") &&
    result.suggestedAssignee !== undefined &&
    result.suggestedAssignee.length > 0
      ? { suggestedAssignee: result.suggestedAssignee }
      : {}),
  };

  return { ...graded, result: next };
}

/**
 * 缺省证据策略：enforce + 至少 12 个字符的摘录。低于这个长度的引用无法核对
 * 出处（「500」「报错了」），不足以支撑任何一个等级。
 */
const DEFAULT_EVIDENCE_GROUNDING: GroundingPolicy = {
  mode: "enforce",
  minimumExcerptLength: 12,
};

/**
 * 判断 locator 是否真的落在本次读到的源码里：给了行号就校验范围，给了符号就
 * 校验该符号是否出现在对应区域。只做保守判断——认不出来（纯文件名等）就放行，
 * 明显越界或明显编造的才剔除。
 */
function locatorIsGrounded(locator: string, content: string): boolean {
  const lines = content.split(/\r?\n/u);
  const range = locator.match(/\bL?(\d+)(?:\s*[-–~]\s*L?(\d+))?\b/u);
  const start = range?.[1] === undefined ? undefined : Number(range[1]);
  const end =
    range?.[1] === undefined ? undefined : Number(range[2] ?? range[1]);

  if (
    start !== undefined &&
    (start < 1 || end === undefined || end < start || end > lines.length)
  ) {
    return false;
  }

  const symbol = locator
    .replace(range?.[0] ?? "", " ")
    .replace(/[`"'()（）:：,，]/gu, " ")
    .split(/\s+/u)
    .find((word) => /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u.test(word));

  // 没有可校验的符号时，行号校验通过就算命中。
  if (symbol === undefined) return start !== undefined;

  const region =
    start === undefined
      ? content
      : lines.slice(Math.max(0, start - 6), end! + 5).join("\n");

  return region.includes(symbol);
}

/** 第一次规则调整的 `from` 就是模型原始判断；后续调整都以它为准。 */
function claimedLevel<T extends string>(
  current: T,
  adjustments: readonly { field: string; from: string }[],
  field: "severity" | "priority",
): T {
  return (
    (adjustments.find((item) => item.field === field)?.from as T) ?? current
  );
}

/** 引用存在只说明“说过”；只有来自本次已读源码的匹配才标成源码佐证。 */
function evidenceLevelFromAudit(audit: EvidenceAudit): IssueEvidenceLevel {
  const verified = audit.matches.filter((match) => match.verified);
  if (verified.length === 0) return "none";
  return verified.some((match) => match.source?.kind === "file")
    ? "code_corroborated"
    : "reported";
}

/**
 * Runs the main analysis, validates the contract, and performs exactly one
 * bounded repair when the contract fails. A still-invalid result is reported
 * as `invalid` so the engine can retry the task; no automatic decision is
 * ever published from an unvalidated response.
 */
export async function analyzeIssue(
  options: IssueAnalyzerOptions,
  context: IssueContext,
): Promise<IssueAnalysisOutcome> {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const remainingMsFrom = () =>
    Math.max(0, options.deadlineMs - (now() - startedAt));

  // 所有成功路由结果在同一处收集：工具探索、修复的 token 都有账可查。
  const invocations: ModelRoutingResult[] = [];
  const invokeOnce = async (request: ModelInvocationRequest) => {
    const result = await routeModelInvocation(options.adapters, {
      candidates: options.candidates,
      request,
      deadlineMs: remainingMsFrom(),
      retryPolicy: options.retryPolicy,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      now,
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    });
    invocations.push(result);
    return result;
  };

  // 空响应重试（与 pr-review 工具循环的 invokeWithEmptyRetry 同策略）：部分
  // reasoning 模型（如 DeepSeek/MiniMax 渠道）在携带预读源码的大请求下偶发
  // 返回「既无 content 也无 tool_calls」的空消息。这是瞬态抖动而非真实失败，
  // 直接上抛会让整个分析无谓地致命失败（issue #72 现场）。
  const invokeOnceWithEmptyRetry: typeof invokeOnce = async (request) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await invokeOnce(request);
      } catch (error) {
        const emptyResponse =
          error instanceof Error &&
          /did not contain message content/.test(error.message);
        if (!emptyResponse || attempt >= 2) throw error;
      }
    }
  };

  // 开启探索时直接进入工具循环，避免先花一次模型调用再丢弃其回答。
  const sourceFiles = new Map(
    (context.preloadedFiles ?? [])
      .filter((file) => file.content.trim())
      .map((file) => [file.path, file]),
  );
  const codeAccess =
    options.tools || sourceFiles.size > 0 ? "enabled" : "disabled";
  let mainContent: string;
  if (options.tools) {
    // Model routing bounds each invocation; the same analysis budget must also
    // stop repository reads between model rounds.
    const toolDeadline = AbortSignal.timeout(Math.ceil(remainingMsFrom()));
    const toolSignal = options.signal
      ? AbortSignal.any([options.signal, toolDeadline])
      : toolDeadline;
    const loop = await runToolLoop(
      (request) =>
        invokeOnceWithEmptyRetry(request).then((result) => result.response),
      buildIssueAnalysisMessages(
        context,
        options.promptVersion,
        options.promptMode,
        resolvePromptSections(options),
        codeAccess,
      ),
      {
        ...options.tools.context,
        maxFileBytes: Math.min(
          options.tools.context.maxFileBytes ?? 60_000,
          60_000,
        ),
        searchFiles: options.tools.context.searchFiles ?? [
          ...sourceFiles.values(),
        ],
      },
      {
        signal: toolSignal,
        tools: builtinTools(),
        requireSourceRead: true,
        hasPreloadedSource: sourceFiles.size > 0,
        exploreInstruction:
          "你可以调用 search_code / get_git_history / read_file / list_directory / get_git_info 查看仓库源码与近期改动，" +
          "以定位这个 Issue 涉及的真实代码位置（缺陷类：问题出在哪个文件；" +
          "功能请求 / enhancement 类：相关功能现状在哪个文件、改动应落在哪）。请先定位再作答：\n" +
          "- 先用 search_code 搜报错原文、函数名或模块名，再用 read_file 读取命中的文件；需要判断回归时用 get_git_history 查看相关路径的近期提交。搜索摘要不是已读源码，不能直接当证据。\n" +
          '- 已有明确路径时直接读取；否则用 list_directory 且 path 传空字符串 "" 查看仓库根目录，' +
          "再据结果用相对路径进入子目录并用 read_file 读取实现。列目录本身不算读取源码。\n" +
          "- 优先读 README 等文档，理解该功能 / 命令 / 指令的正确使用与触发方式，" +
          "据此判断报告者的操作是否符合预期（很多「指令没反应 / 按钮不存在」其实是触发方式问题，先自查再下结论）。\n" +
          "- 如果用户点名要求检查某个文件或代码（如「检查 main.py 的 bug」），必须当场" +
          "用 read_file 读取该文件（连同其依赖/同目录文件），逐条找出真实代码错误并回报，" +
          "不要只做成建议步骤或反问更多信息。\n" +
          "- 功能请求 / enhancement 类 Issue 同样必须先读仓：读相关实现与配置，" +
          "让 proposedChanges 落到真实文件与位置上，不要输出「未读取源码，路径待确认」占位。\n" +
          "proposedChanges 里的 path 必须是你确实读到过的真实文件；找不到相关代码时省略该字段并说明原因，不要凭猜测编造路径或行号。",
        ...(options.tools.maxRounds === undefined
          ? {}
          : { maxRounds: options.tools.maxRounds }),
        ...(options.tools.forceToolUse === undefined
          ? {}
          : { forceToolUse: options.tools.forceToolUse }),
      },
    );
    mainContent = loop.messages[loop.messages.length - 1]?.content ?? "";
    for (const file of loop.sourceFiles) {
      const previous = sourceFiles.get(file.path);
      if (!previous || file.content.length >= previous.content.length) {
        sourceFiles.set(file.path, file);
      }
    }
  } else {
    const result = await invokeOnceWithEmptyRetry(
      buildIssueAnalysisRequest(
        context,
        options.promptVersion,
        options.promptMode,
        resolvePromptSections(options),
        codeAccess,
      ),
    );
    mainContent = result.response.content;
  }
  const main = invocations.at(-1)!; // 两条分支都至少完成一次模型调用。
  const mainUsage = totalUsage(
    ...invocations.map((invocation) => invocation.response.usage),
  );
  const mainAttempts = invocations.flatMap((invocation) => invocation.attempts);
  const evidenceContext = {
    ...context,
    preloadedFiles: [...sourceFiles.values()],
  };
  const report = (analysis: GradedIssueAnalysis): IssueAnalysisReport => {
    const grounded = groundIssueAnalysis(
      analysis,
      evidenceContext,
      options.evidenceGrounding ?? DEFAULT_EVIDENCE_GROUNDING,
    );
    if (options.tools) {
      // 读过源码之后，path 必须在其中，locator 也必须能在该文件里命中；否则
      // 一路保留行号只会让用户照着错位置排查。剔除后仍保留文字建议。
      const droppedLocators: string[] = [];
      grounded.analysis.result.proposedChanges = (
        grounded.analysis.result.proposedChanges ?? []
      ).map((change) => {
        const file = sourceFiles.get(change.path);
        if (!file) {
          return { path: CODE_ACCESS_UNKNOWN_PATH, change: change.change };
        }
        if (
          change.locator &&
          !locatorIsGrounded(change.locator, file.content)
        ) {
          droppedLocators.push(`${change.path} ${change.locator}`);
          return { path: change.path, change: change.change };
        }
        return change;
      });
      if (droppedLocators.length > 0) {
        grounded.analysis = {
          ...grounded.analysis,
          adjustments: [
            ...grounded.analysis.adjustments,
            {
              field: "proposedChanges",
              from: "with-locator",
              to: "path-only",
              reason: `以下定位未能在已读源码中命中，已移除：${droppedLocators.join("；")}`,
            },
          ],
        };
      }
    }

    // 根因候选中的源码位置同样只能是本次实际读过的文件。与 proposedChanges
    // 不同，这里不保留占位路径：一个根因假设没有已核实的代码位置也可以成立，
    // 但绝不能带一个看似精确的假位置。
    const droppedHypothesisLocations: string[] = [];
    const hypotheses = grounded.analysis.result.rootCauseHypotheses ?? [];
    if (hypotheses.some((hypothesis) => hypothesis.codeLocations.length > 0)) {
      grounded.analysis.result.rootCauseHypotheses = hypotheses.map(
        (hypothesis) => ({
          ...hypothesis,
          codeLocations: hypothesis.codeLocations.filter((location) => {
            const file = sourceFiles.get(location.path);
            const groundedLocation =
              file !== undefined &&
              (location.locator === undefined ||
                locatorIsGrounded(location.locator, file.content));
            if (!groundedLocation) {
              droppedHypothesisLocations.push(
                `${location.path}${location.locator ? ` ${location.locator}` : ""}`,
              );
            }
            return groundedLocation;
          }),
        }),
      );
      if (droppedHypothesisLocations.length > 0) {
        grounded.analysis = {
          ...grounded.analysis,
          adjustments: [
            ...grounded.analysis.adjustments,
            {
              field: "rootCauseHypotheses",
              from: "with-codeLocations",
              to: "without-unverified-locations",
              reason: `以下根因定位未能在已读源码中命中，已移除：${droppedHypothesisLocations.join("；")}`,
            },
          ],
        };
      }
    }
    const assessment: IssueAssessment = {
      claimedSeverity: claimedLevel(
        grounded.analysis.result.severity,
        grounded.analysis.adjustments,
        "severity",
      ),
      claimedPriority: claimedLevel(
        grounded.analysis.result.priority,
        grounded.analysis.adjustments,
        "priority",
      ),
      evidenceLevel: evidenceLevelFromAudit(grounded.audit),
    };
    return {
      ...grounded.analysis,
      assessment,
      evidenceGaps: buildEvidenceGaps({
        result: grounded.analysis.result,
        assessment,
      }),
      evidenceAudit: grounded.audit,
      triage: assessIssueTriage(context, options.triagePolicy),
      ...(options.tools && sourceFiles.size === 0
        ? { sourceRead: "unavailable" as const }
        : {}),
    };
  };

  /**
   * 高等级结果在发布前再让独立模型做一次反方复核。critic 只能降级，
   * 不会升级；任何错误、空结果或解析失败都保留原分析（高等级再差也
   * 比一个被复核流程意外丢掉的答案可解释）。
   */
  const finalize = async (
    analysis: IssueAnalysisReport,
    usage: ModelUsage,
    candidate: ModelCandidate,
    attempts: readonly ModelAttemptOutcome[],
  ): Promise<IssueAnalysisOutcome> => {
    const base: IssueAnalysisOutcome = {
      outcome: "valid",
      analysis,
      usage,
      candidate,
      attempts,
      durationMs: now() - startedAt,
    };
    if (!options.critic?.enabled || !shouldRequestHighGradeCritique(analysis))
      return base;
    const criticCandidates = options.critic.candidates ?? options.candidates;
    const criticAdapters = options.critic.adapters ?? options.adapters;
    if (criticCandidates.length === 0 || remainingMsFrom() < 750) return base;
    try {
      const critique = await routeModelInvocation(criticAdapters, {
        candidates: criticCandidates,
        request: buildHighGradeCritiqueRequest(context, analysis),
        deadlineMs: remainingMsFrom(),
        retryPolicy: options.retryPolicy,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        now,
        ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
      });
      const parsed = parseHighGradeCritique(critique.response.content);
      if (!parsed) return base;
      return {
        outcome: "valid",
        analysis: applyHighGradeCritique(analysis, parsed),
        usage: totalUsage(usage, critique.response.usage),
        candidate,
        attempts: [...attempts, ...critique.attempts],
        durationMs: now() - startedAt,
      };
    } catch {
      options.signal?.throwIfAborted();
      return base;
    }
  };

  const gradingOptions = { exploredCode: sourceFiles.size > 0 };
  const validation = parseIssueAnalysisJson(mainContent, gradingOptions);
  if (validation.outcome === "valid") {
    return await finalize(
      report(
        applyResultSections(
          validation.analysis,
          resolveResultSections(options, validation.analysis.result.category),
        ),
      ),
      mainUsage,
      main.candidate,
      mainAttempts,
    );
  }

  const remainingMs = remainingMsFrom();
  const repair = await routeModelInvocation(options.adapters, {
    candidates: options.candidates,
    request: buildIssueAnalysisRepairRequest(
      evidenceContext,
      // 修复要基于实际待修的那份输出：开启探索时是循环结果，而非被丢弃的首答。
      mainContent,
      validation.issues,
      options.promptVersion,
      options.promptMode,
      resolvePromptSections(options),
      sourceFiles.size > 0 ? "enabled" : "disabled",
    ),
    deadlineMs: remainingMs,
    retryPolicy: options.retryPolicy,
    // Prefer the candidate that already answered, so repairs stay consistent.
    stickyCandidate: main.candidate,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    now,
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  });

  const repaired = parseIssueAnalysisJson(
    repair.response.content,
    gradingOptions,
  );
  const attempts = [...mainAttempts, ...repair.attempts];
  const usage = totalUsage(mainUsage, repair.response.usage);

  if (repaired.outcome === "valid") {
    return await finalize(
      report(
        applyResultSections(
          repaired.analysis,
          resolveResultSections(options, repaired.analysis.result.category),
        ),
      ),
      usage,
      repair.candidate,
      attempts,
    );
  }

  // 宽松降级（issue #60）：代码审查请求（外部仓库「帮我检查 xxx 的 bug」）的模型
  // 输出是自由格式缺陷清单，JSON 契约校验天然难以通过，main + repair 两次都拿不
  // 到合法 JSON 时仍不回泛化失败，而是把评审产物直接发布——用户要的是缺陷结论，
  // 不是「分析未完成」。
  if (isCodeReviewRequest(context)) {
    const raw = repair.response.content.trim();
    if (raw.length > 0) {
      const fallback = lenientCodeReviewOutcome(
        raw,
        usage,
        repair.candidate,
        attempts,
        now() - startedAt,
      );
      return { ...fallback, analysis: report(fallback.analysis) };
    }
  }

  return { outcome: "invalid", usage, attempts, durationMs: now() - startedAt };
}
