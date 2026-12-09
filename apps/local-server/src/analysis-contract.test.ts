import { describe, expect, it } from "vitest";
import {
  ISSUE_HIDDEN_MARKER,
  parseIssueAnalysis,
  parsePrReview,
  renderIssueAnalysisComment,
} from "./analysis-contract.js";

function issueJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    contractVersion: "issue-analysis/v1",
    category: "bug",
    summary: "应用启动后立即崩溃",
    severity: "S1",
    priority: "P1",
    quality: "complete",
    troubleshooting: ["删除缓存后重试"],
    proposedChanges: [
      { path: "src/main.ts", locator: "L42", change: "补充空值检查" },
    ],
    evidence: [
      { kind: "logs", excerpt: "TypeError: Cannot read properties of null" },
    ],
    missingInformation: [],
    suggestedLabels: ["bug"],
    suggestedActions: ["补充回归测试"],
    confidence: { severity: 0.9, rootCause: 0.8, suggestion: 0.7 },
    ...overrides,
  });
}

describe("parseIssueAnalysis", () => {
  it("accepts the aligned contract and keeps evidence-backed severity", () => {
    const parsed = parseIssueAnalysis(issueJson());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.result.severity).toBe("S1");
    expect(parsed.value.result.priority).toBe("P1");
    expect(parsed.value.adjustments).toHaveLength(0);
    expect(parsed.value.result.proposedChanges[0]?.path).toBe("src/main.ts");
  });

  it("extracts JSON wrapped in a markdown fence", () => {
    const parsed = parseIssueAnalysis("```json\n" + issueJson() + "\n```");
    expect(parsed.ok).toBe(true);
  });

  it("downgrades high severity/priority when there is no substantive evidence", () => {
    const parsed = parseIssueAnalysis(
      issueJson({ evidence: [], severity: "S0", priority: "P0" }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.result.severity).toBe("unknown");
    expect(parsed.value.result.priority).toBe("needs_triage");
    expect(parsed.value.adjustments.map((item) => item.field)).toEqual([
      "severity",
      "priority",
    ]);
  });

  it("rejects non-JSON and missing required fields", () => {
    expect(parseIssueAnalysis("not json")).toEqual({
      ok: false,
      issues: ["root: response was not valid JSON"],
    });
    const missing = parseIssueAnalysis(JSON.stringify({ malformed: true }));
    expect(missing.ok).toBe(false);
  });
});

function prJson(findings: unknown[]): string {
  return JSON.stringify({
    contractVersion: "pr-review/v1",
    summary: "整体实现合理，但存在空值风险。",
    changedFileCount: 1,
    additions: 10,
    deletions: 2,
    overallTone: "changes_requested",
    findings,
  });
}

describe("parsePrReview", () => {
  it("accepts repository-relative findings", () => {
    const parsed = parsePrReview(
      prJson([
        {
          rule: "missing-null-check",
          severity: "high",
          file: "src/server.ts",
          message: "response 可能为 null",
          evidence: "return response.body",
          impact: "运行时空指针崩溃",
          confidence: 0.8,
          suggestion: "先判空",
          afterLine: 12,
        },
      ]),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.findings[0]?.file).toBe("src/server.ts");
    expect(parsed.value.overallTone).toBe("changes_requested");
  });

  it("rejects absolute or escaping file paths", () => {
    const base = {
      rule: "r",
      severity: "low",
      message: "m",
      evidence: "e",
      impact: "i",
      confidence: 0.5,
      suggestion: "s",
      afterLine: 1,
    };
    for (const file of ["/etc/passwd", "C:\\secret.txt", "../outside.ts"]) {
      const parsed = parsePrReview(prJson([{ ...base, file }]));
      expect(parsed.ok).toBe(false);
    }
  });
});

describe("renderIssueAnalysisComment", () => {
  it("includes the hidden idempotency marker", () => {
    const parsed = parseIssueAnalysis(issueJson());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const body = renderIssueAnalysisComment(parsed.value);
    expect(body).toContain("## 🤖 AperturePrism 分析");
    expect(body).toContain(ISSUE_HIDDEN_MARKER);
  });
});
