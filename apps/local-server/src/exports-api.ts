/**
 * 本地模式的 PR 审查结果导出为 SARIF 2.1.0。
 *
 * 两个入口共用同一套映射：
 * - `GET /exports/results?type=pr&format=sarif`（与服务器端路径一致），
 *   额外支持 `limit`、`repository`（owner/name）与 `since`（ISO 时间）；
 * - `GET /results/:type/:number/sarif`（结果详情页按主体导出），
 *   文件名 `owner-repo-pr-<number>.sarif.json`，并带 invocations。
 *
 * 映射规则：
 * - ruleId 取 finding.rule，缺失时用 `ai-review`；
 * - level：critical/high → error，medium → warning，其余 → note；
 * - message 统一过一遍令牌脱敏，PAT/密钥不会进入 SARIF；
 * - locations 只在有文件路径时输出（SARIF 不允许空 URI），行号 <=0 时省略 region；
 * - partialFingerprints 由仓库、编号、规则、文件、行号与消息共同推导，便于跨次去重。
 */
import { createHash } from "node:crypto";
import { and, desc, eq, gte } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { subjectResults } from "@apertureprism/database/sqlite/schema";
import {
  encodeSarifUri,
  sarifLevel,
  type SarifLevel,
  type SarifLog,
  type SarifResult,
  type SarifRule,
} from "../../../packages/review-workbench/src/sarif.js";
import { redactDiagnosticText } from "../../../packages/observability/src/redaction.js";
import { LocalApiError } from "./api-error.js";
import { LOCAL_SERVER_VERSION } from "./version.js";

const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
const TOOL_NAME = "AperturePrism AI Review";
const TOOL_INFO_URI = "https://github.com/AperturePrism/AperturePrism-AI-Review";
const DEFAULT_RULE_ID = "ai-review";
const SARIF_DEFAULT_LIMIT = 1000;
const SARIF_MAX_LIMIT = 5000;
const MESSAGE_MAX_LENGTH = 1000;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type SarifQuery = {
  type: "pr" | "issue";
  repository: string | null;
  limit: number;
  since: Date | null;
};

/** 解析并校验导出参数；任何不支持的组合都在读取数据前拒绝。 */
export function parseSarifQuery(searchParams: URLSearchParams): SarifQuery {
  const format = (searchParams.get("format") ?? "sarif").trim().toLowerCase();
  if (format !== "sarif") {
    throw new LocalApiError(400, "unsupported_format");
  }
  const rawType = (searchParams.get("type") ?? "pr").trim().toLowerCase();
  if (rawType !== "pr" && rawType !== "issue") {
    throw new LocalApiError(400, "type must be pr or issue");
  }
  const rawLimit = searchParams.get("limit");
  let limit = SARIF_DEFAULT_LIMIT;
  if (rawLimit !== null && rawLimit.trim() !== "") {
    const value = Number(rawLimit.trim());
    if (!Number.isInteger(value) || value < 1 || value > SARIF_MAX_LIMIT) {
      throw new LocalApiError(400, "invalid_limit");
    }
    limit = value;
  }
  const rawRepository = (searchParams.get("repository") ?? "").trim();
  if (rawRepository.length > 0 && !REPOSITORY_PATTERN.test(rawRepository)) {
    throw new LocalApiError(400, "repository must be owner/name");
  }
  const rawSince = (searchParams.get("since") ?? "").trim();
  let since: Date | null = null;
  if (rawSince.length > 0) {
    const parsed = new Date(rawSince);
    if (!Number.isFinite(parsed.getTime())) {
      throw new LocalApiError(400, "invalid_since");
    }
    since = parsed;
  }
  return {
    type: rawType === "issue" ? "issue" : "pr",
    repository: rawRepository.length > 0 ? rawRepository : null,
    limit,
    since,
  };
}

/** 结果里可能再包一层 `{result}`（旧 job 输出）；两种形态都要能取出契约。 */
function reviewRoot(result: unknown): Record<string, unknown> {
  if (typeof result !== "object" || result === null) return {};
  const root = result as Record<string, unknown>;
  const nested = root.result;
  return typeof nested === "object" && nested !== null
    ? (nested as Record<string, unknown>)
    : root;
}

type ExportRow = {
  subjectNumber: unknown;
  repositoryFullName: unknown;
  result: unknown;
};

