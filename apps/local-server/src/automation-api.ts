/**
 * 本地单机模式的审查自动化与审查工作台。
 *
 * - 自动化规则/运行/审批/报告放 `<AP_DATA_DIR>/automation`，工作台记录放
 *   `<AP_DATA_DIR>/workbench`，与服务器模式共用同一套 HTTP 前缀
 *   （`/api/automation`、`/api/workbench`）与前端调用；
 * - 「自动修复」就是自动化动作 `findings.transition`，发现状态直接写回
 *   SQLite 的 `subject_results`（最新一次审查结果的 finding 上），不需要 PG；
 * - 权限沿用本地账号：读操作对成员/只读开放，写与审批只有管理员；
 * - 本模块不依赖 Redis / PostgreSQL，缺少某能力时返回明确的 4xx 降级说明。
 * @example
 * const services = createLocalAutomationServices({dataDir, db, enqueueTask});
 * await services.handleAutomation(request, response, account);
 */
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { desc, eq, sql } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { subjectResults } from "@apertureprism/database/sqlite/schema";
import {
  AutomationError,
  createAutomation,
} from "../../../packages/review-automation/src/index.js";
import { createAutomationHttp } from "../../../packages/review-automation/src/http.js";
import type {
  Automation,
  AutomationAction,
  AutomationOptions,
  WorkbenchPort,
} from "../../../packages/review-automation/src/types.js";
import {
  createWorkbench,
  findingFingerprint,
  WorkbenchError,
} from "../../../packages/review-workbench/src/index.js";
import { createWorkbenchHttp } from "../../../packages/review-workbench/src/http.js";
import type {
  Actor,
  Finding,
  FindingStatus,
  Severity,
  Workbench,
} from "../../../packages/review-workbench/src/types.js";
import { createPatGithubClient } from "../../../packages/github-adapter/src/index.js";
import { maybeAutoMergePullRequest } from "./auto-merge.js";
import { findRepositoryByFullName, getSetting } from "./local-store.js";
import { readGithubPat } from "./model-runtime.js";
import { LocalTaskRequestError } from "./tasks-api.js";
import type { ManualTaskInput, ManualTaskResult } from "./tasks-api.js";

/** 自动修复开关：默认关闭，开启后才允许自动化把发现置为 fixed。 */
export const AUTO_FIX_SETTING_KEY = "auto_fix_enabled";

/** 本地发现的 id 前缀；其它前缀一律交给工作台自己的记录。 */
const LOCAL_FINDING_PREFIX = "local-";
/** 单次读取扫描的结果行上限：本地结果表按主体去重后足够。 */
const RESULT_SCAN_LIMIT = 200;
const DEFAULT_PAGE_LIMIT = 100;
const MAX_PAGE_LIMIT = 1000;
const SEVERITIES: readonly Severity[] = [
  "critical",
  "high",
  "medium",
  "low",
  "info",
];
const STATUSES: readonly FindingStatus[] = [
  "open",
  "acknowledged",
  "fixed",
  "false_positive",
  "accepted_risk",
];
const CLOSED_STATUSES: readonly FindingStatus[] = [
  "fixed",
  "false_positive",
  "accepted_risk",
];

/** 本地登录账号里自动化/工作台需要的字段（与 accounts.ts 的 LocalAccount 对齐）。 */
export type LocalAutomationAccount = {
  login: string;
  isAdmin: boolean;
  isReadOnly: boolean;
};

/** 本地角色映射：读对所有登录用户开放，写与审批只有管理员。 */
export type LocalAgentActor = Actor & { isReadOnly: boolean };

export function localAgentActor(account: LocalAutomationAccount): LocalAgentActor {
  return {
    userId: account.login,
    isAdmin: account.isAdmin,
    isReadOnly: account.isAdmin ? false : account.isReadOnly,
    canAccessRepository: (_repository: string, write: boolean) =>
      !write || account.isAdmin,
  };
}

/** 自动化数据目录：<AP_DATA_DIR>/automation。 */
export function localAutomationDataDirectory(dataDir: string): string {
  return join(dataDir, "automation");
}

