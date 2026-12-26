/**
 * 本地单机运行时：SQLite 任务库 + analysis/scan/index 三个定时 worker。
 *
 * 业务 handler 全部由调用方注入；没有注入的 worker 标记为 disabled，
 * 不启动定时器，也不会伪造任何执行结果。
 */
import { mkdirSync } from "node:fs";
import { handleReviewRules, type ReviewRulesRequest } from "./review-rules.js";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  createSqliteDatabase,
  type SqliteDatabase,
} from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import {
  createSqliteTaskStore,
  type ClaimedTask,
  type ListEventsInput,
  type ListEventsResult,
  type SqliteTaskStore,
} from "@apertureprism/database/sqlite/task-store";
import {
  DEFAULT_WORKER_INTERVALS,
  type WorkerIntervals,
  type WorkerName,
} from "./config.js";
import { cancelTasks, rerunTasks, deleteResults } from "./task-actions-api.js";
import { revokeSubject } from "./revoke-api.js";
import { sqliteMigrations } from "./migrations.generated.js";
import {
  enqueueManualTask,
  listRepoSubjects,
  listAvailableRepositories,
  getTaskDetail,
  integrationStatus,
  listTasks,
  type ManualTaskInput,
  type ManualTaskResult,
  type TaskListQuery,
} from "./tasks-api.js";
import type { IntegrationStatus } from "./model-runtime.js";
import { saveGithubPat as writeGithubPat } from "./model-runtime.js";
import {
  listResults,
  listSubjectResults,
} from "./results-api.js";
import {
  addRepository,
  listRepositoriesOverview,
  setRepositoryEnabled,
} from "./repositories-api.js";
import {
  deleteLabelRule,
  listLabelRules,
  saveLabelRule,
} from "./labels-api.js";
import {
  deleteProvider,
  listProviders,
  probeProviderModels,
  saveProvider,
} from "./providers-api.js";
import {
  getScansConfig,
  listScanRuns,
  updateScansConfig,
} from "./scans-api.js";
import { requestForcedScan } from "./scan-handler.js";
import { listLogs } from "./logs-api.js";
import {
  checkAppUpdate,
  checkManifestUpdate,
  downloadAppUpdate,
  downloadManifestUpdate,
  getDownloadProgress,
  type DownloadProgress,
  DEFAULT_MANIFEST_URL,
  type AppUpdateCheck,
  type ManifestUpdateCheck,
} from "./app-update.js";
import {
  appliedMigrations,
  listBundles,
  selectBundle,
  type BundleContext,
  type BundleInfo,
} from "./app-bundles.js";
import { listAuditLogs, recordAudit } from "./audit-api.js";
import {
  readCapabilities,
  saveAgentTeamEnabled,
} from "./capabilities-api.js";
import { readAlerts, readMetrics } from "./metrics-api.js";
import {
  createBackup,
  deleteBackup,
  importBackup,
  listBackups,
  resolveBackupFile,
  type BackupContext,
} from "./backup-api.js";
import {
  exportSarif,
  exportSubjectSarif,
  parseSarifQuery,
} from "./exports-api.js";
import { createAccountService, type AccountService, type LocalAccount } from "./accounts.js";
import {
  listSettings,
  saveSetting as writeSetting,
} from "./settings-api.js";
import { createLocalBotRuntime, type LocalBotRuntime } from "./bot-runtime.js";
import type { BotSocketFactory } from "./bot-protocol.js";
import {
  createLocalAutomationServices,
  type LocalAutomationServices,
} from "./automation-api.js";

export const WORKER_NAMES: readonly WorkerName[] = [
  "analysis",
  "scan",
  "index",
];

const ANALYSIS_WORKER_ID = "analysis";
const DEFAULT_LEASE_MS = 300_000;
const DEFAULT_HEARTBEAT_MS = 20_000;
const DEFAULT_RETRY_BACKOFF_MS = 30_000;

