import { homedir } from "node:os";
import { join } from "node:path";

/** 本地服务只允许绑定回环地址，任何外部覆盖都会被忽略。 */
export const LOCAL_SERVER_HOST = "127.0.0.1" as const;

/** 默认端口；Android 端会在 37901..37910 间协商，这里只是起点。 */
export const DEFAULT_LOCAL_SERVER_PORT = 37901;

/** 未显式配置数据目录时的默认位置。 */
export const DEFAULT_DATA_DIR = join(homedir(), ".apertureprism");

/** 本地后台 worker 的名称。 */
export type WorkerName = "analysis" | "scan" | "index";

/** 每个 worker 的轮询间隔（毫秒）。 */
export type WorkerIntervals = Record<WorkerName, number>;

/** worker 默认轮询间隔：分析 5s、扫描 60s、索引 5min。 */
export const DEFAULT_WORKER_INTERVALS: WorkerIntervals = {
  analysis: 5000,
  scan: 60000,
  index: 300000,
};

export type LocalServerHost = typeof LOCAL_SERVER_HOST;

export interface LocalServerConfig {
  host: LocalServerHost;
  port: number;
  dataDir: string;
  /** 一次性访问令牌；由 Tauri 通过 AP_AUTH_TOKEN 注入，手动运行时可为空。 */
  token: string;
  intervals: WorkerIntervals;
}

/**
 * 解析本地服务配置。
 *
 * - host 固定为 127.0.0.1，不接受 AP_HOST 等外部覆盖。
 * - port 读取 AP_PORT 或 LOCAL_SERVER_PORT，默认 37901；允许 0（测试用临时端口）。
 * - dataDir 读取 AP_DATA_DIR，默认 ~/.apertureprism。
 * - 轮询间隔读取 AP_ANALYSIS_INTERVAL_MS / AP_SCAN_INTERVAL_MS / AP_INDEX_INTERVAL_MS。
 */
export function resolveLocalServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): LocalServerConfig {
  return {
    host: LOCAL_SERVER_HOST,
    port: parsePort(env.AP_PORT ?? env.LOCAL_SERVER_PORT),
    dataDir: parseDataDir(env.AP_DATA_DIR),
    token: (env.AP_AUTH_TOKEN ?? "").trim(),
    intervals: {
      analysis: parseInterval(
        "AP_ANALYSIS_INTERVAL_MS",
        env.AP_ANALYSIS_INTERVAL_MS,
        DEFAULT_WORKER_INTERVALS.analysis,
      ),
      scan: parseInterval(
        "AP_SCAN_INTERVAL_MS",
        env.AP_SCAN_INTERVAL_MS,
        DEFAULT_WORKER_INTERVALS.scan,
      ),
      index: parseInterval(
        "AP_INDEX_INTERVAL_MS",
        env.AP_INDEX_INTERVAL_MS,
        DEFAULT_WORKER_INTERVALS.index,
      ),
    },
  };
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_LOCAL_SERVER_PORT;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`invalid local server port: ${raw}`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid local server port: ${raw}`);
  }
  return port;
}

function parseDataDir(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") return DEFAULT_DATA_DIR;
  return raw;
}

function parseInterval(
  name: string,
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`invalid ${name}: ${raw}`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`invalid ${name}: ${raw}`);
  }
  return value;
}