/** 工作台数据目录：<AP_DATA_DIR>/workbench。 */
export function localWorkbenchDataDirectory(dataDir: string): string {
  return join(dataDir, "workbench");
}

function textOf(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/** 结果里可能再包一层 `{result}`；两种形态都要能取出 findings。 */
function reviewRoot(result: unknown): Record<string, unknown> {
  if (typeof result !== "object" || result === null) return {};
  const root = result as Record<string, unknown>;
  const nested = root.result;
  return typeof nested === "object" && nested !== null
    ? (nested as Record<string, unknown>)
    : root;
}

function severityOf(value: unknown): Severity {
  const raw = textOf(value).toLowerCase();
  return (SEVERITIES as readonly string[]).includes(raw)
    ? (raw as Severity)
    : "medium";
}

function statusOf(value: unknown): FindingStatus {
  const raw = textOf(value).toLowerCase();
  return (STATUSES as readonly string[]).includes(raw)
    ? (raw as FindingStatus)
    : "open";
}

function integerOf(value: unknown, fallback: number): number {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
}

type ResultRow = {
  id: string;
  subjectType: string;
  subjectNumber: number;
  repositoryFullName: string;
  revision: string;
  result: unknown;
  createdAt: Date;
};

const resultColumns = {
  id: subjectResults.id,
  subjectType: subjectResults.subjectType,
  subjectNumber: subjectResults.subjectNumber,
  repositoryFullName: subjectResults.repositoryFullName,
  revision: subjectResults.revision,
  result: subjectResults.result,
  createdAt: subjectResults.createdAt,
} as const;

type DerivedFinding = {
  finding: Finding;
  /** finding 在 `result.findings` 里的下标。 */
  index: number;
};

/** 发现 id 不含版本与行号：同一问题在不同 revision 里保持同一条本地记录。 */
function localFindingId(input: {
  repository: string;
  subjectType: string;
  subjectNumber: number;
  ruleId: string;
  path: string;
  title: string;
}): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        input.repository.toLowerCase(),
        input.subjectType,
        input.subjectNumber,
        input.ruleId.toLowerCase(),
        input.path,
        input.title.trim().replace(/\s+/g, " ").toLowerCase(),
      ]),
    )
    .digest("hex");
  return `${LOCAL_FINDING_PREFIX}${digest.slice(0, 32)}`;
}

/** 把一行审查结果里的 findings 映射成工作台发现契约。 */
function deriveRow(row: ResultRow): DerivedFinding[] {
  const root = reviewRoot(row.result);
  if (!Array.isArray(root.findings)) return [];
  const repository = row.repositoryFullName;
  const seenAt = (row.createdAt instanceof Date
    ? row.createdAt
    : new Date(row.createdAt)
  ).toISOString();
  const derived: DerivedFinding[] = [];
  root.findings.forEach((entry, index) => {
    if (typeof entry !== "object" || entry === null) return;
    const finding = entry as Record<string, unknown>;
    const ruleId = textOf(finding.rule).trim() || "ai-review";
    const path = textOf(finding.file).trim();
    const title = textOf(finding.message).trim() || "审查发现";
    const line = integerOf(finding.afterLine, 1);
    const endLine = integerOf(finding.endLine, line);
    const status = statusOf(finding.status);
    const changedAt = textOf(finding.statusUpdatedAt).trim();
    const actor = textOf(finding.statusUpdatedBy).trim() || "local";
    derived.push({
      index,
      finding: {
        id: localFindingId({
          repository,
          subjectType: row.subjectType,
          subjectNumber: row.subjectNumber,
          ruleId,
          path,
          title,
        }),
        repository,
        createdAt: seenAt,
        updatedAt: changedAt.length > 0 ? changedAt : seenAt,
        createdBy: changedAt.length > 0 ? actor : "local",
        revision: 1,
        fingerprint: findingFingerprint(ruleId, path, title),
        ruleId,
        title: title.slice(0, 500),
        description: title.slice(0, 20_000),
        path,
        line,
        endLine: Math.max(endLine, line),
        severity: severityOf(finding.severity),
        confidence: 1,
        status,
        assignee: textOf(finding.assignee),
        source: `${row.subjectType}:${row.subjectNumber}`,
        reference: row.revision,
        tags: [],
        occurrences: 1,
        lastSeenAt: seenAt,
        history:
          status === "open"
            ? []
            : [
                {
                  at: changedAt.length > 0 ? changedAt : seenAt,
                  actor,
                  action: "status",
                  from: "open",
                  to: status,
                  reason: textOf(finding.statusReason),
                },
              ],
      },
    });
  });
  return derived;
}