/** 模型网关连不上/超时/5xx/限流：属于瞬时故障，连接恢复前一直重试。 */
const MODEL_CONNECTIVITY_ERROR_CATEGORIES: ReadonlySet<string> = new Set([
  "model_connection_failed",
  "model_timeout",
  "model_server_error",
  "model_rate_limited",
]);

const MODEL_RETRY_BACKOFF_BASE_MS = 30_000;
const MODEL_RETRY_BACKOFF_MAX_MS = 600_000;

export function isModelConnectivityError(category: string): boolean {
  return MODEL_CONNECTIVITY_ERROR_CATEGORIES.has(category);
}

/** 连接类故障的退避：30s 起翻倍，封顶 10 分钟，避免恢复期间打爆网关。 */
export function modelRetryBackoffMs(attemptCount: number): number {
  const exponent = Math.min(Math.max(attemptCount - 1, 0), 5);
  return Math.min(
    MODEL_RETRY_BACKOFF_BASE_MS * 2 ** exponent,
    MODEL_RETRY_BACKOFF_MAX_MS,
  );
}

export type AnalysisOutcome =
  | { outcome: "completed" }
  | { outcome: "failed"; errorCategory: string; errorMessage?: string };

export interface RuntimeHandlers {
  analysis?: (
    task: ClaimedTask,
    signal: AbortSignal,
  ) => Promise<AnalysisOutcome>;
  scan?: (signal: AbortSignal) => Promise<void>;
  index?: (signal: AbortSignal) => Promise<void>;
}

export interface RuntimeLogger {
  info(message: string, details?: Record<string, unknown>): void;
  error(message: string, details?: Record<string, unknown>): void;
}

/** 注入给 handler 工厂的数据库能力，避免 handler 自己打开第二个连接。 */
export interface RuntimeHandlerDeps {
  db: SqliteDatabase;
  store: SqliteTaskStore;
}

export type RuntimeHandlersFactory = (deps: RuntimeHandlerDeps) => RuntimeHandlers;

export interface LocalRuntimeOptions {
  dataDir: string;
  intervals?: Partial<WorkerIntervals>;
  handlers?: RuntimeHandlers | RuntimeHandlersFactory;
  logger?: RuntimeLogger;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /** 服务包版本与壳版本；缺省读 AP_BUNDLE_VERSION / AP_SHELL_VERSION（由 Rust 传入）。 */
  bundleVersion?: string;
  shellVersion?: string;
  leaseMs?: number;
  heartbeatMs?: number;
  /** 机器人连接的测试注入（真实运行使用默认 WebSocket / fetch）。 */
  bot?: {
    socketFactory?: BotSocketFactory;
    reconnectBaseMs?: number;
    reconnectMaxMs?: number;
  };
}

export interface WorkerStatus {
  enabled: boolean;
  intervalMs: number;
  running: boolean;
  runs: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  /** 最近一次运行结束时间（ISO）；等价于 lastFinishedAt，供 APP 直接消费。 */
  lastRunAt: string | null;
  lastError: string | null;
}

export interface RuntimeStatus {
  startedAt: string | null;
  database: { file: string; ready: boolean };
  workers: Record<WorkerName, WorkerStatus>;
}