function fingerprintOf(input: {
  repository: string;
  subjectNumber: number;
  ruleId: string;
  uri: string;
  line: number;
  message: string;
}): string {
  return createHash("sha256")
    .update(
      [
        input.repository,
        input.subjectNumber,
        input.ruleId,
        input.uri,
        input.line,
        input.message,
      ].join("\u0000"),
    )
    .digest("hex")
    .slice(0, 32);
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** 已持久化的结果 → SARIF results（含规则表）。 */
export function buildSarifResults(rows: readonly ExportRow[]): {
  rules: SarifRule[];
  results: SarifResult[];
} {
  const rules = new Map<string, SarifRule>();
  const levels = new Map<string, SarifLevel[]>();
  const results: SarifResult[] = [];

  for (const row of rows) {
    const root = reviewRoot(row.result);
    if (!Array.isArray(root.findings)) continue;
    const repository = text(row.repositoryFullName).trim();
    const subjectNumber =
      typeof row.subjectNumber === "number" ? row.subjectNumber : 0;
    for (const entry of root.findings) {
      if (typeof entry !== "object" || entry === null) continue;
      const finding = entry as Record<string, unknown>;
      const ruleId = text(finding.rule).trim() || DEFAULT_RULE_ID;
      const level = sarifLevel(text(finding.severity) || undefined);
      const existing = rules.get(ruleId);
      if (existing) {
        existing.defaultConfiguration.level = strongest([
          existing.defaultConfiguration.level,
          level,
        ]);
      } else {
        rules.set(ruleId, {
          id: ruleId,
          name: ruleId,
          shortDescription: {
            text: redactDiagnosticText(text(finding.rule, ruleId), 120),
          },
          defaultConfiguration: { level },
        });
        levels.set(ruleId, []);
      }
      levels.get(ruleId)?.push(level);

      const uri = text(finding.file).trim();
      const line =
        typeof finding.afterLine === "number" && finding.afterLine > 0
          ? Math.trunc(finding.afterLine)
          : 0;
      // 单行发现（只有 afterLine）用同一行号作 endLine，SARIF 允许起止相同。
      const endLine =
        typeof finding.endLine === "number" && finding.endLine >= line
          ? Math.trunc(finding.endLine)
          : line;
      const message = redactDiagnosticText(
        text(finding.message, "审查发现").trim() || "审查发现",
        MESSAGE_MAX_LENGTH,
      );
      results.push({
        ruleId,
        ruleIndex: [...rules.keys()].indexOf(ruleId),
        level,
        message: { text: message },
        // 没有文件路径的发现不输出 location：空 URI 不是合法 SARIF。
        locations:
          uri.length === 0
            ? []
            : [
                {
                  physicalLocation: {
                    artifactLocation: {
                      uri: encodeSarifUri(uri),
                      uriBaseId: "%SRCROOT%",
                    },
                    ...(line > 0
                      ? {
                          region: {
                            startLine: line,
                            startColumn: 1,
                            ...(endLine >= line ? { endLine } : {}),
                          },
                        }
                      : {}),
                  },
                },
              ],
        partialFingerprints: {
          "apertureprism/v1": fingerprintOf({
            repository,
            subjectNumber,
            ruleId,
            uri,
            line,
            message,
          }),
        },
        properties: {
          repository,
          subjectNumber,
          ...(typeof finding.severity === "string"
            ? { severity: finding.severity }
            : {}),
          ...(typeof finding.impact === "string"
            ? { impact: redactDiagnosticText(finding.impact, 200) }
            : {}),
          ...(typeof finding.suggestion === "string"
            ? { suggestion: redactDiagnosticText(finding.suggestion, 500) }
            : {}),
        },
      });
    }
  }

  return { rules: [...rules.values()], results };
}

function strongest(levels: readonly SarifLevel[]): SarifLevel {
  if (levels.includes("error")) return "error";
  if (levels.includes("warning")) return "warning";
  return "note";
}

/** 生成完整 SARIF 日志；空结果同样返回合法 runs。 */
export function buildSarifLog(
  rows: readonly ExportRow[],
  query: SarifQuery,
): SarifLog {
  const { rules, results } = buildSarifResults(rows);
  return {
    $schema: SARIF_SCHEMA,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: TOOL_NAME,
            version: LOCAL_SERVER_VERSION,
            informationUri: TOOL_INFO_URI,
            rules,
          },
        },
        ...(query.repository
          ? { automationDetails: { id: query.repository } }
          : {}),
        results,
        properties: {
          runtime: "local",
          type: query.type,
          repository: query.repository,
          since: query.since ? query.since.toISOString() : null,
          resultCount: rows.length,
          findingCount: results.length,
        },
      },
    ],
  };
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-");
}

/** 下载名：按仓库命名，未过滤时用汇总名。 */
export function sarifFileName(query: SarifQuery): string {
  if (query.repository) {
    return `${safeName(query.repository.replace("/", "-"))}.sarif`;
  }
  return `aperture-${query.type}-results.sarif`;
}

/** 单个主体的 SARIF 日志：额外带 invocations（SARIF 2.1.0 的 run 级字段）。 */
export type SubjectSarifLog = Omit<SarifLog, "runs"> & {
  runs: (SarifLog["runs"][number] & {
    invocations: { executionSuccessful: boolean; endTime: string }[];
  })[];
};

const SUBJECT_SARIF_LIMIT = 50;

/** `/results/:type/:number/sarif` 的路径校验：Issue 结果没有文件行号，明确拒绝。 */
function parseSubject(type: string, number: string): { number: number } {
  if (type === "issue") {
    throw new LocalApiError(
      400,
      "sarif_pr_only",
      "SARIF 导出仅支持 PR 审查结果（Issue 结果没有文件行号）",
    );
  }
  if (type !== "pr") {
    throw new LocalApiError(400, "type must be pr or issue");
  }
  const value = Number(number);
  if (number.trim() === "" || !Number.isInteger(value) || value <= 0) {
    throw new LocalApiError(400, "invalid_result_number");
  }
  return { number: value };
}

