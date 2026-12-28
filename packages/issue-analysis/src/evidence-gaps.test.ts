import { describe, expect, it } from "vitest";
import type {
  IssueAnalysisResult,
  IssueAssessment,
} from "../../../packages/contracts/src/index.js";
import {
  buildEvidenceGaps,
  hasOpenEvidenceGaps,
  looksLikeEvidenceComment,
  shouldFollowUpEvidenceGaps,
} from "./evidence-gaps.js";

const result: Pick<IssueAnalysisResult, "category" | "severity" | "priority"> =
  {
    category: "bug",
    severity: "unknown",
    priority: "needs_triage",
  };

const assessment: IssueAssessment = {
  claimedSeverity: "S1",
  claimedPriority: "P1",
  evidenceLevel: "none",
};

describe("evidence gaps", () => {
  it("explains both downgraded fields with concrete evidence kinds", () => {
    expect(buildEvidenceGaps({ result, assessment })).toEqual([
      expect.objectContaining({
        field: "severity",
        claimed: "S1",
        supported: "unknown",
        needs: expect.arrayContaining(["reproduction_steps", "logs"]),
      }),
      expect.objectContaining({
        field: "priority",
        claimed: "P1",
        supported: "needs_triage",
      }),
    ]);
  });

  it("does not ask a feature request for defect logs", () => {
    expect(
      buildEvidenceGaps({
        result: {
          category: "feature",
          severity: "unknown",
          priority: "needs_triage",
        },
        assessment,
      }),
    ).toEqual([]);
  });

  it("does not invent a gap when no grade was downgraded", () => {
    expect(
      buildEvidenceGaps({
        result: { category: "bug", severity: "S1", priority: "P1" },
        assessment,
      }),
    ).toEqual([]);
  });

  it("treats only evidence-like human comments as a reason to reopen analysis", () => {
    const previous = { evidenceGaps: [{ field: "priority" }] };
    expect(hasOpenEvidenceGaps(previous)).toBe(true);
    expect(
      shouldFollowUpEvidenceGaps(previous, "试了一下还是报错，版本 1.2.3"),
    ).toBe(true);
    expect(
      shouldFollowUpEvidenceGaps(
        previous,
        "```\nERROR failed to bind :8080\n```",
      ),
    ).toBe(true);
    expect(shouldFollowUpEvidenceGaps(previous, "谢谢，辛苦了")).toBe(false);
    expect(looksLikeEvidenceComment("让我再想想")).toBe(false);
    expect(
      shouldFollowUpEvidenceGaps({ evidenceGaps: [] }, "复现结果见上"),
    ).toBe(false);
  });
});
