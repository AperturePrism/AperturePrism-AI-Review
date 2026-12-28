import type { IssueAnalysisResult } from "../../../packages/contracts/src/index.js";

/**
 * Issue 分析的离线黄金集门禁。和 review-evaluation 的 finding F1 不同，这里
 * 比较的是整份 issue 分析：分类、严重度/优先级、根因定位与高等级证据是否
 * 被服务端确认。模型调用由调用方完成，本模块只做确定性的评分与门禁判断。
 */
export type GoldenIssueCase = {
  id: string;
  split?: "train" | "validation" | "test";
  expected: {
    category?: IssueAnalysisResult["category"];
    severity?: IssueAnalysisResult["severity"];
    priority?: IssueAnalysisResult["priority"];
    /** 已修复 Issue 的 fix commit / 修复 PR 触碰的路径（相对仓库根）。 */
    rootCauseFiles?: readonly string[];
  };
};

export type IssueAnalysisPrediction = {
  caseId: string;
  outcome: "valid" | "invalid";
  result?: Partial<
    Pick<
      IssueAnalysisResult,
      | "category"
      | "severity"
      | "priority"
      | "proposedChanges"
      | "rootCauseHypotheses"
    >
  >;
  assessment?: { evidenceLevel?: "none" | "reported" | "code_corroborated" };
};

export type IssueEvalGate = {
  minCases?: number;
  maxMissingPredictions?: number;
  maxInvalidRate?: number;
  minCategoryAccuracy?: number;
  minSeverityAdjacentAccuracy?: number;
  minPriorityAdjacentAccuracy?: number;
  /** 有 expected.rootCauseFiles 的案例里，前三个预测位置命中任一 gold 文件的比例。 */
  minRootCauseTop3?: number;
  /** valid 且仍为高等级的结果中，没有可核实证据的比例。 */
  maxUnsupportedHighGradeRate?: number;
};

export type IssueEvalMetrics = {
  total: number;
  evaluated: number;
  missingPredictions: number;
  invalidRate: number;
  categoryAccuracy: number | null;
  severityAdjacentAccuracy: number | null;
  priorityAdjacentAccuracy: number | null;
  rootCauseTop1: number | null;
  rootCauseTop3: number | null;
  unsupportedHighGradeRate: number | null;
};

export type IssueEvalReport = {
  passed: boolean;
  failures: string[];
  metrics: IssueEvalMetrics;
};

const ordinal: Readonly<Record<string, number>> = {
  S0: 0,
  S1: 1,
  S2: 2,
  S3: 3,
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

/** unknown / needs_triage 是显式弃权；只有同为弃权才算相邻命中。 */
function adjacent(
  left: string | undefined,
  right: string | undefined,
): boolean {
  if (left === undefined || right === undefined) return false;
  if (left === right) return true;
  if (ordinal[left] === undefined || ordinal[right] === undefined) return false;
  return Math.abs(ordinal[left]! - ordinal[right]!) <= 1;
}

function normalizePath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.?\//u, "");
}

function pathMatches(predicted: string, expected: string): boolean {
  const p = normalizePath(predicted);
  const e = normalizePath(expected);
  return p === e || p.endsWith(`/${e}`) || e.endsWith(`/${p}`);
}

function predictedRootCauseFiles(
  result: IssueAnalysisPrediction["result"],
): string[] {
  if (!result) return [];
  const paths = [
    ...(result.proposedChanges ?? []).map((change) => change.path),
    ...(result.rootCauseHypotheses ?? []).flatMap((hypothesis) =>
      (hypothesis.codeLocations ?? []).map((location) => location.path),
    ),
  ];
  return [
    ...new Set(paths.map(normalizePath).filter((path) => path.length > 0)),
  ];
}

function rate(hits: number, total: number): number | null {
  return total === 0 ? null : hits / total;
}

function accuracy(
  pairs: readonly (readonly [string | undefined, string | undefined])[],
  comparator: (
    expected: string | undefined,
    predicted: string | undefined,
  ) => boolean,
): number | null {
  // 有 gold 但预测缺失（例如 invalid / 没有结果）必须算错，而不是从分母消失。
  const usable = pairs.filter(([expected]) => expected !== undefined);
  if (usable.length === 0) return null;
  return (
    usable.filter(([expected, predicted]) => comparator(expected, predicted))
      .length / usable.length
  );
}

