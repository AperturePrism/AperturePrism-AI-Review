import { describe, expect, it } from "vitest";
import type { IssueAnalysisResult } from "../../../packages/contracts/src/index.js";
import type { IssueContext } from "./context.js";
import {
  applyHighGradeCritique,
  buildHighGradeCritiqueRequest,
  parseHighGradeCritique,
  shouldRequestHighGradeCritique,
} from "./critic.js";

const result: IssueAnalysisResult = {
  contractVersion: "issue-analysis/v1",
  category: "bug",
  summary: "The service crashes on startup.",
  severity: "S1",
  priority: "P1",
  quality: "actionable",
  evidence: [{ kind: "logs", excerpt: "ERROR failed to bind :8080" }],
  missingInformation: [],
  suggestedLabels: [],
  suggestedActions: [],
  troubleshooting: [],
  proposedChanges: [],
  confidence: { severity: 0.8, rootCause: 0.6, suggestion: 0.6 },
};

const context: IssueContext = {
  repository: { owner: "o", name: "r" },
  installationId: "42",
  issue: {
    number: 7,
    title: "Crash on startup",
    body: "ERROR failed to bind :8080",
    state: "open",
    htmlUrl: "https://github.test/o/r/issues/7",
    author: "octocat",
    createdAt: "2026-08-24T00:00:00Z",
    updatedAt: "2026-08-24T00:00:00Z",
    labels: [],
  },
  comments: [],
  degraded: [],
  estimatedTokens: 10,
  images: [],
};

describe("high-grade critic", () => {
  it("only triggers for grades that remain high after server grading", () => {
    expect(shouldRequestHighGradeCritique({ result })).toBe(true);
    expect(
      shouldRequestHighGradeCritique({
        result: { ...result, severity: "unknown", priority: "needs_triage" },
      }),
    ).toBe(false);
  });

  it("builds a request that treats the analysis as untrusted data", () => {
    const request = buildHighGradeCritiqueRequest(context, {
      result,
      adjustments: [],
      evidenceAudit: { verifiedCount: 1, unverifiedCount: 0, matches: [] },
    });
    expect(request.responseFormat).toBe("json");
    const system = request.messages[0]?.content ?? "";
    const user = request.messages[1]?.content ?? "";
    expect(system).toContain("反方");
    expect(system).toContain("不得");
    expect(user).toContain("ERROR failed to bind :8080");
    expect(user).toContain("不可信数据");
  });

  it("parses keep/downgrade and rejects malformed verdicts", () => {
    expect(
      parseHighGradeCritique(
        '{"verdict":"downgrade","downgradeSeverity":true,"downgradePriority":false,"reason":"只有引用，没有影响证据","missingChecks":["请提供崩溃栈"]}',
      ),
    ).toEqual({
      verdict: "downgrade",
      downgradeSeverity: true,
      downgradePriority: false,
      reason: "只有引用，没有影响证据",
      missingChecks: ["请提供崩溃栈"],
    });
    expect(
      parseHighGradeCritique('{"verdict":"downgrade","reason":"x"}'),
    ).toBeNull();
    expect(
      parseHighGradeCritique('{"verdict":"upgrade","reason":"x"}'),
    ).toBeNull();
    expect(parseHighGradeCritique("not json")).toBeNull();
  });

  it("can only lower grades and recomputes the evidence gaps", () => {
    const critique = parseHighGradeCritique(
      '{"verdict":"downgrade","downgradeSeverity":true,"downgradePriority":true,"reason":"缺少影响证据","missingChecks":[]}',
    )!;
    const report = {
      result,
      adjustments: [],
      assessment: {
        claimedSeverity: "S1" as const,
        claimedPriority: "P1" as const,
        evidenceLevel: "reported" as const,
      },
    };
    const next = applyHighGradeCritique(report, critique);
    expect(next.result.severity).toBe("unknown");
    expect(next.result.priority).toBe("needs_triage");
    expect(next.adjustments).toHaveLength(2);
    expect(next.adjustments).toEqual([
      expect.objectContaining({
        field: "severity",
        reason: expect.stringContaining("高等级复核"),
      }),
      expect.objectContaining({
        field: "priority",
        reason: expect.stringContaining("高等级复核"),
      }),
    ]);
    expect(next.evidenceGaps).toHaveLength(2);
    expect(next.critique).toEqual(critique);
  });
});