/** 只取每个主体的最新一次结果：旧 revision 的发现不重复出现。 */
async function latestSubjectRows(
  db: SqliteDatabase,
  repository: string,
): Promise<ResultRow[]> {
  const rows = await db
    .select(resultColumns)
    .from(subjectResults)
    .where(
      sql`lower(${subjectResults.repositoryFullName}) = ${repository.toLowerCase()}`,
    )
    .orderBy(desc(subjectResults.createdAt), desc(subjectResults.id))
    .limit(RESULT_SCAN_LIMIT);
  const seen = new Set<string>();
  const latest: ResultRow[] = [];
  for (const row of rows) {
    const key = `${row.subjectType}:${row.subjectNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    latest.push(row);
  }
  return latest;
}

function pageLimit(input: Record<string, unknown>): number {
  const raw = Number(input.limit);
  if (!Number.isInteger(raw) || raw < 1) return DEFAULT_PAGE_LIMIT;
  return Math.min(raw, MAX_PAGE_LIMIT);
}

function pageOffset(input: Record<string, unknown>): number {
  const raw = Number(input.offset);
  return Number.isInteger(raw) && raw > 0 ? raw : 0;
}

function matchesFilters(
  finding: Finding,
  input: Record<string, unknown>,
): boolean {
  const status = textOf(input.status).trim();
  if (status.length > 0 && finding.status !== status) return false;
  const severity = textOf(input.severity).trim();
  if (severity.length > 0 && finding.severity !== severity) return false;
  const query = textOf(input.query).trim().toLowerCase();
  if (query.length === 0) return true;
  return `${finding.title}\n${finding.path}\n${finding.ruleId}`
    .toLowerCase()
    .includes(query);
}

function sortFindings(items: Finding[]): Finding[] {
  return [...items].sort(
    (left, right) =>
      SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity) ||
      right.lastSeenAt.localeCompare(left.lastSeenAt) ||
      left.id.localeCompare(right.id),
  );
}

/** 本地发现列表：过滤条件与工作台 `findings.list` 保持一致。 */
export async function listLocalFindings(
  db: SqliteDatabase,
  repository: string,
  input: Record<string, unknown> = {},
): Promise<{ items: Finding[]; total: number }> {
  const rows = await latestSubjectRows(db, repository);
  const all = rows
    .flatMap((row) => deriveRow(row).map((entry) => entry.finding))
    .filter((finding) => matchesFilters(finding, input));
  const sorted = sortFindings(all);
  const offset = pageOffset(input);
  return {
    items: sorted.slice(offset, offset + pageLimit(input)),
    total: sorted.length,
  };
}

type LocatedFinding = {
  finding: Finding;
  row: ResultRow;
  index: number;
};

/** 按 id 定位本地发现；id 由仓库 + 主体 + 规则/文件/标题推导，跨 revision 稳定。 */
export async function findLocalFinding(
  db: SqliteDatabase,
  repository: string,
  id: string,
): Promise<LocatedFinding | null> {
  if (!id.startsWith(LOCAL_FINDING_PREFIX)) return null;
  const rows = await latestSubjectRows(db, repository);
  for (const row of rows) {
    for (const entry of deriveRow(row)) {
      if (entry.finding.id === id)
        return { finding: entry.finding, row, index: entry.index };
    }
  }
  return null;
}

/** 自动修复是否开启；未配置时按默认关闭处理。 */
export async function autoFixEnabled(db: SqliteDatabase): Promise<boolean> {
  return ((await getSetting(db, AUTO_FIX_SETTING_KEY)) ?? "").trim() === "true";
}

/**
 * 修改本地发现状态：直接写回 `subject_results.result.findings[i]`，
 * 结果页与工作台读的是同一份数据。
 */
export async function transitionLocalFinding(input: {
  db: SqliteDatabase;
  repository: string;
  id: string;
  status: string;
  reason: string;
  actor: string;
  now?: Date;
}): Promise<{ finding: Finding; alreadyApplied: boolean }> {
  const status = textOf(input.status).toLowerCase();
  if (!(STATUSES as readonly string[]).includes(status))
    throw new AutomationError("invalid_input", "unsupported finding status", 400);
  const located = await findLocalFinding(input.db, input.repository, input.id);
  if (!located)
    throw new AutomationError(
      "not_found",
      "本地审查结果里没有该发现（请先完成一次审查）",
      404,
    );
  if (located.finding.status === status)
    return { finding: located.finding, alreadyApplied: true };
  if (
    CLOSED_STATUSES.includes(located.finding.status) &&
    status !== "open"
  )
    throw new AutomationError(
      "invalid_transition",
      "已关闭的发现必须先重新打开",
      409,
    );

  const now = input.now ?? new Date();
  const root = reviewRoot(located.row.result);
  const findings = root.findings as unknown[];
  const entry = findings[located.index] as Record<string, unknown>;
  entry.status = status;
  entry.statusReason = input.reason;
  entry.statusUpdatedAt = now.toISOString();
  entry.statusUpdatedBy = input.actor;
  await input.db
    .update(subjectResults)
    .set({ result: root, updatedAt: now })
    .where(eq(subjectResults.id, located.row.id));
  const updated = await findLocalFinding(input.db, input.repository, input.id);
  return {
    finding: updated?.finding ?? { ...located.finding, status: status as FindingStatus },
    alreadyApplied: false,
  };
}

function latestRevision(
  rows: readonly ResultRow[],
  subjectType: string,
  subjectNumber: number,
): string {
  const row = rows.find(
    (candidate) =>
      candidate.subjectType === subjectType &&
      candidate.subjectNumber === subjectNumber,
  );
  return row?.revision ?? "";
}

/** 本地报告：只读 SQLite 里最新一次审查结果，不生成对外链接也不外发消息。 */
export async function renderLocalReport(
  db: SqliteDatabase,
  repository: string,
  format: string,
  now = new Date(),
): Promise<{
  format: string;
  content: string;
  mediaType: string;
  filename: string;
}> {
  const normalized = (format || "markdown").trim().toLowerCase();
  if (normalized !== "markdown" && normalized !== "json")
    throw new AutomationError(
      "unsupported_format",
      "本地报告目前只支持 markdown 与 json",
      400,
    );
  const rows = await latestSubjectRows(db, repository);
  const findings = sortFindings(
    rows.flatMap((row) => deriveRow(row).map((entry) => entry.finding)),
  );
  const counts: Record<string, number> = {};
  for (const finding of findings)
    counts[finding.severity] = (counts[finding.severity] ?? 0) + 1;
  const data = {
    repository,
    generatedAt: now.toISOString(),
    subjects: rows.map((row) => ({
      type: row.subjectType,
      number: row.subjectNumber,
      revision: row.revision,
      findings: deriveRow(row).length,
    })),
    counts,
    findings: findings.map((finding) => ({
      id: finding.id,
      subject: finding.source,
      ruleId: finding.ruleId,
      severity: finding.severity,
      status: finding.status,
      path: finding.path,
      line: finding.line,
      title: finding.title,
    })),
  };
  const safeName = repository.replace("/", "-");
  if (normalized === "json")
    return {
      format: "json",
      content: `${JSON.stringify(data, null, 2)}\n`,
      mediaType: "application/json",
      filename: `${safeName}-review-report.json`,
    };
  const lines = [
    `# ${repository} 审查报告`,
    "",
    `生成时间：${data.generatedAt}`,
    "",
    "## 概况",
    "",
    `- 审查主体：${data.subjects.length}`,
    `- 发现总数：${findings.length}`,
    ...SEVERITIES.map(
      (severity) => `- ${severity}：${counts[severity] ?? 0}`,
    ),
    "",
    "## 主体",
    "",
    ...(data.subjects.length === 0
      ? ["本地还没有该仓库的审查结果。"]
      : data.subjects.map(
          (subject) =>
            `- ${subject.type} #${subject.number}（${subject.revision}）：${subject.findings} 条发现`,
        )),
    "",
    "## 发现",
    "",
    ...(findings.length === 0
      ? ["没有发现。"]
      : [
          "| 级别 | 状态 | 规则 | 位置 | 说明 |",
          "| --- | --- | --- | --- | --- |",
          ...data.findings.map(
            (finding) =>
              `| ${finding.severity} | ${finding.status} | ${finding.ruleId} | ${finding.path || "-"}:${finding.line} | ${finding.title.replace(/\|/g, "\\|")} |`,
          ),
        ]),
    "",
  ];
  return {
    format: "markdown",
    content: lines.join("\n"),
    mediaType: "text/markdown",
    filename: `${safeName}-review-report.md`,
  };
}

