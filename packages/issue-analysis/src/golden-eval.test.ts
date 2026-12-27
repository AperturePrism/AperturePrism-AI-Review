import { describe, expect, it } from "vitest";
import {
  evaluateIssueGoldenSet,
  type GoldenIssueCase,
  type IssueAnalysisPrediction,
} from "./golden-eval.js";

type PredResult = NonNullable<IssueAnalysisPrediction["result"]>;

const cases: GoldenIssueCase[] = [
  {
    id: "startup-crash",
    split: "test",
    expected: {
      category: "bug",
      severity: "S1",
      priority: "P1",
      rootCauseFiles: ["src/app.ts"],
    },
  },
  {
    id: "feature-dark-mode",
    expected: {
      category: "feature",
      severity: "unknown",
      priority: "P2",
    },
  },
];

const goodResult: PredResult = {
  category: "bug",
  severity: "S1",
  priority: "P1",
  proposedChanges: [
    { path: "src/app.ts", change: "Handle the missing config." },
  ],
  rootCauseHypotheses: [
    {
      mechanism: "The missing config makes startup read an undefined value.",
      supportingEvidence: ["crash on boot"],
      codeLocations: [{ path: "src/app.ts" }],
      discriminatingCheck: "Restore the config; the crash disappears.",
      confidence: 0.8,
    },
  ],
};

const good: IssueAnalysisPrediction[] = [
  {
    caseId: "startup-crash",
    outcome: "valid",
    result: goodResult,
    assessment: { evidenceLevel: "code_corroborated" },
  },
  {
    caseId: "feature-dark-mode",
    outcome: "valid",
    result: { category: "feature", severity: "unknown", priority: "P2" },
    assessment: { evidenceLevel: "none" },
  },
];

describe("issue golden-set evaluation gate", () => {
  it("passes a good run against category, grade, root-cause and evidence gates", () => {
    const report = evaluateIssueGoldenSet(cases, good, {
      minCases: 2,
      minCategoryAccuracy: 1,
      minSeverityAdjacentAccuracy: 1,
      minPriorityAdjacentAccuracy: 1,
      minRootCauseTop3: 1,
      maxUnsupportedHighGradeRate: 0,
      maxInvalidRate: 0,
    });
    expect(report.passed).toBe(true);
    expect(report.metrics.rootCauseTop1).toBe(1);
    expect(report.metrics.unsupportedHighGradeRate).toBe(0);
  });

  it("fails missing/invalid predictions and unsupported high grades", () => {
    const bad: IssueAnalysisPrediction[] = [
      {
        caseId: "startup-crash",
        outcome: "valid",
        result: {
          category: "feature",
          severity: "S0",
          priority: "P0",
          proposedChanges: [
            { path: "src/not-the-cause.ts", change: "Not the actual cause." },
          ],
        },
        assessment: { evidenceLevel: "none" },
      },
    ];
    const report = evaluateIssueGoldenSet(cases, bad, {
      minCases: 2,
      minCategoryAccuracy: 0.9,
      minRootCauseTop3: 0.5,
      maxUnsupportedHighGradeRate: 0.1,
      maxInvalidRate: 0,
    });
    expect(report.passed).toBe(false);
    expect(report.metrics.missingPredictions).toBe(1);
    expect(report.metrics.unsupportedHighGradeRate).toBe(1);
    expect(report.failures.join("\n")).toContain("rootCauseTop3");
    expect(report.failures.join("\n")).toContain("unsupportedHighGradeRate");
    expect(report.failures.join("\n")).toContain("missingPredictions");
  });

  it("treats adjacent grades as a soft match and unknown as abstention", () => {
    const adjacent: IssueAnalysisPrediction[] = [
      {
        ...good[0]!,
        result: { ...goodResult, severity: "S2", priority: "P2" },
      },
      good[1]!,
    ];
    const report = evaluateIssueGoldenSet(cases, adjacent);
    expect(report.metrics.severityAdjacentAccuracy).toBe(1);
    expect(report.metrics.priorityAdjacentAccuracy).toBe(1);
  });
});
