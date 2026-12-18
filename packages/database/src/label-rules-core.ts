/** 标签规则里与数据库无关的部分：服务器模式与本地模式共用。 */

export type LabelRule = {
  key: string;
  label: string;
  enabled: boolean;
};

/** The analysis fields a rule key can address, e.g. `severity:S1`. */
export const LABEL_RULE_PREFIXES = [
  "category",
  "severity",
  "priority",
  "quality",
] as const;

/** 默认常用标签规则（首次进入标签配置为空时自动填充，用户可改可删）。 */
export const DEFAULT_LABEL_RULES = [
  { key: "category:bug", label: "bug" },
  { key: "category:security", label: "security" },
  { key: "category:performance", label: "performance" },
  { key: "category:dependency", label: "dependency" },
  { key: "category:documentation", label: "documentation" },
  { key: "category:testing", label: "testing" },
  { key: "category:refactor", label: "refactor" },
  { key: "category:enhancement", label: "enhancement" },
  { key: "severity:S1", label: "critical" },
  { key: "severity:S2", label: "major" },
  { key: "severity:S3", label: "minor" },
] as const;

export type AnalysisFields = {
  category: string;
  severity: string;
  priority: string;
  quality: string;
};

/**
 * Returns the enabled rule labels whose key matches an analysis field value,
 * e.g. an analysis with severity `S1` and a rule `severity:S1` → its label.
 * Deduplicated, order follows the rule listing order.
 */
export function labelsForAnalysis(
  analysis: AnalysisFields,
  rules: readonly LabelRule[],
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const candidates = [
    `category:${analysis.category}`,
    `severity:${analysis.severity}`,
    `priority:${analysis.priority}`,
    `quality:${analysis.quality}`,
  ];
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (!candidates.includes(rule.key)) continue;
    const label = rule.label.trim();
    if (label.length === 0 || seen.has(label)) continue;
    seen.add(label);
    result.push(label);
  }
  return result;
}