/** 按主体导出时的文件名：owner-repo-pr-<number>.sarif.json。 */
export function subjectSarifFileName(
  repository: string,
  number: number,
): string {
  const [owner, name] = repository.split("/");
  const prefix = safeName(`${owner ?? "unknown"}-${name ?? "repo"}`);
  return `${prefix === "" ? "result" : prefix}-pr-${number}.sarif.json`;
}

/** 构造单主体日志：规则/结果复用全局映射，另加 invocations 与主体上下文。 */
export function buildSubjectSarifLog(
  rows: readonly (ExportRow & { createdAt: Date })[],
  subject: { number: number; repository: string; endTime: string },
): SubjectSarifLog {
  const { rules, results } = buildSarifResults(rows);
  const automationId =
    subject.repository === ""
      ? `pr-${subject.number}`
      : `${subject.repository}#${subject.number}`;
  return {
    $schema: SARIF_SCHEMA,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: TOOL_NAME,
            version: LOCAL_SERVER_VERSION,
            informationUri: TOOL_INFO_URI,
            rules,
          },
        },
        automationDetails: { id: automationId },
        results,
        invocations: [{ executionSuccessful: true, endTime: subject.endTime }],
        properties: {
          runtime: "local",
          type: "pr",
          repository: subject.repository,
          subjectNumber: subject.number,
          resultCount: rows.length,
          findingCount: results.length,
        },
      },
    ],
  };
}

/**
 * `GET /results/:type/:number/sarif`：读取该 PR 的已持久化结果并生成 SARIF。
 * 没有任何结果时 404，避免用户下到一份看似成功但无内容的文件。
 */
export async function exportSubjectSarif(
  db: SqliteDatabase,
  type: string,
  number: string,
  scope: { repository?: string | null; revision?: string | null } = {},
): Promise<{ filename: string; sarif: SubjectSarifLog; findings: number }> {
  const subject = parseSubject(type, number);
  const repositoryFilter = text(scope.repository).trim();
  const revisionFilter = text(scope.revision).trim();
  const candidates = await db
    .select({
      subjectNumber: subjectResults.subjectNumber,
      repositoryFullName: subjectResults.repositoryFullName,
      revision: subjectResults.revision,
      result: subjectResults.result,
      createdAt: subjectResults.createdAt,
    })
    .from(subjectResults)
    .where(
      and(
        eq(subjectResults.subjectType, "pr"),
        eq(subjectResults.subjectNumber, subject.number),
        repositoryFilter === ""
          ? undefined
          : eq(subjectResults.repositoryFullName, repositoryFilter),
        revisionFilter === ""
          ? undefined
          : eq(subjectResults.revision, revisionFilter),
      ),
    )
    .orderBy(desc(subjectResults.createdAt), desc(subjectResults.id))
    .limit(SUBJECT_SARIF_LIMIT);

  const latest = candidates[0];
  if (!latest) throw new LocalApiError(404, "result_not_found");
  // 不同仓库可以有相同的 PR 编号，同一 PR 也有多个 revision：
  // 只导出与最新一条同仓库、同 revision 的发现，避免串仓库或串版本。
  const rows = candidates.filter(
    (row) =>
      row.repositoryFullName === latest.repositoryFullName &&
      row.revision === latest.revision,
  );
  const repository = text(latest.repositoryFullName).trim();
  const endTime =
    latest.createdAt instanceof Date
      ? latest.createdAt.toISOString()
      : new Date().toISOString();
  const sarif = buildSubjectSarifLog(rows, {
    number: subject.number,
    repository,
    endTime,
  });
  return {
    filename: subjectSarifFileName(repository, subject.number),
    sarif,
    findings: sarif.runs[0]?.results.length ?? 0,
  };
}

/**
 * 读取 PR/Issue 审查结果并生成 SARIF。
 * limit 同时限制参与导出的结果行数，避免一次导出拖住整个数据库。
 */
export async function exportSarif(
  db: SqliteDatabase,
  query: SarifQuery,
): Promise<{ filename: string; sarif: SarifLog; findings: number }> {
  const rows = await db
    .select({
      subjectNumber: subjectResults.subjectNumber,
      repositoryFullName: subjectResults.repositoryFullName,
      result: subjectResults.result,
    })
    .from(subjectResults)
    .where(
      and(
        eq(subjectResults.subjectType, query.type),
        query.repository === null
          ? undefined
          : eq(subjectResults.repositoryFullName, query.repository),
        query.since === null
          ? undefined
          : gte(subjectResults.createdAt, query.since),
      ),
    )
    .orderBy(desc(subjectResults.createdAt), desc(subjectResults.id))
    .limit(query.limit);

  const sarif = buildSarifLog(rows, query);
  return {
    filename: sarifFileName(query),
    sarif,
    findings: sarif.runs[0]?.results.length ?? 0,
  };
}
