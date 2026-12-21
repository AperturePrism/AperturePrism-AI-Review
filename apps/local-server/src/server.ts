import { timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import type {
  ListEventsInput,
  ListEventsResult,
} from "@apertureprism/database/sqlite/task-store";
import type { RuntimeStatus } from "./runtime.js";
import { LocalApiError } from "./api-error.js";
import { RULES_BODY_MAX_BYTES, type ReviewRulesRequest } from "./review-rules.js";
import { LocalTaskRequestError } from "./tasks-api.js";
import type {
  ManualTaskInput,
  ManualTaskResult,
  TaskListQuery,
} from "./tasks-api.js";
import type { IntegrationStatus } from "./model-runtime.js";
import type { LocalAccount } from "./accounts.js";
import { LOCAL_SERVER_VERSION } from "./version.js";
import { metrics } from "../../../packages/observability/src/metrics.js";

/** 健康检查里暴露的本地服务版本，与 APP 版本保持一致。 */
export { LOCAL_SERVER_VERSION };

/** 配置端口被占用时最多向后尝试的端口数量。 */
const MAX_PORT_ATTEMPTS = 10;

/** `/events/poll` 默认与最大返回条数。 */
const EVENTS_POLL_DEFAULT_LIMIT = 50;
const EVENTS_POLL_MAX_LIMIT = 100;

/** 新增写接口的请求体上限。 */
const REQUEST_BODY_MAX_BYTES = 64 * 1024;
/** 备份导入的请求体上限（数据库快照远大于普通 JSON）。 */
const BACKUP_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;
const TASKS_LIST_DEFAULT_LIMIT = 50;
const TASKS_LIST_MAX_LIMIT = 200;

/**
 * 本机所有者身份：持有 APP 内置 token 即视为管理员。字段与 apps/api 的
 * GET /auth/me（以及 WebUI AccountInfo）保持一致；GitHub 登录的其他用户
 * 由账号体系（accounts.ts）按角色放行。
 */
const LOCAL_ACCOUNT: LocalAccount = {
  login: "local",
  displayName: "本地用户",
  isAdmin: true,
  isReadOnly: false,
  hasPassword: false,
  authMethod: "bearer",
};

/** 登录前就要能访问的接口（仍受 Host 校验保护）。 */
const PUBLIC_LOGIN_PATHS = new Set(["/auth/github/device", "/auth/github/poll"]);

/** 自动化与工作台的写动作也走 POST，动作级权限由包内统一判断。 */
function isDelegatedPath(pathname: string): boolean {
  return (
    pathname === "/api/automation" ||
    pathname.startsWith("/api/automation/") ||
    pathname === "/api/workbench" ||
    pathname.startsWith("/api/workbench/")
  );
}

/**
 * 角色权限：管理员不受限；成员可读取并手动触发任务；只读用户只能读取。
 * 用户管理只对管理员开放。自动化/工作台把权限判断交给包内的动作表
 * （读动作放行、写与审批仅管理员），这里只放行请求本身。
 */
function roleAllows(
  account: LocalAccount,
  method: string,
  pathname: string,
): boolean {
  if (pathname.startsWith("/auth/")) return true;
  if (account.isAdmin) return true;
  if (pathname === "/users" || pathname.startsWith("/users/")) return false;
  if (method === "GET") return true;
  if (method === "POST" && isDelegatedPath(pathname)) return true;
  return (
    !account.isReadOnly && method === "POST" && pathname === "/tasks/manual"
  );
}

const TASK_STATUSES = [
  "queued",
  "leased",
  "running",
  "publishing",
  "completed",
  "retry_wait",
  "failed",
  "canceled",
] as const;

export interface LocalServerOptions {
  host: string;
  port: number;
  dataDir: string;
  /**
   * 一次性访问令牌（由 Tauri 启动时生成并通过 AP_AUTH_TOKEN 注入）。
   * 设置后除 /health/live 外的所有请求都必须带 `Authorization: Bearer <token>`。
   */
  token?: string;
}

/** 只暴露本地服务需要的运行时能力，便于测试注入 stub。 */
export interface LocalServerRuntime {
  reviewRules?: (request: ReviewRulesRequest) => Promise<unknown>;
  listAppBundles?: () => unknown;
  rollbackAppBundle?: (version: string) => unknown;
  checkAppUpdate?: (
    current: string,
    includePrerelease: boolean,
  ) => Promise<unknown>;
  downloadAppUpdate?: (
    version: string,
    includePrerelease: boolean,
  ) => Promise<unknown>;
  appUpdateProgress?: () => unknown;
  checkManifestUpdate?: (current: string) => Promise<unknown>;
  downloadManifestUpdate?: (version: string) => Promise<unknown>;
  status(): RuntimeStatus;
  listEvents(input?: ListEventsInput): Promise<ListEventsResult>;
  enqueueManualTask?: (
    input: ManualTaskInput,
    actor?: string,
  ) => Promise<ManualTaskResult>;
  listAvailableRepositories?: () => Promise<unknown>;
  cancelTasks?: (body: Record<string, unknown>, actor: string) => Promise<unknown>;
  rerunTasks?: (body: Record<string, unknown>, actor: string) => Promise<unknown>;
  deleteResults?: (body: Record<string, unknown>, actor: string) => Promise<unknown>;
  /** 一键撤回已发布的 Issue/PR 分析（删评论 / 撤 Review / 移除建议标签）。 */
  revokeSubject?: (body: Record<string, unknown>, actor: string) => Promise<unknown>;
  triggerScan?: (actor: string) => Promise<unknown>;
  listRepoSubjects?: (
    fullName: string,
    type: "issue" | "pr",
    limit: number,
  ) => Promise<unknown>;
  listTasks?: (
    query: TaskListQuery,
  ) => Promise<{ items: unknown[]; nextOffset?: number }>;
  getTaskDetail?: (taskId: string) => Promise<unknown>;
  integrationsStatus?: () => Promise<IntegrationStatus>;
  saveGithubPat?: (
    body: Record<string, unknown>,
    actor?: string,
  ) => Promise<unknown>;
  listResults?: (searchParams: URLSearchParams) => Promise<unknown>;
  listSubjectResults?: (type: string, number: string) => Promise<unknown>;
  listRepositories?: () => Promise<unknown>;
  addRepository?: (
    body: Record<string, unknown>,
    actor?: string,
  ) => Promise<unknown>;
  setRepositoryEnabled?: (
    repositoryId: string,
    body: Record<string, unknown>,
    actor?: string,
  ) => Promise<unknown>;
  listProviders?: () => Promise<unknown>;
  listLabelRules?: () => Promise<unknown>;
  saveLabelRule?: (body: Record<string, unknown>, actor?: string) => Promise<unknown>;
  deleteLabelRule?: (key: string, actor?: string) => Promise<unknown>;
  saveProvider?: (
    body: Record<string, unknown>,
    actor?: string,
  ) => Promise<unknown>;
  deleteProvider?: (
    body: Record<string, unknown>,
    actor?: string,
  ) => Promise<unknown>;
  /** 模型列表探活（`POST /setup/models`）：不落库，密钥只在本次请求使用。 */
  probeProviderModels?: (body: Record<string, unknown>) => Promise<unknown>;
  getScansConfig?: () => Promise<unknown>;
  updateScansConfig?: (
    body: Record<string, unknown>,
    actor?: string,
  ) => Promise<unknown>;
  listScanRuns?: (searchParams: URLSearchParams) => Promise<unknown>;
  listLogs?: (searchParams: URLSearchParams) => Promise<unknown>;
  listSettings?: () => Promise<unknown>;
  saveSetting?: (
    body: Record<string, unknown>,
    actor?: string,
  ) => Promise<unknown>;
  startGithubLogin?: () => Promise<unknown>;
  pollGithubLogin?: (body: Record<string, unknown>) => Promise<unknown>;
  authenticateSession?: (token: string) => Promise<LocalAccount | null>;
  logoutSession?: (token: string) => Promise<void>;
  listUsers?: () => Promise<unknown>;
  updateUser?: (body: Record<string, unknown>) => Promise<unknown>;
  deleteUser?: (body: Record<string, unknown>) => Promise<unknown>;
  /** Agent 能力目录与专家团队开关（/capabilities）。 */
  getCapabilities?: () => Promise<unknown>;
  setAgentTeamEnabled?: (
    enabled: boolean,
    actor?: string,
  ) => Promise<unknown>;
  /** 运行时指标与告警（/metrics、/alerts，仅管理员）。 */
  getMetrics?: () => Promise<unknown>;
  getAlerts?: () => Promise<unknown>;
  getBotStatus?: () => Promise<unknown>;
  getBotConfig?: () => Promise<unknown>;
  saveBotConfig?: (
    body: Record<string, unknown>,
    actor?: string,
  ) => Promise<unknown>;
  setBotEnabled?: (
    body: Record<string, unknown>,
    actor?: string,
  ) => Promise<unknown>;
  listAuditLogs?: (searchParams: URLSearchParams) => Promise<unknown>;
  createBackup?: (actor: string) => Promise<unknown>;
  listBackups?: () => Promise<unknown>;
  getBackupFile?: (name: string) => {
    path: string;
    name: string;
    size: number;
  };
  deleteBackup?: (name: string, actor: string) => Promise<unknown>;
  importBackup?: (input: {
    contentType: string;
    body: Buffer;
    actor: string;
  }) => Promise<unknown>;
  exportSarif?: (searchParams: URLSearchParams) => Promise<{
    filename: string;
    findings: number;
    body: string;
  }>;
  exportSubjectSarif?: (
    type: string,
    number: string,
    scope?: { repository?: string | null; revision?: string | null },
  ) => Promise<{
    filename: string;
    findings: number;
    body: string;
  }>;
  /** 审查自动化（/api/automation）：与服务器模式共用同一套 HTTP 与前端调用。 */
  handleAutomation?: (
    request: IncomingMessage,
    response: ServerResponse,
    account: LocalAccount,
  ) => Promise<boolean>;
  /** 审查工作台（/api/workbench）：策略/基线/发现/报告。 */
  handleWorkbench?: (
    request: IncomingMessage,
    response: ServerResponse,
    account: LocalAccount,
  ) => Promise<boolean>;
}

class HttpRequestError extends Error {
  readonly status: number;
  readonly reason: string;

  constructor(status: number, reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

export interface LocalServerStartResult {
  port: number;
}

export interface LocalServer {
  start(): Promise<LocalServerStartResult>;
  close(): Promise<void>;
}

interface HealthLiveBody {
  ok: true;
  runtime: "local";
  version: string;
  pid: number;
  uptimeMs: number;
}

/**
 * 创建本地 HTTP 服务。
 *
 * 仅监听传入的 host（调用方固定为 127.0.0.1）；端口被占用时从配置端口开始
 * 向后尝试最多 10 个端口。所有请求都会校验 Host 必须是回环地址 + 实际端口，
 * 避免 DNS rebinding；配置了 token 时还需通过 Bearer 鉴权。
 */
export function createLocalServer(
  options: LocalServerOptions,
  runtime?: LocalServerRuntime,
): LocalServer {
  const createdAt = Date.now();
  let server: Server | null = null;
  let actualPort = options.port;

  /** Tauri WebView 在 Android/iOS 上使用的固定 WebView 源。 */
  const TAURI_WEBVIEW_ORIGINS = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
  ];

  function allowedOrigin(origin: string | undefined): string | undefined {
    if (!origin) return undefined;
    if (
      origin === `http://127.0.0.1:${actualPort}` ||
      origin === `http://localhost:${actualPort}` ||
      TAURI_WEBVIEW_ORIGINS.includes(origin)
    ) {
      return origin;
    }
    return undefined;
  }

  /**
   * 只接受回环 Host。恶意网页把域名解析到 127.0.0.1 时，浏览器仍会发送
   * 原始域名作为 Host，因此这里能挡住 DNS rebinding。
   */
  function allowedHost(host: string | undefined): boolean {
    if (typeof host !== "string") return false;
    const value = host.toLowerCase();
    return (
      value === `127.0.0.1:${actualPort}` || value === `localhost:${actualPort}`
    );
  }

  function bearerToken(request: IncomingMessage): string | null {
    const header = request.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return null;
    return header.slice("Bearer ".length);
  }

  /** 先常量时间比较本机 token，再查 GitHub 登录会话；未配置 token 时不鉴权（仅供测试）。 */
  async function authenticate(
    request: IncomingMessage,
  ): Promise<LocalAccount | null> {
    const expected = options.token;
    if (!expected) return LOCAL_ACCOUNT;
    const token = bearerToken(request);
    if (token === null) return null;
    const actual = Buffer.from(token);
    const wanted = Buffer.from(expected);
    if (actual.length === wanted.length && timingSafeEqual(actual, wanted)) {
      return LOCAL_ACCOUNT;
    }
    return (await runtime?.authenticateSession?.(token)) ?? null;
  }

  function sendJson(
    response: ServerResponse,
    status: number,
    body: unknown,
    origin: string | undefined,
  ): void {
    const payload = JSON.stringify(body);
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(payload)),
    };
    if (origin) {
      headers["access-control-allow-origin"] = origin;
      headers["vary"] = "Origin";
    }
    response.writeHead(status, headers);
    response.end(payload);
  }

  function sendError(
    response: ServerResponse,
    status: number,
    reason: string,
    origin: string | undefined,
    detail?: string,
  ): void {
    if (status === 401) response.setHeader("www-authenticate", "Bearer");
    sendJson(
      response,
      status,
      detail === undefined
        ? { status: "error", reason }
        : { status: "error", reason, detail },
      origin,
    );
  }

  function sendNoContent(
    response: ServerResponse,
    origin: string | undefined,
  ): void {
    const headers: Record<string, string> = {};
    if (origin) {
      headers["access-control-allow-origin"] = origin;
      headers["vary"] = "Origin";
    }
    response.writeHead(204, headers);
    response.end();
  }

  async function handleEventsPoll(
    searchParams: URLSearchParams,
    response: ServerResponse,
    origin: string | undefined,
  ): Promise<void> {
    if (!runtime) {
      sendError(response, 404, "not_found", origin);
      return;
    }

    let limit = EVENTS_POLL_DEFAULT_LIMIT;
    const rawLimit = searchParams.get("limit");
    if (rawLimit !== null && rawLimit.trim() !== "") {
      if (!/^\d+$/.test(rawLimit.trim())) {
        sendError(response, 400, "invalid_limit", origin);
        return;
      }
      limit = Number(rawLimit.trim());
      if (limit < 1 || limit > EVENTS_POLL_MAX_LIMIT) {
        sendError(response, 400, "invalid_limit", origin);
        return;
      }
    }

    const cursor = searchParams.get("cursor");
    const input: ListEventsInput =
      cursor !== null && cursor !== "" ? { after: cursor, limit } : { limit };

    try {
      const result = await runtime.listEvents(input);
      sendJson(response, 200, result, origin);
    } catch (error) {
      if (error instanceof RangeError) {
        sendError(response, 400, "invalid_cursor", origin);
        return;
      }
      throw error;
    }
  }

  /** 普通 JSON 上限为 64 KiB，规则正文单独按最大档位限制。 */
  async function readJsonBody(
    request: IncomingMessage,
    limit = REQUEST_BODY_MAX_BYTES,
  ): Promise<Record<string, unknown>> {
    const contentType = request.headers["content-type"];
    if (
      typeof contentType !== "string" ||
      !contentType.toLowerCase().startsWith("application/json")
    ) {
      throw new HttpRequestError(415, "unsupported_media_type");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > limit) {
        request.resume();
        throw new HttpRequestError(413, "payload_too_large");
      }
      chunks.push(buffer);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      throw new HttpRequestError(400, "invalid_json");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new HttpRequestError(400, "invalid_json");
    }
    return parsed as Record<string, unknown>;
  }

  /**
   * 读取二进制请求体（备份导入）。先按 Content-Length 快速拒绝，
   * 再逐块累计，避免超大上传把进程内存打满。
   */
  async function readBinaryBody(
    request: IncomingMessage,
    maxBytes: number,
  ): Promise<Buffer> {
    const declared = request.headers["content-length"];
    if (typeof declared === "string" && /^\d+$/.test(declared.trim())) {
      if (Number(declared.trim()) > maxBytes) {
        request.resume();
        throw new HttpRequestError(413, "payload_too_large");
      }
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxBytes) {
        request.resume();
        throw new HttpRequestError(413, "payload_too_large");
      }
      chunks.push(buffer);
    }
    return Buffer.concat(chunks);
  }

  /** 流式发送备份文件：不把整份数据库读进内存。 */
  async function sendDownload(
    response: ServerResponse,
    origin: string | undefined,
    file: { path: string; name: string; size: number },
  ): Promise<void> {
    const headers: Record<string, string> = {
      "content-type": "application/octet-stream",
      "content-length": String(file.size),
      "content-disposition": `attachment; filename="${file.name}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (origin) {
      headers["access-control-allow-origin"] = origin;
      headers["vary"] = "Origin";
      // 跨源下载需要显式暴露文件名，WebUI 才能拿到 Content-Disposition。
      headers["access-control-expose-headers"] = "content-disposition";
    }
    response.writeHead(200, headers);
    try {
      await pipeline(createReadStream(file.path), response);
    } catch {
      response.destroy();
    }
  }

  /** 输出 SARIF 文档：下载名与发现数通过响应头暴露给 WebUI。 */
  function sendSarif(
    response: ServerResponse,
    origin: string | undefined,
    payload: { filename: string; findings: number; body: string },
  ): void {
    const headers: Record<string, string> = {
      "content-type": "application/sarif+json; charset=utf-8",
      "content-length": String(Buffer.byteLength(payload.body)),
      "content-disposition": `attachment; filename="${payload.filename}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-findings": String(payload.findings),
    };
    if (origin) {
      headers["access-control-allow-origin"] = origin;
      headers["vary"] = "Origin";
      headers["access-control-expose-headers"] = "content-disposition, x-findings";
    }
    response.writeHead(200, headers);
    response.end(payload.body);
  }

  function parseTaskListQuery(
    searchParams: URLSearchParams,
  ): TaskListQuery {
    const rawLimit = searchParams.get("limit");
    const limit =
      rawLimit === null || rawLimit.trim() === ""
        ? TASKS_LIST_DEFAULT_LIMIT
        : Number(rawLimit.trim());
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > TASKS_LIST_MAX_LIMIT
    ) {
      throw new HttpRequestError(400, "invalid_limit");
    }
    const rawOffset = searchParams.get("offset");
    const offset =
      rawOffset === null || rawOffset.trim() === ""
        ? 0
        : Number(rawOffset.trim());
    if (!Number.isInteger(offset) || offset < 0) {
      throw new HttpRequestError(400, "invalid_offset");
    }
    const statuses = [
      ...new Set(
        searchParams
          .getAll("status")
          .flatMap((value) => value.split(","))
          .map((value) => value.trim())
          .filter(Boolean),
      ),
    ];
    if (
      statuses.some(
        (status) => !(TASK_STATUSES as readonly string[]).includes(status),
      )
    ) {
      throw new HttpRequestError(400, "invalid_status");
    }
    return {
      ...(statuses.length === 0 ? {} : { statuses }),
      limit,
      offset,
    };
  }

  async function handleTasksList(
    searchParams: URLSearchParams,
    response: ServerResponse,
    origin: string | undefined,
  ): Promise<void> {
    if (!runtime?.listTasks) {
      sendError(response, 404, "not_found", origin);
      return;
    }
    let query: TaskListQuery;
    try {
      query = parseTaskListQuery(searchParams);
    } catch (error) {
      if (error instanceof HttpRequestError) {
        sendError(response, error.status, error.reason, origin);
        return;
      }
      throw error;
    }
    const result = await runtime.listTasks(query);
    sendJson(response, 200, result, origin);
  }

  async function handleTaskDetail(
    taskId: string,
    response: ServerResponse,
    origin: string | undefined,
  ): Promise<void> {
    if (!runtime?.getTaskDetail) {
      sendError(response, 404, "not_found", origin);
      return;
    }
    if (taskId.length === 0 || taskId.length > 200) {
      sendError(response, 404, "not_found", origin);
      return;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(taskId);
    } catch {
      sendError(response, 404, "not_found", origin);
      return;
    }
    const detail = await runtime.getTaskDetail(decoded);
    if (!detail) {
      sendError(response, 404, "not_found", origin);
      return;
    }
    sendJson(response, 200, detail, origin);
  }

  async function handleManualTask(
    request: IncomingMessage,
    response: ServerResponse,
    origin: string | undefined,
    actor: string,
  ): Promise<void> {
    if (!runtime?.enqueueManualTask) {
      sendError(response, 404, "not_found", origin);
      return;
    }
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      if (error instanceof HttpRequestError) {
        sendError(response, error.status, error.reason, origin);
        return;
      }
      throw error;
    }

    // 网页端的手动触发表单使用 type / subjectNumber，这里一并接受。
    const taskType =
      body.taskType ??
      (body.type === "issue"
        ? "issue_analysis"
        : body.type === "pr"
          ? "pr_review"
          : undefined);
    if (taskType !== "issue_analysis" && taskType !== "pr_review") {
      sendError(response, 400, "invalid_task_type", origin);
      return;
    }
    const repositoryFullName =
      typeof body.repositoryFullName === "string"
        ? body.repositoryFullName.trim()
        : undefined;
    const repositoryId =
      typeof body.repositoryId === "string" ? body.repositoryId.trim() : undefined;
    if (!repositoryFullName && !repositoryId) {
      sendError(response, 400, "repository_required", origin);
      return;
    }
    const number = body.number ?? body.subjectNumber;
    if (
      typeof number !== "number" ||
      !Number.isInteger(number) ||
      number <= 0
    ) {
      sendError(response, 400, "invalid_number", origin);
      return;
    }

    try {
      const result = await runtime.enqueueManualTask(
        {
          taskType,
          number,
          ...(repositoryFullName === undefined ? {} : { repositoryFullName }),
          ...(repositoryId === undefined ? {} : { repositoryId }),
        },
        actor,
      );
      sendJson(
        response,
        200,
        {
          status: "ok",
          task: result,
          taskId: result.id,
          outcome: result.outcome,
          taskStatus: result.status,
        },
        origin,
      );
    } catch (error) {
      if (error instanceof LocalTaskRequestError) {
        sendError(response, error.status, error.message, origin);
        return;
      }
      throw error;
    }
  }

  async function handleIntegrationStatus(
    response: ServerResponse,
    origin: string | undefined,
  ): Promise<void> {
    if (!runtime?.integrationsStatus) {
      sendError(response, 404, "not_found", origin);
      return;
    }
    sendJson(response, 200, await runtime.integrationsStatus(), origin);
  }

  /** 读取 JSON 请求体；失败时自己写响应并返回 null。 */
  async function readBodyOrRespond(
    request: IncomingMessage,
    response: ServerResponse,
    origin: string | undefined,
    limit = REQUEST_BODY_MAX_BYTES,
  ): Promise<Record<string, unknown> | null> {
    try {
      return await readJsonBody(request, limit);
    } catch (error) {
      if (error instanceof HttpRequestError) {
        sendError(response, error.status, error.reason, origin);
        return null;
      }
      throw error;
    }
  }

  /** 执行业务并把 LocalApiError 统一映射为错误响应。 */
  async function respondWithApi(
    response: ServerResponse,
    origin: string | undefined,
    run: () => Promise<unknown>,
  ): Promise<void> {
    try {
      sendJson(response, 200, await run(), origin);
    } catch (error) {
      if (error instanceof LocalApiError) {
        sendError(response, error.status, error.reason, origin, error.detail);
        return;
      }
      if (error instanceof LocalTaskRequestError) {
        sendError(response, error.status, error.message, origin);
        return;
      }
      throw error;
    }
  }

  async function handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    // Host 校验必须在最前面：OPTIONS 与所有 GET 都一样。
    if (!allowedHost(request.headers.host)) {
      sendError(response, 403, "forbidden_host", undefined);
      return;
    }

    const origin = allowedOrigin(request.headers.origin);

    if (request.method === "OPTIONS") {
      if (!origin) {
        sendError(response, 403, "cors_forbidden", undefined);
        return;
      }
      response.writeHead(204, {
        "access-control-allow-origin": origin,
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
        vary: "Origin",
      });
      response.end();
      return;
    }

    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    // 与服务器端同名指标：请求总数、5xx 与耗时，供「运维」页展示。
    const requestStartedAt = performance.now();
    response.once("finish", () => {
      metrics.increment("http.requests");
      if (response.statusCode >= 500) metrics.increment("http.errors_5xx");
      metrics.recordDuration("http.request_ms", performance.now() - requestStartedAt);
    });

    // 健康探针不返回敏感数据，允许免鉴权（Rust 仍会校验 pid/version）；
    // GitHub 登录的两个接口本来就是用来换取身份的。
    const isPublic =
      pathname === "/health/live" ||
      (request.method === "POST" && PUBLIC_LOGIN_PATHS.has(pathname));
    const account = isPublic ? LOCAL_ACCOUNT : await authenticate(request);
    if (!account) {
      sendError(response, 401, "unauthorized", origin);
      return;
    }
    if (!isPublic && !roleAllows(account, request.method ?? "GET", pathname)) {
      sendError(response, 403, "forbidden", origin);
      return;
    }
    // 备份含账号凭据哈希与审计日志，列表与下载同样仅管理员可用。
    if (
      (pathname === "/backup" || pathname.startsWith("/backup/")) &&
      !account.isAdmin
    ) {
      sendError(response, 403, "forbidden", origin);
      return;
    }
    // 审计日志只对管理员开放（与服务器端 GET /audit 一致）。
    if (pathname === "/audit" && !account.isAdmin) {
      sendError(response, 403, "forbidden", origin);
      return;
    }
    // 运行时指标与告警同样只对管理员开放（与服务器端 /metrics、/alerts 一致）。
    if (
      (pathname === "/metrics" || pathname === "/alerts") &&
      !account.isAdmin
    ) {
      sendError(response, 403, "forbidden", origin);
      return;
    }

    if (
      pathname === "/repo-rules" || pathname.startsWith("/repo-rules/") ||
      (request.method === "PUT" && /^\/repositories\/[^/]+\/settings$/.test(pathname))
    ) {
      if (!account.isAdmin || account.isReadOnly) {
        sendError(response, 403, "forbidden", origin);
        return;
      }
      const reviewRules = runtime?.reviewRules;
      if (!reviewRules) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      const method = request.method ?? "GET";
      const limit = pathname === "/repo-rules/global" && method === "PUT"
        ? RULES_BODY_MAX_BYTES : REQUEST_BODY_MAX_BYTES;
      const body = method === "PUT" || method === "POST"
        ? await readBodyOrRespond(request, response, origin, limit) : {};
      if (!body) return;
      await respondWithApi(response, origin, () =>
        reviewRules({ method, url, actor: account.login, body }),
      );
      return;
    }

    // 自动化与工作台由 packages 里的 HTTP 处理器接管；身份只来自上面的登录结果。
    if (isDelegatedPath(pathname)) {
      const handler = pathname.startsWith("/api/automation")
        ? runtime?.handleAutomation
        : runtime?.handleWorkbench;
      if (!handler) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      if (origin) {
        response.setHeader("access-control-allow-origin", origin);
        response.setHeader("vary", "Origin");
      }
      if (!(await handler(request, response, account)))
        sendError(response, 404, "not_found", origin);
      return;
    }

    if (request.method === "POST") {
      if (pathname === "/tasks/manual") {
        await handleManualTask(request, response, origin, account.login);
        return;
      }
      const bodyActions: Record<
        string,
        ((body: Record<string, unknown>, actor: string) => Promise<unknown>) | undefined
      > = {
        "/tasks/cancel": runtime?.cancelTasks,
        "/tasks/rerun": runtime?.rerunTasks,
        "/results/delete": runtime?.deleteResults,
        // 与服务器模式同路径：结果页的「撤回」按钮在单机模式下也走这里。
        "/repos/revoke": runtime?.revokeSubject,
      };
      if (pathname in bodyActions) {
        const action = bodyActions[pathname];
        if (!action) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () => action(body, account.login));
        return;
      }
      if (pathname === "/scans/run") {
        const triggerScan = runtime?.triggerScan;
        if (!triggerScan) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        await respondWithApi(response, origin, () => triggerScan(account.login));
        return;
      }
      if (pathname === "/app-bundles/rollback") {
        const rollback = runtime?.rollbackAppBundle;
        if (!rollback) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        if (body.confirm !== "ROLLBACK") {
          sendError(response, 400, "confirmation_required", origin);
          return;
        }
        const version = typeof body.version === "string" ? body.version : "";
        await respondWithApi(response, origin, async () => ({
          bundle: await rollback(version),
          restartRequired: true,
        }));
        return;
      }
      if (pathname === "/app-update/download") {
        const download = runtime?.downloadAppUpdate;
        if (!download) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        const version = typeof body.version === "string" ? body.version : "";
        await respondWithApi(response, origin, () =>
          download(version, body.prerelease === true),
        );
        return;
      }
      if (pathname === "/app-update/manifest/download") {
        const download = runtime?.downloadManifestUpdate;
        if (!download) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        const version = typeof body.version === "string" ? body.version : "";
        await respondWithApi(response, origin, () => download(version));
        return;
      }
      if (pathname === "/repositories") {
        const addRepository = runtime?.addRepository;
        if (!addRepository) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          addRepository(body, account.login),
        );
        return;
      }
      if (pathname === "/providers") {
        const saveProvider = runtime?.saveProvider;
        if (!saveProvider) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          saveProvider(body, account.login),
        );
        return;
      }
      if (pathname === "/providers/delete") {
        const deleteProvider = runtime?.deleteProvider;
        if (!deleteProvider) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          deleteProvider(body, account.login),
        );
        return;
      }
      // 模型页与安装向导共用 `/setup/*` 协议：本地服务必须实现，否则前端
      // 「获取模型列表」「添加模型」会收到 404 not_found（模型本身可以正常调用）。
      if (pathname === "/setup/models") {
        const probeModels = runtime?.probeProviderModels;
        if (!probeModels) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () => probeModels(body));
        return;
      }
      if (pathname === "/setup/provider") {
        // 与服务器模式一致：保存账户等价于 POST /providers。
        const saveProvider = runtime?.saveProvider;
        if (!saveProvider) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          saveProvider(body, account.login),
        );
        return;
      }
      if (pathname === "/backup") {
        const createBackup = runtime?.createBackup;
        if (!createBackup) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        await respondWithApi(response, origin, async () => {
          const backup = (await createBackup(account.login)) as {
            name?: string;
            size?: number;
            createdAt?: string;
          };
          // 平铺 file/size/createdAt 便于脚本消费，backup 保留给 WebUI。
          return {
            status: "ok",
            file: backup.name,
            size: backup.size,
            createdAt: backup.createdAt,
            backup,
          };
        });
        return;
      }
      if (pathname === "/backup/import") {
        const importBackup = runtime?.importBackup;
        if (!importBackup) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        let body: Buffer;
        try {
          body = await readBinaryBody(request, BACKUP_UPLOAD_MAX_BYTES);
        } catch (error) {
          if (error instanceof HttpRequestError) {
            sendError(response, error.status, error.reason, origin);
            return;
          }
          throw error;
        }
        const contentType = request.headers["content-type"];
        await respondWithApi(response, origin, () =>
          importBackup({
            contentType: typeof contentType === "string" ? contentType : "",
            body,
            actor: account.login,
          }),
        );
        return;
      }
      if (pathname === "/integrations/github") {
        const saveGithubPat = runtime?.saveGithubPat;
        if (!saveGithubPat) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, async () => {
          await saveGithubPat(body, account.login);
          return { status: "ok", configured: true };
        });
        return;
      }
      if (pathname === "/auth/logout") {
        const token = bearerToken(request);
        if (token !== null) await runtime?.logoutSession?.(token);
        sendNoContent(response, origin);
        return;
      }
      if (pathname === "/auth/github/device") {
        const startGithubLogin = runtime?.startGithubLogin;
        if (!startGithubLogin) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        await respondWithApi(response, origin, () => startGithubLogin());
        return;
      }
      if (pathname === "/auth/github/poll") {
        const pollGithubLogin = runtime?.pollGithubLogin;
        if (!pollGithubLogin) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () => pollGithubLogin(body));
        return;
      }
      if (pathname === "/users/update" || pathname === "/users/delete") {
        const handler =
          pathname === "/users/update" ? runtime?.updateUser : runtime?.deleteUser;
        if (!handler) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () => handler(body));
        return;
      }
      if (pathname === "/bot/enable") {
        const setBotEnabled = runtime?.setBotEnabled;
        if (!setBotEnabled) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          setBotEnabled(body, account.login),
        );
        return;
      }
      sendError(response, 404, "not_found", origin);
      return;
    }

    if (request.method === "PUT") {
      if (pathname === "/capabilities") {
        const setAgentTeamEnabled = runtime?.setAgentTeamEnabled;
        if (!setAgentTeamEnabled) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          setAgentTeamEnabled(body.enabled === true, account.login),
        );
        return;
      }
      if (pathname.startsWith("/users/")) {
        const updateUser = runtime?.updateUser;
        if (!updateUser) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        let login = "";
        try {
          login = decodeURIComponent(pathname.slice("/users/".length)).trim();
        } catch {
          sendError(response, 400, "invalid_login", origin);
          return;
        }
        if (!login) {
          sendError(response, 400, "login_required", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          updateUser({ ...body, login }),
        );
        return;
      }
      if (pathname === "/label-rules") {
        const saveLabelRule = runtime?.saveLabelRule;
        if (!saveLabelRule) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          saveLabelRule(body, account.login),
        );
        return;
      }
      if (pathname === "/settings") {
        const saveSetting = runtime?.saveSetting;
        if (!saveSetting) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          saveSetting(body, account.login),
        );
        return;
      }
      if (pathname === "/scans/config") {
        const updateScansConfig = runtime?.updateScansConfig;
        if (!updateScansConfig) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          updateScansConfig(body, account.login),
        );
        return;
      }
      if (pathname === "/bot/config") {
        const saveBotConfig = runtime?.saveBotConfig;
        if (!saveBotConfig) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          saveBotConfig(body, account.login),
        );
        return;
      }
      sendError(response, 404, "not_found", origin);
      return;
    }

    if (request.method === "PATCH") {
      if (pathname.startsWith("/repositories/")) {
        const rawId = pathname.slice("/repositories/".length);
        if (rawId.length === 0 || rawId.includes("/")) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        let repositoryId: string;
        try {
          repositoryId = decodeURIComponent(rawId);
        } catch {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const setRepositoryEnabled = runtime?.setRepositoryEnabled;
        if (!setRepositoryEnabled) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        const body = await readBodyOrRespond(request, response, origin);
        if (!body) return;
        await respondWithApi(response, origin, () =>
          setRepositoryEnabled(repositoryId, body, account.login),
        );
        return;
      }
      sendError(response, 404, "not_found", origin);
      return;
    }

    if (request.method === "DELETE") {
      if (pathname.startsWith("/label-rules/")) {
        const deleteLabelRule = runtime?.deleteLabelRule;
        if (!deleteLabelRule) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        let key: string;
        try {
          key = decodeURIComponent(pathname.slice("/label-rules/".length));
        } catch {
          sendError(response, 400, "invalid_rule_key", origin);
          return;
        }
        await respondWithApi(response, origin, () =>
          deleteLabelRule(key, account.login),
        );
        return;
      }
      // 删除本机备份：DELETE /backup/<name>。
      if (pathname.startsWith("/backup/")) {
        const raw = pathname.slice("/backup/".length);
        if (raw.length === 0 || raw.includes("/")) {
          sendError(response, 400, "invalid_backup_name", origin);
          return;
        }
        let name: string;
        try {
          name = decodeURIComponent(raw);
        } catch {
          sendError(response, 400, "invalid_backup_name", origin);
          return;
        }
        const deleteBackup = runtime?.deleteBackup;
        if (!deleteBackup) {
          sendError(response, 404, "not_found", origin);
          return;
        }
        await respondWithApi(response, origin, () =>
          deleteBackup(name, account.login),
        );
        return;
      }
      sendError(response, 404, "not_found", origin);
      return;
    }

    if (request.method !== "GET") {
      sendError(response, 404, "not_found", origin);
      return;
    }

    if (pathname === "/audit") {
      const listAuditLogs = runtime?.listAuditLogs;
      if (!listAuditLogs) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () =>
        listAuditLogs(url.searchParams),
      );
      return;
    }

    if (pathname === "/backup") {
      const listBackups = runtime?.listBackups;
      if (!listBackups) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, async () => ({
        items: await listBackups(),
      }));
      return;
    }

    if (pathname.startsWith("/backup/") && pathname.endsWith("/download")) {
      const getBackupFile = runtime?.getBackupFile;
      if (!getBackupFile) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      const rawName = pathname.slice("/backup/".length, -"/download".length);
      if (rawName.length === 0) {
        sendError(response, 400, "invalid_backup_name", origin);
        return;
      }
      let name: string;
      try {
        name = decodeURIComponent(rawName);
      } catch {
        sendError(response, 400, "invalid_backup_name", origin);
        return;
      }
      try {
        await sendDownload(response, origin, getBackupFile(name));
      } catch (error) {
        if (error instanceof LocalApiError) {
          sendError(response, error.status, error.reason, origin, error.detail);
          return;
        }
        throw error;
      }
      return;
    }

    if (pathname === "/exports/results") {
      const exportSarif = runtime?.exportSarif;
      if (!exportSarif) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      try {
        sendSarif(response, origin, await exportSarif(url.searchParams));
      } catch (error) {
        if (error instanceof LocalApiError) {
          sendError(response, error.status, error.reason, origin, error.detail);
          return;
        }
        throw error;
      }
      return;
    }

    // 按主体导出：/results/pr/12/sarif（必须排在通用 /results/ 之前）。
    if (pathname.startsWith("/results/") && pathname.endsWith("/sarif")) {
      const parts = pathname
        .slice("/results/".length, -"/sarif".length)
        .split("/")
        .filter(Boolean);
      const [type, number] = parts;
      if (parts.length !== 2 || type === undefined || number === undefined) {
        sendError(response, 400, "invalid result path", origin);
        return;
      }
      const exportSubjectSarif = runtime?.exportSubjectSarif;
      if (!exportSubjectSarif) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      try {
        sendSarif(
          response,
          origin,
          await exportSubjectSarif(type, number, {
            repository: url.searchParams.get("repository"),
            revision: url.searchParams.get("revision"),
          }),
        );
      } catch (error) {
        if (error instanceof LocalApiError) {
          sendError(response, error.status, error.reason, origin, error.detail);
          return;
        }
        throw error;
      }
      return;
    }

    if (pathname === "/results") {
      const listResults = runtime?.listResults;
      if (!listResults) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () =>
        listResults(url.searchParams),
      );
      return;
    }

    if (pathname.startsWith("/results/")) {
      const parts = pathname
        .slice("/results/".length)
        .split("/")
        .filter(Boolean);
      const [type, number] = parts;
      if (parts.length !== 2 || type === undefined || number === undefined) {
        sendError(response, 400, "invalid result path", origin);
        return;
      }
      const listSubjectResults = runtime?.listSubjectResults;
      if (!listSubjectResults) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () =>
        listSubjectResults(type, number),
      );
      return;
    }

    if (pathname === "/repositories/available") {
      const listAvailable = runtime?.listAvailableRepositories;
      if (!listAvailable) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => listAvailable());
      return;
    }

    if (pathname === "/repositories/issues") {
      const listRepoSubjects = runtime?.listRepoSubjects;
      if (!listRepoSubjects) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      const limit = Number(url.searchParams.get("limit") ?? 20);
      await respondWithApi(response, origin, () =>
        listRepoSubjects(
          url.searchParams.get("fullName") ?? "",
          url.searchParams.get("type") === "pr" ? "pr" : "issue",
          Number.isFinite(limit) ? limit : 20,
        ),
      );
      return;
    }

    if (pathname === "/repositories") {
      const listRepositories = runtime?.listRepositories;
      if (!listRepositories) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => listRepositories());
      return;
    }

    if (pathname === "/label-rules") {
      const listLabelRules = runtime?.listLabelRules;
      if (!listLabelRules) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => listLabelRules());
      return;
    }

    if (pathname === "/providers") {
      const listProviders = runtime?.listProviders;
      if (!listProviders) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => listProviders());
      return;
    }

    if (pathname === "/scans/config") {
      const getScansConfig = runtime?.getScansConfig;
      if (!getScansConfig) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => getScansConfig());
      return;
    }

    if (pathname === "/scans/runs") {
      const listScanRuns = runtime?.listScanRuns;
      if (!listScanRuns) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () =>
        listScanRuns(url.searchParams),
      );
      return;
    }

    if (pathname === "/bot/status") {
      const getBotStatus = runtime?.getBotStatus;
      if (!getBotStatus) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => getBotStatus());
      return;
    }

    if (pathname === "/bot/config") {
      const getBotConfig = runtime?.getBotConfig;
      if (!getBotConfig) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => getBotConfig());
      return;
    }

    if (pathname === "/app-bundles") {
      const list = runtime?.listAppBundles;
      if (!list) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, async () => list());
      return;
    }

    if (pathname === "/app-update/check") {
      const check = runtime?.checkAppUpdate;
      if (!check) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () =>
        check(
          url.searchParams.get("current") ?? "",
          url.searchParams.get("prerelease") === "true",
        ),
      );
      return;
    }

    if (pathname === "/app-update/progress") {
      const progress = runtime?.appUpdateProgress;
      if (!progress) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      sendJson(response, 200, progress(), origin);
      return;
    }

    if (pathname === "/app-update/manifest") {
      const check = runtime?.checkManifestUpdate;
      if (!check) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () =>
        check(url.searchParams.get("current") ?? ""),
      );
      return;
    }

    if (pathname === "/settings") {
      const listSettings = runtime?.listSettings;
      if (!listSettings) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => listSettings());
      return;
    }

    if (pathname === "/logs") {
      const listLogs = runtime?.listLogs;
      if (!listLogs) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => listLogs(url.searchParams));
      return;
    }

    if (pathname === "/auth/me") {
      sendJson(response, 200, account, origin);
      return;
    }

    if (pathname === "/users") {
      const listUsers = runtime?.listUsers;
      if (!listUsers) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => listUsers());
      return;
    }

    if (pathname === "/capabilities") {
      const getCapabilities = runtime?.getCapabilities;
      if (!getCapabilities) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => getCapabilities());
      return;
    }

    if (pathname === "/metrics") {
      const getMetrics = runtime?.getMetrics;
      if (!getMetrics) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => getMetrics());
      return;
    }

    if (pathname === "/alerts") {
      const getAlerts = runtime?.getAlerts;
      if (!getAlerts) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      await respondWithApi(response, origin, () => getAlerts());
      return;
    }

    if (pathname === "/integrations/status") {
      await handleIntegrationStatus(response, origin);
      return;
    }

    if (pathname === "/tasks") {
      await handleTasksList(url.searchParams, response, origin);
      return;
    }

    if (pathname.startsWith("/tasks/")) {
      await handleTaskDetail(pathname.slice("/tasks/".length), response, origin);
      return;
    }

    if (pathname === "/health/live") {
      const body: HealthLiveBody = {
        ok: true,
        runtime: "local",
        version: LOCAL_SERVER_VERSION,
        pid: process.pid,
        uptimeMs: Math.max(0, Date.now() - createdAt),
      };
      sendJson(response, 200, body, origin);
      return;
    }

    if (pathname === "/health/ready") {
      if (runtime) {
        sendJson(
          response,
          200,
          {
            ok: true,
            checks: {
              dataDir: true,
              database: runtime.status().database.ready,
            },
          },
          origin,
        );
      } else {
        sendJson(
          response,
          200,
          { ok: true, checks: { dataDir: true } },
          origin,
        );
      }
      return;
    }

    if (pathname === "/runtime/status") {
      if (!runtime) {
        sendError(response, 404, "not_found", origin);
        return;
      }
      sendJson(response, 200, runtime.status(), origin);
      return;
    }

    if (pathname === "/events/poll") {
      await handleEventsPoll(url.searchParams, response, origin);
      return;
    }

    if (pathname === "/") {
      sendJson(
        response,
        200,
        {
          name: "AperturePrism local server",
          apiBase: `http://127.0.0.1:${actualPort}`,
        },
        origin,
      );
      return;
    }

    sendError(response, 404, "not_found", origin);
  }

  function listen(srv: Server, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        srv.off("listening", onListening);
        reject(error);
      };
      const onListening = (): void => {
        srv.off("error", onError);
        resolve();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(port, options.host);
    });
  }

  async function start(): Promise<LocalServerStartResult> {
    if (server) return { port: actualPort };

    let lastError: unknown;
    for (let offset = 0; offset < MAX_PORT_ATTEMPTS; offset += 1) {
      const candidate = options.port + offset;
      if (candidate > 65535) break;

      const srv = createServer((request, response) => {
        void handleRequest(request, response).catch((error: unknown) => {
          if (!response.headersSent) {
            sendError(response, 500, "internal_error", undefined);
          } else {
            response.destroy(error instanceof Error ? error : undefined);
          }
        });
      });
      try {
        await listen(srv, candidate);
      } catch (error) {
        lastError = error;
        continue;
      }

      const address = srv.address();
      actualPort =
        typeof address === "object" && address !== null
          ? address.port
          : candidate;
      server = srv;
      console.log(`READY ${actualPort}`);
      return { port: actualPort };
    }

    const reason = lastError instanceof Error ? `: ${lastError.message}` : "";
    throw new Error(
      `unable to bind local server on ${options.host} ports ${options.port}..${options.port + MAX_PORT_ATTEMPTS - 1}${reason}`,
    );
  }

  async function close(): Promise<void> {
    const srv = server;
    if (!srv) return;
    server = null;
    srv.closeIdleConnections();
    await new Promise<void>((resolve, reject) => {
      srv.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  return { start, close };
}