export function evaluateIssueGoldenSet(
  cases: readonly GoldenIssueCase[],
  predictions: readonly IssueAnalysisPrediction[],
  gate: IssueEvalGate = {},
): IssueEvalReport {
  const predictionByCase = new Map(
    predictions.map((prediction) => [prediction.caseId, prediction]),
  );
  const evaluated = cases
    .map((golden) => ({
      golden,
      prediction: predictionByCase.get(golden.id),
    }))
    .filter(
      (
        entry,
      ): entry is {
        golden: GoldenIssueCase;
        prediction: IssueAnalysisPrediction;
      } => entry.prediction !== undefined,
    );
  const missingPredictions = cases.length - evaluated.length;
  const invalid = evaluated.filter(
    (entry) => entry.prediction.outcome === "invalid",
  ).length;

  const categoryPairs = evaluated.map(
    ({ golden, prediction }) =>
      [golden.expected.category, prediction.result?.category] as const,
  );
  const severityPairs = evaluated.map(
    ({ golden, prediction }) =>
      [golden.expected.severity, prediction.result?.severity] as const,
  );
  const priorityPairs = evaluated.map(
    ({ golden, prediction }) =>
      [golden.expected.priority, prediction.result?.priority] as const,
  );

  const rootCauseCases = evaluated.filter(
    ({ golden, prediction }) =>
      prediction.outcome === "valid" &&
      (golden.expected.rootCauseFiles?.length ?? 0) > 0,
  );
  let top1 = 0;
  let top3 = 0;
  for (const { golden, prediction } of rootCauseCases) {
    const expected = golden.expected.rootCauseFiles ?? [];
    const predicted = predictedRootCauseFiles(prediction.result);
    if (
      expected.some((file) =>
        predicted.slice(0, 1).some((p) => pathMatches(p, file)),
      )
    )
      top1 += 1;
    if (
      expected.some((file) =>
        predicted.slice(0, 3).some((p) => pathMatches(p, file)),
      )
    )
      top3 += 1;
  }

  const valid = evaluated.filter(
    (entry) => entry.prediction.outcome === "valid",
  );
  const highGrade = valid.filter(({ prediction }) => {
    const severity = prediction.result?.severity;
    const priority = prediction.result?.priority;
    return (
      severity === "S0" ||
      severity === "S1" ||
      priority === "P0" ||
      priority === "P1"
    );
  });
  const unsupportedHigh = highGrade.filter(
    ({ prediction }) => prediction.assessment?.evidenceLevel === "none",
  ).length;

  const metrics: IssueEvalMetrics = {
    total: cases.length,
    evaluated: evaluated.length,
    missingPredictions,
    invalidRate: rate(invalid, evaluated.length) ?? 1,
    categoryAccuracy: accuracy(
      categoryPairs,
      (expected, predicted) => expected === predicted,
    ),
    severityAdjacentAccuracy: accuracy(severityPairs, adjacent),
    priorityAdjacentAccuracy: accuracy(priorityPairs, adjacent),
    rootCauseTop1: rate(top1, rootCauseCases.length),
    rootCauseTop3: rate(top3, rootCauseCases.length),
    unsupportedHighGradeRate: rate(unsupportedHigh, highGrade.length),
  };

  const failures: string[] = [];
  const failIf = (condition: boolean, message: string): void => {
    if (condition) failures.push(message);
  };
  failIf(
    cases.length < (gate.minCases ?? 1),
    `cases ${cases.length} < ${gate.minCases ?? 1}`,
  );
  failIf(
    missingPredictions > (gate.maxMissingPredictions ?? 0),
    `missingPredictions ${missingPredictions} > ${gate.maxMissingPredictions ?? 0}`,
  );
  const maxInvalid = gate.maxInvalidRate ?? 0.05;
  failIf(
    metrics.invalidRate > maxInvalid,
    `invalidRate ${metrics.invalidRate} > ${maxInvalid}`,
  );
  const checkMinimum = (
    value: number | null,
    threshold: number | undefined,
    name: string,
  ): void => {
    if (threshold === undefined) return;
    failIf(
      value === null || value < threshold,
      `${name} ${value ?? "n/a"} < ${threshold}`,
    );
  };
  checkMinimum(
    metrics.categoryAccuracy,
    gate.minCategoryAccuracy,
    "categoryAccuracy",
  );
  checkMinimum(
    metrics.severityAdjacentAccuracy,
    gate.minSeverityAdjacentAccuracy,
    "severityAdjacentAccuracy",
  );
  checkMinimum(
    metrics.priorityAdjacentAccuracy,
    gate.minPriorityAdjacentAccuracy,
    "priorityAdjacentAccuracy",
  );
  checkMinimum(metrics.rootCauseTop3, gate.minRootCauseTop3, "rootCauseTop3");
  if (
    gate.maxUnsupportedHighGradeRate !== undefined &&
    metrics.unsupportedHighGradeRate !== null &&
    metrics.unsupportedHighGradeRate > gate.maxUnsupportedHighGradeRate
  ) {
    failures.push(
      `unsupportedHighGradeRate ${metrics.unsupportedHighGradeRate} > ${gate.maxUnsupportedHighGradeRate}`,
    );
  }

  return { passed: failures.length === 0, failures, metrics };
}