/** 自动化动作访问本地工作台能力的唯一入口（findings / reports）。 */
export function createLocalWorkbenchPort(options: {
  db: SqliteDatabase;
  now?: () => Date;
}): WorkbenchPort {
  return {
    async execute(actor, command) {
      const input = command.input;
      const repository = textOf(input.repository).trim();
      if (repository.length === 0)
        throw new AutomationError("invalid_input", "repository is required", 400);
      if (command.action === "findings.get") {
        const located = await findLocalFinding(
          options.db,
          repository,
          textOf(input.id),
        );
        if (!located)
          throw new AutomationError(
            "not_found",
            "本地审查结果里没有该发现",
            404,
          );
        return located.finding;
      }
      if (command.action === "findings.transition") {
        if (actor.isReadOnly)
          throw new AutomationError(
            "read_only",
            "只读账号不能修改发现状态",
            403,
          );
        const status = textOf(input.status).toLowerCase();
        // 自动修复默认关闭：规则可以把发现置为 fixed，但必须先显式开启。
        if (status === "fixed" && !(await autoFixEnabled(options.db)))
          throw new AutomationError(
            "auto_fix_disabled",
            `自动修复默认关闭：请在设置中把 ${AUTO_FIX_SETTING_KEY} 设为 true 后重试`,
            409,
          );
        const result = await transitionLocalFinding({
          db: options.db,
          repository,
          id: textOf(input.id),
          status,
          reason: textOf(input.reason, "automation"),
          actor: actor.userId,
          ...(options.now === undefined ? {} : { now: options.now() }),
        });
        return result.finding;
      }
      if (command.action === "reports.render")
        return renderLocalReport(
          options.db,
          repository,
          textOf(input.format, "markdown"),
          options.now === undefined ? new Date() : options.now(),
        );
      throw new AutomationError(
        "unsupported_action",
        `本地工作台尚未提供动作 ${command.action}`,
        400,
      );
    },
  };
}

