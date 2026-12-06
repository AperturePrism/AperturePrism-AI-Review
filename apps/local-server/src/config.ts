import { homedir } from "node:os";
import { join } from "node:path";

/** 本地服务只允许绑定回环地址，任何外部覆盖都会被忽略。 */
export const LOCAL_SERVER_HOST = "127.0.0.1" as const;

/** 默认端口；Android 端会在 37901..37910 间协商，这里只是起点。 */
export const DEFAULT_LOCAL_SERVER_PORT = 37901;

/** 未显式配置数据目录时的默认位置。 */
export const DEFAULT_DATA_DIR = join(homedir(), ".apertureprism");

export type LocalServerHost = typeof LOCAL_SERVER_HOST;

export interface LocalServerConfig {
  host: LocalServerHost;
  port: number;
  dataDir: string;
}

/**
 * 解析本地服务配置。
 *
 * - host 固定为 127.0.0.1，不接受 AP_HOST 等外部覆盖。
 * - port 读取 AP_PORT 或 LOCAL_SERVER_PORT，默认 37901；允许 0（测试用临时端口）。
 * - dataDir 读取 AP_DATA_DIR，默认 ~/.apertureprism。
 */
export function resolveLocalServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): LocalServerConfig {
  return {
    host: LOCAL_SERVER_HOST,
    port: parsePort(env.AP_PORT ?? env.LOCAL_SERVER_PORT),
    dataDir: parseDataDir(env.AP_DATA_DIR),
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
