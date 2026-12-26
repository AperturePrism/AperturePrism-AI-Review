/**
 * 审查结论：把问题分为「必须修」「建议修（可以不修）」，没有问题则为「可以合并」。
 * 只有建议修或可以合并时视为检查通过；出现必须修或质量门禁失败则不通过。
 * 调用：const verdict = reviewVerdict(review.findings, assessment?.gate);
 */
import type { ReviewGate } from "./gate.js";
import type { Finding, FindingSeverity } from "./types.js";

export type ReviewVerdictKind = "must_fix" | "suggested" | "mergeable";
export type ReviewVerdict = {
  kind: ReviewVerdictKind;
  /** 通过即可以合并；建议修的问题可以不处理。 */
  passed: boolean;
  mustFix: readonly Finding[];
  suggested: readonly Finding[];
};

export const reviewVerdictLabels: Readonly<Record<ReviewVerdictKind, string>> =
  {
    must_fix: "必须修",
    suggested: "建议修（可以不修）",
    mergeable: "可以合并",
  };

const mustFixSeverities: ReadonlySet<FindingSeverity> = new Set([
  "critical",
  "high",
]);

export function isMustFix(finding: Pick<Finding, "severity">): boolean {
  return mustFixSeverities.has(finding.severity);
}

export function reviewVerdict(
  findings: readonly Finding[],
  gate?: Pick<ReviewGate, "status">,
): ReviewVerdict {
  const mustFix = findings.filter(isMustFix);
  const suggested = findings.filter((finding) => !isMustFix(finding));
  const kind: ReviewVerdictKind =
    mustFix.length > 0 || gate?.status === "failed"
      ? "must_fix"
      : suggested.length > 0
        ? "suggested"
        : "mergeable";
  return { kind, passed: kind !== "must_fix", mustFix, suggested };
}