export type LocalAutomationWiring = {
  db: SqliteDatabase;
  /** <AP_DATA_DIR>/automation */
  dataDirectory: string;
  workbench: Workbench;
  enqueueTask: (
    input: ManualTaskInput,
    actor: string,
  ) => Promise<ManualTaskResult>;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => Date;
};

/** 本地自动化动作：触发审查走 SQLite 任务入队，合并沿用既有 auto-merge。 */
function localAutomationActions(options: LocalAutomationWiring): Readonly<
  Record<string, AutomationAction>
> {
  const env = options.env ?? process.env;
  return {
    "review.enqueue": async (context) => {
      const taskType =
        context.input.taskType === "issue_analysis"
          ? "issue_analysis"
          : "pr_review";
      const number = Number(
        context.input.number ?? context.event.subject?.number ?? 0,
      );
      if (!Number.isInteger(number) || number <= 0)
        throw new AutomationError(
          "invalid_input",
          "review.enqueue 需要正整数的 number 或事件主体编号",
          400,
        );
      try {
        const task = await options.enqueueTask(
          { repositoryFullName: context.repository, number, taskType },
          context.actor.userId,
        );
        return {
          taskId: task.id,
          outcome: task.outcome,
          status: task.status,
          taskType,
          number,
        };
      } catch (error) {
        if (error instanceof LocalTaskRequestError)
          throw new AutomationError(
            "enqueue_failed",
            error.message,
            error.status === 404 ? 404 : 400,
          );
        throw error;
      }
    },
    "merge.request": async (context) => {
      const number = Number(
        context.input.number ?? context.event.subject?.number ?? 0,
      );
      if (!Number.isInteger(number) || number <= 0)
        throw new AutomationError(
          "invalid_input",
          "merge.request 需要 PR 编号",
          400,
        );
      const gate = (await options.workbench.execute(context.actor, {
        action: "gate.evaluate",
        input: { repository: context.repository },
      })) as { decision?: string };
      if (gate?.decision === "fail")
        return {
          status: "skipped",
          reason: "workbench_gate_failed",
          message: "工作台门禁未通过，未执行自动合并",
        };
      const headSha =
        textOf(context.input.headSha).trim() ||
        latestRevision(
          await latestSubjectRows(options.db, context.repository),
          "pr",
          number,
        );
      if (headSha.length === 0)
        return {
          status: "skipped",
          reason: "head_sha_missing",
          message: "本地没有该 PR 的审查结果，无法确认要合并的提交",
        };
      const separator = context.repository.indexOf("/");
      if (separator <= 0 || separator === context.repository.length - 1)
        throw new AutomationError(
          "invalid_input",
          "repository 必须是 owner/name",
          400,
        );
      const owner = context.repository.slice(0, separator);
      const name = context.repository.slice(separator + 1);
      const pat = await readGithubPat(options.db, env);
      if (!pat)
        throw new AutomationError(
          "github_pat_missing",
          "未配置 GitHub PAT，无法执行自动合并",
          409,
        );
      const repository = await findRepositoryByFullName(
        options.db,
        context.repository,
      );
      const github = createPatGithubClient(pat, {
        ...(options.fetchImpl === undefined
          ? {}
          : { fetchImpl: options.fetchImpl }),
      });
      return maybeAutoMergePullRequest({
        db: options.db,
        github,
        repositoryId: repository?.id ?? null,
        owner,
        name,
        pullNumber: number,
        headSha,
        signal: context.signal,
      });
    },
  };
}

