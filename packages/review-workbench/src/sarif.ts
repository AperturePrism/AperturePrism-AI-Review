/** SARIF 2.1.0 的共享类型与本地导出映射工具。 */

/** SARIF 只接受 error / warning / note 三个级别。 */
export type SarifLevel = "error" | "warning" | "note";

/** 审查严重度 → SARIF level。未知值一律降级为 note。 */
export function sarifLevel(severity?: string): SarifLevel {
  return severity === "critical" || severity === "high"
    ? "error"
    : severity === "medium"
      ? "warning"
      : "note";
}

/** 统一 Windows 分隔符并逐段编码，避免空 URI；SARIF 的 artifactLocation 使用 URI 片段。 */
export function encodeSarifUri(path: string): string {
  return path
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export interface SarifRule {
  id: string;
  name?: string;
  shortDescription?: { text: string };
  defaultConfiguration: { level: SarifLevel };
}

export interface SarifLocation {
  physicalLocation: {
    artifactLocation: {
      uri: string;
      uriBaseId?: string;
    };
    region?: {
      startLine: number;
      startColumn?: number;
      endLine?: number;
      endColumn?: number;
    };
  };
}

export interface SarifResult {
  ruleId: string;
  ruleIndex?: number;
  level: SarifLevel;
  message: { text: string };
  locations?: SarifLocation[];
  partialFingerprints?: Record<string, string>;
  properties?: Record<string, unknown>;
}

export interface SarifRun {
  tool: {
    driver: {
      name: string;
      version?: string;
      informationUri?: string;
      rules: SarifRule[];
    };
  };
  automationDetails?: { id: string };
  results: SarifResult[];
  properties?: Record<string, unknown>;
}

export interface SarifLog {
  $schema: string;
  version: string;
  runs: SarifRun[];
}