export interface LocalRuntime {
  /** Android 服务包回滚：已存档的服务包及其与当前数据库的兼容性。 */
  listAppBundles(): { currentVersion: string; shellVersion: string; bundles: BundleInfo[] };
  /** 选定要回滚到的服务包（只接受兼容的）；调用方随后让原生壳重启本地服务。 */
  rollbackAppBundle(version: string): BundleInfo;
  /** APP 自身更新：检查 GitHub Release 与下载 APK（Android）。 */
  checkAppUpdate(current: string, includePrerelease: boolean): Promise<AppUpdateCheck>;
  downloadAppUpdate(
    version: string,
    includePrerelease: boolean,
  ): Promise<{ file: string; size: number; sha256: string; version: string }>;
  /** 启动自更新：按发布清单 latest.json 检查（不依赖已登录的服务器）。 */
  checkManifestUpdate(current: string): Promise<ManifestUpdateCheck>;
  downloadManifestUpdate(
    version: string,
  ): Promise<{ file: string; size: number; sha256: string; version: string }>;
  appUpdateProgress(): DownloadProgress;
  start(): void;
  close(): Promise<void>;
  status(): RuntimeStatus;
  listEvents(input?: ListEventsInput): Promise<ListEventsResult>;
  runWorkerOnce(name: WorkerName): Promise<boolean>;
  /** HTTP 接口使用的任务读写能力。 */
  database(): RuntimeHandlerDeps;
  enqueueManualTask(input: ManualTaskInput, actor?: string): Promise<ManualTaskResult>;
  listAvailableRepositories(): Promise<{ items: { fullName: string }[] }>;
  cancelTasks(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  rerunTasks(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  deleteResults(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  revokeSubject(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  triggerScan(actor?: string): Promise<unknown>;
  listRepoSubjects(fullName: string, type: "issue" | "pr", limit: number): Promise<{ items: { number: number; title: string }[] }>;
  listTasks(
    query: TaskListQuery,
  ): Promise<{ items: unknown[]; nextOffset?: number }>;
  getTaskDetail(taskId: string): Promise<unknown>;
  integrationsStatus(): Promise<IntegrationStatus>;
  saveGithubPat(
    body: Record<string, unknown>,
    actor?: string,
  ): Promise<unknown>;
  listResults(searchParams: URLSearchParams): Promise<unknown>;
  listSubjectResults(type: string, number: string): Promise<unknown>;
  listRepositories(): Promise<unknown>;
  addRepository(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  setRepositoryEnabled(
    repositoryId: string,
    body: Record<string, unknown>,
    actor?: string,
  ): Promise<unknown>;
  listProviders(): Promise<unknown>;
  listLabelRules(): Promise<unknown>;
  saveLabelRule(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  deleteLabelRule(key: string, actor?: string): Promise<unknown>;
  saveProvider(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  deleteProvider(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  probeProviderModels(body: Record<string, unknown>): Promise<unknown>;
  getScansConfig(): Promise<unknown>;
  updateScansConfig(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  listScanRuns(searchParams: URLSearchParams): Promise<unknown>;
  listLogs(searchParams: URLSearchParams): Promise<unknown>;
  listAuditLogs(searchParams: URLSearchParams): Promise<unknown>;
  listSettings(): Promise<unknown>;
  reviewRules(request: ReviewRulesRequest): Promise<unknown>;
  saveSetting(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  startGithubLogin(): Promise<unknown>;
  pollGithubLogin(body: Record<string, unknown>): Promise<unknown>;
  authenticateSession(token: string): Promise<LocalAccount | null>;
  logoutSession(token: string): Promise<void>;
  listUsers(): Promise<unknown>;
  updateUser(body: Record<string, unknown>): Promise<unknown>;
  deleteUser(body: Record<string, unknown>): Promise<unknown>;
  /** Agent 能力目录与专家团队开关（/capabilities）。 */
  getCapabilities(): Promise<unknown>;
  setAgentTeamEnabled(enabled: boolean, actor?: string): Promise<unknown>;
  /** 运行时指标与告警（/metrics、/alerts）。 */
  getMetrics(): Promise<unknown>;
  getAlerts(): Promise<unknown>;
  getBotStatus(): Promise<unknown>;
  getBotConfig(): Promise<unknown>;
  saveBotConfig(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  setBotEnabled(body: Record<string, unknown>, actor?: string): Promise<unknown>;
  /** 数据库快照与恢复（<AP_DATA_DIR>/backups）。 */
  createBackup(actor: string): Promise<unknown>;
  listBackups(): Promise<unknown>;
  getBackupFile(name: string): { path: string; name: string; size: number };
  deleteBackup(name: string, actor: string): Promise<unknown>;
  importBackup(input: {
    contentType: string;
    body: Buffer;
    actor: string;
  }): Promise<unknown>;
  /** SARIF 导出：返回序列化正文与建议文件名。 */
  exportSarif(searchParams: URLSearchParams): Promise<{
    filename: string;
    findings: number;
    body: string;
  }>;
  /** 按主体（PR）导出 SARIF；Issue 结果没有行号，返回 400。 */
  exportSubjectSarif(
    type: string,
    number: string,
    scope?: { repository?: string | null; revision?: string | null },
  ): Promise<{
    filename: string;
    findings: number;
    body: string;
  }>;
  /** 审查自动化：数据在 <dataDir>/automation，动作复用本地任务入队与自动合并。 */
  handleAutomation(
    request: IncomingMessage,
    response: ServerResponse,
    account: LocalAccount,
  ): Promise<boolean>;
  /** 审查工作台：记录在 <dataDir>/workbench，发现读写走 SQLite 审查结果。 */
  handleWorkbench(
    request: IncomingMessage,
    response: ServerResponse,
    account: LocalAccount,
  ): Promise<boolean>;
}

interface WorkerState {
  enabled: boolean;
  intervalMs: number;
  running: boolean;
  runs: number;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  timer: NodeJS.Timeout | null;
}

const defaultLogger: RuntimeLogger = {
  info(message, details) {
    if (details) console.log(message, details);
    else console.log(message);
  },
  error(message, details) {
    if (details) console.error(message, details);
    else console.error(message);
  },
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveInterval(
  name: WorkerName,
  override: number | undefined,
): number {
  const value = override ?? DEFAULT_WORKER_INTERVALS[name];
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`invalid interval for worker ${name}: ${value}`);
  }
  return value;
}

export function createLocalRuntime(options: LocalRuntimeOptions): LocalRuntime {
  const logger = options.logger ?? defaultLogger;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new RangeError(`invalid leaseMs: ${leaseMs}`);
  }
  if (!Number.isSafeInteger(heartbeatMs) || heartbeatMs <= 0) {
    throw new RangeError(`invalid heartbeatMs: ${heartbeatMs}`);
  }

  mkdirSync(options.dataDir, { recursive: true });
  const databaseFile = join(options.dataDir, "app.db");
  const client = createSqliteDatabase(databaseFile);
  try {
    applySqliteMigrations(client.raw, sqliteMigrations);
  } catch (error) {
    client.close();
    throw error;
  }
  const store: SqliteTaskStore = createSqliteTaskStore(client.db);
  const handlers: RuntimeHandlers =
    typeof options.handlers === "function"
      ? options.handlers({ db: client.db, store })
      : (options.handlers ?? {});

  const workers = {
    analysis: createWorkerState(
      "analysis",
      handlers.analysis !== undefined,
      options.intervals?.analysis,
    ),
    scan: createWorkerState(
      "scan",
      handlers.scan !== undefined,
      options.intervals?.scan,
    ),
    index: createWorkerState(
      "index",
      handlers.index !== undefined,
      options.intervals?.index,
    ),
  } satisfies Record<WorkerName, WorkerState>;

  const controller = new AbortController();
  const inflight = new Set<Promise<unknown>>();
  let startedAt: string | null = null;
  let closed = false;
  let databaseReady = true;
  let closePromise: Promise<void> | null = null;

  function createWorkerState(
    name: WorkerName,
    enabled: boolean,
    intervalOverride: number | undefined,
  ): WorkerState {
    return {
      enabled,
      intervalMs: resolveInterval(name, intervalOverride),
      running: false,
      runs: 0,
      lastStartedAt: null,
      lastFinishedAt: null,
      lastRunAt: null,
      lastError: null,
      timer: null,
    };
  }

  async function failTask(
    task: ClaimedTask,
    category: string,
    message: string | undefined,
    backoffMs: number,
  ): Promise<void> {
    const retryUntilRecovered = isModelConnectivityError(category);
    try {
      await store.fail(
        task.id,
        ANALYSIS_WORKER_ID,
        message === undefined ? category : { category, message },
        true,
        retryUntilRecovered ? modelRetryBackoffMs(task.attemptCount) : backoffMs,
        undefined,
        retryUntilRecovered ? { ignoreAttemptLimit: true } : undefined,
      );
      if (retryUntilRecovered) {
        logger.info("[runtime] model connection failed, task will retry", {
          taskId: task.id,
          errorCategory: category,
          attemptNumber: task.attemptCount,
        });
      }
    } catch (error) {
      logger.error("[runtime] failed to record task failure", {
        taskId: task.id,
        error: errorMessage(error),
      });
    }
  }

  async function runAnalysisRound(signal: AbortSignal): Promise<boolean> {
    const state = workers.analysis;
    try {
      await store.reclaimExpired();
    } catch (error) {
      state.lastError = errorMessage(error);
      logger.error("[runtime] reclaimExpired failed", {
        error: state.lastError,
      });
    }

    const task = await store.claimNext(ANALYSIS_WORKER_ID, leaseMs);
    if (!task) return false;

    if (signal.aborted) {
      await failTask(task, "worker_shutdown", undefined, 0);
      return false;
    }

    const handler = handlers.analysis;
    if (!handler) return false;

    const heartbeat = setInterval(() => {
      if (signal.aborted) return;
      void store
        .heartbeat(task.id, ANALYSIS_WORKER_ID, leaseMs)
        .catch((error: unknown) => {
          logger.error("[runtime] task heartbeat failed", {
            taskId: task.id,
            error: errorMessage(error),
          });
        });
    }, heartbeatMs);
    heartbeat.unref();

    try {
      const result = await handler(task, signal);
      if (signal.aborted) {
        await failTask(task, "worker_shutdown", undefined, 0);
      } else if (result.outcome === "completed") {
        await store.complete(task.id, ANALYSIS_WORKER_ID);
      } else {
        await failTask(
          task,
          result.errorCategory,
          result.errorMessage,
          DEFAULT_RETRY_BACKOFF_MS,
        );
        logger.error("[runtime] analysis task failed", {
          taskId: task.id,
          errorCategory: result.errorCategory,
        });
      }
      return true;
    } catch (error) {
      const message = errorMessage(error);
      state.lastError = message;
      logger.error("[runtime] analysis handler crashed", {
        taskId: task.id,
        error: message,
      });
      if (signal.aborted) {
        await failTask(task, "worker_shutdown", undefined, 0);
      } else {
        await failTask(task, "worker_error", message, DEFAULT_RETRY_BACKOFF_MS);
      }
      return true;
    } finally {
      clearInterval(heartbeat);
    }
  }

  function executeRound(name: WorkerName): Promise<boolean> {
    const state = workers[name];
    return (async () => {
      try {
        if (name === "analysis") {
          return await runAnalysisRound(controller.signal);
        }
        const handler = handlers[name];
        if (!handler) return false;
        await handler(controller.signal);
        return true;
      } catch (error) {
        state.lastError = errorMessage(error);
        logger.error(`[runtime] worker ${name} failed`, {
          error: state.lastError,
        });
        return false;
      } finally {
        state.running = false;
        const finishedAt = new Date().toISOString();
        state.lastFinishedAt = finishedAt;
        state.lastRunAt = finishedAt;
      }
    })();
  }

  function runWorkerOnce(name: WorkerName): Promise<boolean> {
    const state = workers[name];
    if (!state.enabled || closed || state.running) {
      return Promise.resolve(false);
    }
    if (name === "analysis" && handlers.analysis === undefined) {
      return Promise.resolve(false);
    }
    if (name !== "analysis" && handlers[name] === undefined) {
      return Promise.resolve(false);
    }

    state.running = true;
    state.runs += 1;
    state.lastStartedAt = new Date().toISOString();
    // 先注册 promise 再执行轮次，避免本轮同步结束时把 inflight 置空。
    const round = Promise.resolve().then(() => executeRound(name));
    inflight.add(round);
    void round.finally(() => {
      inflight.delete(round);
    });
    return round;
  }

  function start(): void {
    if (closed) throw new Error("local runtime is closed");
    if (startedAt !== null) return;
    startedAt = new Date().toISOString();
    void bot.start().catch((error: unknown) => {
      logger.error("[runtime] bot start failed", {
        error: errorMessage(error),
      });
    });
    for (const name of WORKER_NAMES) {
      const state = workers[name];
      if (!state.enabled) continue;
      logger.info(`[runtime] worker ${name} started`, {
        intervalMs: state.intervalMs,
      });
      const timer = setInterval(() => {
        void runWorkerOnce(name);
      }, state.intervalMs);
      timer.unref();
      state.timer = timer;
    }
  }

  async function doClose(): Promise<void> {
    closed = true;
    controller.abort();
    for (const state of Object.values(workers)) {
      if (state.timer) {
        clearInterval(state.timer);
        state.timer = null;
      }
    }
    await Promise.allSettled([...inflight]);
    await bot.close().catch((error: unknown) => {
      logger.error("[runtime] bot close failed", {
        error: errorMessage(error),
      });
    });
    if (databaseReady) {
      client.close();
      databaseReady = false;
    }
  }

  function close(): Promise<void> {
    if (!closePromise) closePromise = doClose();
    return closePromise;
  }

  function status(): RuntimeStatus {
    const snapshot = {} as Record<WorkerName, WorkerStatus>;
    for (const name of WORKER_NAMES) {
      const state = workers[name];
      snapshot[name] = {
        enabled: state.enabled,
        intervalMs: state.intervalMs,
        running: state.running,
        runs: state.runs,
        lastStartedAt: state.lastStartedAt,
        lastFinishedAt: state.lastFinishedAt,
        lastRunAt: state.lastRunAt,
        lastError: state.lastError,
      };
    }
    return {
      startedAt,
      database: { file: databaseFile, ready: databaseReady },
      workers: snapshot,
    };
  }

  const apiOptions = {
    db: client.db,
    store,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  };
  const accounts: AccountService = createAccountService({
    db: client.db,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });

  /** 备份需要的路径与句柄；Windows 恢复时要先释放连接才能替换 app.db。 */
  const backupContext: BackupContext = {
    dataDir: options.dataDir,
    dbPath: databaseFile,
    db: client.db,
    raw: client.raw,
    closeDatabase() {
      if (!databaseReady) return;
      databaseReady = false;
      try {
        client.close();
      } catch {
        // 已关闭：保持幂等，后续由 close() 跳过。
      }
    },
  };

  const bot: LocalBotRuntime = createLocalBotRuntime({
    db: client.db,
    ...(options.env === undefined ? {} : { env: options.env }),
    enqueue: (input) => enqueueManualTask(apiOptions, input),
    logger,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.bot?.socketFactory === undefined
      ? {}
      : { socketFactory: options.bot.socketFactory }),
    ...(options.bot?.reconnectBaseMs === undefined
      ? {}
      : { reconnectBaseMs: options.bot.reconnectBaseMs }),
    ...(options.bot?.reconnectMaxMs === undefined
      ? {}
      : { reconnectMaxMs: options.bot.reconnectMaxMs }),
  });

  const appFetch = (options.fetchImpl ?? fetch) as (
    input: string,
    init?: RequestInit,
  ) => Promise<Response>;
  // 启动自更新只读发布清单：默认指向正式 Release 的 latest.json，
  // 开发/测试可用 AP_UPDATE_MANIFEST_URL 指向自己的清单。
  const updateManifestUrl =
    (options.env ?? process.env).AP_UPDATE_MANIFEST_URL?.trim() || DEFAULT_MANIFEST_URL;
  /** 自动化与工作台惰性初始化：没访问过就不会建立数据目录。 */
  let automationServices: LocalAutomationServices | null = null;
  const getAutomationServices = (): LocalAutomationServices =>
    (automationServices ??= createLocalAutomationServices({
      dataDir: options.dataDir,
      db: client.db,
      enqueueTask: (input, actor) => enqueueManualTask(apiOptions, input, actor),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.fetchImpl === undefined
        ? {}
        : { fetchImpl: options.fetchImpl }),
      onError: (error: unknown) =>
        logger.error("[runtime] workbench request failed", {
          error: errorMessage(error),
        }),
    }));

  const bundleContext = (): BundleContext => ({
    dataDir: options.dataDir,
    currentVersion: options.bundleVersion ?? process.env.AP_BUNDLE_VERSION ?? "",
    shellVersion: options.shellVersion ?? process.env.AP_SHELL_VERSION ?? "0.0.0",
  });

  return {
    listAppBundles() {
      const ctx = bundleContext();
      return {
        currentVersion: ctx.currentVersion,
        shellVersion: ctx.shellVersion,
        bundles: listBundles(ctx, appliedMigrations(client.raw)),
      };
    },
    rollbackAppBundle(version) {
      return selectBundle(bundleContext(), client.raw, version);
    },
    checkAppUpdate(current, includePrerelease) {
      return checkAppUpdate(appFetch, current, includePrerelease);
    },
    downloadAppUpdate(version, includePrerelease) {
      return downloadAppUpdate(appFetch, options.dataDir, version, includePrerelease);
    },
    checkManifestUpdate(current) {
      return checkManifestUpdate(appFetch, updateManifestUrl, current);
    },
    appUpdateProgress() {
      return getDownloadProgress();
    },
    downloadManifestUpdate(version) {
      return downloadManifestUpdate(appFetch, options.dataDir, version, updateManifestUrl);
    },
    start,
    close,
    status,
    listEvents(input) {
      return store.listEvents(input);
    },
    runWorkerOnce,
    database() {
      return { db: client.db, store };
    },
    enqueueManualTask(input, actor) {
      return enqueueManualTask(apiOptions, input, actor);
    },
    listAvailableRepositories() {
      return listAvailableRepositories(apiOptions);
    },
    cancelTasks(body, actor = "local") {
      return cancelTasks(client.db, body, actor);
    },
    rerunTasks(body, actor = "local") {
      return rerunTasks(client.db, body, actor);
    },
    deleteResults(body, actor = "local") {
      return deleteResults(client.db, body, actor);
    },
    revokeSubject(body, actor = "local") {
      return revokeSubject(client.db, body, actor, {
        ...(options.env === undefined ? {} : { env: options.env }),
      });
    },
    async triggerScan(actor = "local") {
      // 立即跑一轮扫描；不等待结果，进度在「扫描」页的运行记录里看。
      requestForcedScan();
      void runWorkerOnce("scan");
      await recordAudit(client.db, { actor, action: "scan.run" });
      return { status: "ok" };
    },
    listRepoSubjects(fullName, type, limit) {
      return listRepoSubjects(apiOptions, fullName, type, limit);
    },
    listTasks(query) {
      return listTasks(client.db, query);
    },
    getTaskDetail(taskId) {
      return getTaskDetail(client.db, taskId);
    },
    integrationsStatus() {
      return integrationStatus(client.db, options.env);
    },
    saveGithubPat(body, actor) {
      return writeGithubPat(
        client.db,
        options.env ?? process.env,
        body.pat,
        actor,
      );
    },
    listResults(searchParams) {
      return listResults(client.db, searchParams);
    },
    listSubjectResults(type, number) {
      return listSubjectResults(client.db, type, number);
    },
    listRepositories() {
      return listRepositoriesOverview(client.db, options.env);
    },
    addRepository(body, actor) {
      return addRepository(client.db, body, actor);
    },
    setRepositoryEnabled(repositoryId, body, actor) {
      return setRepositoryEnabled(client.db, repositoryId, body, actor);
    },
    listProviders() {
      return listProviders(client.db, options.env);
    },
    listLabelRules() {
      return listLabelRules(client.db);
    },
    saveLabelRule(body, actor) {
      return saveLabelRule(client.db, body, actor);
    },
    deleteLabelRule(key, actor) {
      return deleteLabelRule(client.db, key, actor);
    },
    saveProvider(body, actor) {
      return saveProvider(client.db, options.env ?? process.env, body, actor);
    },
    deleteProvider(body, actor) {
      return deleteProvider(client.db, body, actor);
    },
    probeProviderModels(body) {
      return probeProviderModels(client.db, options.env ?? process.env, body);
    },
    getScansConfig() {
      return getScansConfig(client.db);
    },
    updateScansConfig(body, actor) {
      return updateScansConfig(client.db, body, actor);
    },
    listScanRuns(searchParams) {
      return listScanRuns(client.db, searchParams);
    },
    listLogs(searchParams) {
      return listLogs(client.db, searchParams);
    },
    listAuditLogs(searchParams) {
      return listAuditLogs(client.db, searchParams);
    },
    listSettings() {
      return listSettings(client.db, options.env);
    },
    reviewRules(request) {
      return handleReviewRules(client.db, request, {
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.fetchImpl === undefined
          ? {}
          : { fetchImpl: options.fetchImpl }),
      });
    },
    saveSetting(body, actor) {
      return writeSetting(client.db, body, actor);
    },
    startGithubLogin: () => accounts.startLogin(),
    pollGithubLogin: (body) => accounts.pollLogin(body),
    authenticateSession: (token) => accounts.authenticate(token),
    logoutSession: (token) => accounts.logout(token),
    listUsers: () => accounts.listUsers(),
    updateUser: (body) => accounts.updateUser(body),
    deleteUser: (body) => accounts.deleteUser(body),
    getCapabilities: () => readCapabilities(client.db),
    setAgentTeamEnabled: (enabled, actor) =>
      saveAgentTeamEnabled(client.db, enabled, actor),
    getMetrics: () => readMetrics(client.db),
    getAlerts: () => readAlerts(client.db),
    getBotStatus() {
      return bot.status();
    },
    getBotConfig() {
      return bot.configView();
    },
    saveBotConfig(body, actor) {
      return bot.saveConfig(body, actor);
    },
    setBotEnabled(body, actor) {
      return bot.setEnabled(body, actor);
    },
    createBackup(actor) {
      return createBackup(backupContext, { actor });
    },
    listBackups() {
      return listBackups(backupContext);
    },
    getBackupFile(name) {
      return resolveBackupFile(options.dataDir, name);
    },
    deleteBackup(name, actor) {
      return deleteBackup(backupContext, { name, actor });
    },
    importBackup(input) {
      return importBackup(backupContext, input);
    },
    async exportSarif(searchParams) {
      const query = parseSarifQuery(searchParams);
      const { filename, sarif, findings } = await exportSarif(
        client.db,
        query,
      );
      return {
        filename,
        findings,
        body: `${JSON.stringify(sarif, null, 2)}\n`,
      };
    },
    async exportSubjectSarif(type, number, scope) {
      const { filename, sarif, findings } = await exportSubjectSarif(
        client.db,
        type,
        number,
        scope,
      );
      return {
        filename,
        findings,
        body: `${JSON.stringify(sarif, null, 2)}\n`,
      };
    },
    handleAutomation(request, response, account) {
      return getAutomationServices().handleAutomation(request, response, account);
    },
    handleWorkbench(request, response, account) {
      return getAutomationServices().handleWorkbench(request, response, account);
    },
  };
}