/** 组装本地自动化：工作台端口换成 SQLite 后端，动作表补上本地能力。 */
export function createLocalAutomation(
  options: LocalAutomationWiring,
): Automation {
  const automationOptions: AutomationOptions = {
    dataDirectory: options.dataDirectory,
    workbench: createLocalWorkbenchPort({
      db: options.db,
      ...(options.now === undefined ? {} : { now: options.now }),
    }),
    actions: localAutomationActions(options),
    ...(options.now === undefined ? {} : { now: options.now }),
  };
  return createAutomation(automationOptions);
}

/**
 * 本地工作台：发现读写走 SQLite 审查结果，其余记录（策略/基线/批次/预算/报告）
 * 仍是工作台自己的文件快照，两者由同一个 Workbench 接口对外提供。
 */
export function createLocalWorkbench(options: {
  dataDirectory: string;
  db: SqliteDatabase;
}): Workbench {
  const workbench = createWorkbench({ dataDirectory: options.dataDirectory });
  /** 有本地审查结果时以本地为准；否则回落到工作台自己的发现记录（手工导入）。 */
  async function localList(
    actor: Actor,
    input: Record<string, unknown>,
    repository: string,
  ): Promise<{ items: Finding[]; total: number }> {
    const local = await listLocalFindings(options.db, repository, {
      ...input,
      limit: MAX_PAGE_LIMIT,
      offset: 0,
    });
    if (local.total === 0)
      return (await workbench.execute(actor, {
        action: "findings.list",
        input: { ...input, repository },
      })) as { items: Finding[]; total: number };
    return local;
  }
  return {
    async execute(actor, command) {
      const input = command.input;
      const repository = textOf(input.repository).trim();
      if (repository.length === 0) return workbench.execute(actor, command);
      const id = textOf(input.id);
      if (command.action === "findings.list")
        return localList(actor, input, repository);
      if (command.action === "findings.get") {
        if (!id.startsWith(LOCAL_FINDING_PREFIX))
          return workbench.execute(actor, command);
        const located = await findLocalFinding(options.db, repository, id);
        if (!located)
          throw new WorkbenchError("not_found", "本地审查结果里没有该发现", 404);
        return located.finding;
      }
      if (command.action === "findings.transition") {
        if (!id.startsWith(LOCAL_FINDING_PREFIX))
          return workbench.execute(actor, command);
        if (!actor.isAdmin)
          throw new WorkbenchError(
            "forbidden",
            "本地工作台的发现处置仅限管理员",
            403,
          );
        const result = await transitionLocalFinding({
          db: options.db,
          repository,
          id,
          status: textOf(input.status),
          reason: textOf(input.reason),
          actor: actor.userId,
        });
        return result.finding;
      }
      if (command.action === "findings.bulk_transition") {
        const ids = Array.isArray(input.ids)
          ? input.ids.filter((value): value is string => typeof value === "string")
          : [];
        if (ids.length === 0 || !ids.every((value) => value.startsWith(LOCAL_FINDING_PREFIX)))
          return workbench.execute(actor, command);
        if (!actor.isAdmin)
          throw new WorkbenchError(
            "forbidden",
            "本地工作台的发现处置仅限管理员",
            403,
          );
        const items: Finding[] = [];
        for (const value of ids) {
          const result = await transitionLocalFinding({
            db: options.db,
            repository,
            id: value,
            status: textOf(input.status),
            reason: textOf(input.reason),
            actor: actor.userId,
          });
          items.push(result.finding);
        }
        return { items };
      }
      return workbench.execute(actor, command);
    },
  };
}

