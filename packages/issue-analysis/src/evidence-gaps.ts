import {
  highPriorityLevels,
  highSeverityLevels,
  type IssueAnalysisResult,
  type IssueAssessment,
} from "../../../packages/contracts/src/index.js";

/**
 * 当高等级被证据门槛降级时，告诉调用方“还缺哪一类证据”。
 * 这不是新的评级字段：result 仍然是服务端最终采纳的值。
 */
export type EvidenceGapNeed =
  "reproduction_steps" | "logs" | "stack_trace" | "data_loss" | "security_path";

export type EvidenceGap = {
  field: "severity" | "priority";
  claimed: string;
  supported: string;
  needs: readonly EvidenceGapNeed[];
  /** 给报告者的一条具体补证问题，不是通用模板。 */
  question: string;
};

type GapInput = {
  result: Pick<IssueAnalysisResult, "category" | "severity" | "priority">;
  assessment?: IssueAssessment | undefined;
};

function isDefectCategory(category: IssueAnalysisResult["category"]): boolean {
  return (
    category === "bug" || category === "security" || category === "performance"
  );
}

function needsFor(
  category: IssueAnalysisResult["category"],
): EvidenceGapNeed[] {
  return category === "security"
    ? [
        "security_path",
        "stack_trace",
        "logs",
        "reproduction_steps",
        "data_loss",
      ]
    : ["reproduction_steps", "logs", "stack_trace", "data_loss"];
}

/**
 * 只从降级事实中推导补证点。若模型原判本来就不是高等级，或者证据已经
 * 足够支撑当前等级，不应凭空向报告者索要日志。
 */
export function buildEvidenceGaps(input: GapInput): EvidenceGap[] {
  const { result, assessment } = input;
  if (!assessment || !isDefectCategory(result.category)) return [];

  const gaps: EvidenceGap[] = [];
  if (
    highSeverityLevels.includes(assessment.claimedSeverity) &&
    result.severity === "unknown"
  ) {
    gaps.push({
      field: "severity",
      claimed: assessment.claimedSeverity,
      supported: result.severity,
      needs: needsFor(result.category),
      question:
        "如果报告属实，请补充能体现实际影响的证据：可重复的操作步骤、完整报错原文/堆栈，或明确的安全路径、数据损坏情况。",
    });
  }

  if (
    highPriorityLevels.includes(assessment.claimedPriority) &&
    result.priority === "needs_triage"
  ) {
    gaps.push({
      field: "priority",
      claimed: assessment.claimedPriority,
      supported: result.priority,
      needs: needsFor(result.category),
      question:
        "请补充能证明影响范围和发生条件的证据：稳定复现步骤、完整日志/堆栈，或受影响的功能与用户范围。",
    });
  }

  return gaps;
}

/** 从持久化的 issue-analysis 结果判断是否仍在等待补证。 */
export function hasOpenEvidenceGaps(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  const gaps = (result as { evidenceGaps?: unknown }).evidenceGaps;
  return Array.isArray(gaps) && gaps.length > 0;
}

/**
 * 只有看起来带来了新证据的评论才自动重跑。普通的“谢谢/已看到”不触发，
 * 避免把补证跟进变成每条评论都烧一次模型的循环。
 */
export function looksLikeEvidenceComment(body: string): boolean {
  const text = body.trim();
  if (text.length < 12) return false;
  if (/```|(?:^|\n)\s*(?:\d+[.)、]|[-*])\s+\S|^\s{0,3}#{1,6}\s+\S/mu.test(text))
    return true;
  return /(?:\berror\b|\bexception\b|\btraceback\b|\bstack\b|\brepro(?:duced|duction)?\b|\bconfirm(?:ed)?\b|\bfixed\b|\bversion\b|\bcommit\b|\bworked\b|\bstill\b|报错|错误|异常|日志|堆栈|复现|确认|已修复|版本|仍然|还是|结果)/iu.test(
    text,
  );
}

/** 是否应在收到某条评论后，自动创建一个补证重分析任务。 */
export function shouldFollowUpEvidenceGaps(
  previousResult: unknown,
  commentBody: string,
): boolean {
  return (
    hasOpenEvidenceGaps(previousResult) && looksLikeEvidenceComment(commentBody)
  );
}
