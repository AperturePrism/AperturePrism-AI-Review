import { describe, expect, it } from "vitest";
import { reviewVerdict } from "./verdict.js";
import type { Finding, FindingSeverity } from "./types.js";

const finding = (severity: FindingSeverity): Finding => ({
  rule: "r",
  severity,
  file: "a.ts",
  message: "m",
  evidence: "e",
  impact: "i",
  confidence: 0.9,
  suggestion: "s",
  afterLine: 1,
});

describe("reviewVerdict", () => {
  it("没有问题时可以合并", () => {
    expect(reviewVerdict([])).toMatchObject({ kind: "mergeable", passed: true });
  });
  it("只有建议修时视为通过", () => {
    const verdict = reviewVerdict([finding("medium"), finding("low")]);
    expect(verdict).toMatchObject({ kind: "suggested", passed: true });
    expect(verdict.mustFix).toHaveLength(0);
  });
  it("critical 或 high 必须修，检查不通过", () => {
    const verdict = reviewVerdict([finding("high"), finding("low")]);
    expect(verdict).toMatchObject({ kind: "must_fix", passed: false });
    expect(verdict.mustFix).toHaveLength(1);
    expect(verdict.suggested).toHaveLength(1);
  });
  it("质量门禁失败也不通过", () => {
    expect(reviewVerdict([finding("medium")], { status: "failed" }).passed).toBe(
      false,
    );
  });
});