export type LocalAutomationServices = {
  handleAutomation: (
    request: IncomingMessage,
    response: ServerResponse,
    account: LocalAutomationAccount,
  ) => Promise<boolean>;
  handleWorkbench: (
    request: IncomingMessage,
    response: ServerResponse,
    account: LocalAutomationAccount,
  ) => Promise<boolean>;
};

export type LocalAutomationServiceOptions = {
  dataDir: string;
  db: SqliteDatabase;
  enqueueTask: (
    input: ManualTaskInput,
    actor: string,
  ) => Promise<ManualTaskResult>;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  onError?: (error: unknown) => void;
};

/**
 * 惰性初始化：健康检查与登录流程不依赖这两个目录可写，
 * 只有真正访问自动化/工作台接口时才建目录。
 */
export function createLocalAutomationServices(
  options: LocalAutomationServiceOptions,
): LocalAutomationServices {
  let workbench: Workbench | null = null;
  let automation: Automation | null = null;
  let automationHttp: ReturnType<typeof createAutomationHttp> | null = null;
  let workbenchHttp: ReturnType<typeof createWorkbenchHttp> | null = null;
  const getWorkbench = (): Workbench =>
    (workbench ??= createLocalWorkbench({
      dataDirectory: localWorkbenchDataDirectory(options.dataDir),
      db: options.db,
    }));
  const getAutomation = (): Automation =>
    (automation ??= createLocalAutomation({
      db: options.db,
      dataDirectory: localAutomationDataDirectory(options.dataDir),
      workbench: getWorkbench(),
      enqueueTask: options.enqueueTask,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.now === undefined ? {} : { now: options.now }),
    }));
  return {
    async handleAutomation(request, response, account) {
      automationHttp ??= createAutomationHttp(getAutomation());
      return automationHttp(request, response, localAgentActor(account));
    },
    async handleWorkbench(request, response, account) {
      workbenchHttp ??= createWorkbenchHttp(getWorkbench(), {
        ...(options.onError === undefined ? {} : { onError: options.onError }),
      });
      return workbenchHttp(request, response, localAgentActor(account));
    },
  };
}
