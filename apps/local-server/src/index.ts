import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveLocalServerConfig } from "./config.js";
import { createLocalRuntime } from "./runtime.js";
import type { WorkerStatus } from "./runtime.js";
import { createLocalServer } from "./server.js";
import type { LocalServer } from "./server.js";
import type { WorkerName } from "./config.js";
import { createLocalAnalysisHandler } from "./analysis-handler.js";
import { createLocalScanHandler } from "./scan-handler.js";
import { createLocalIndexHandler } from "./index-handler.js";
import { loadOrCreateCredentialMasterKey } from "./credential-key.js";

interface RuntimeInfo {
  port: number;
  pid: number;
  startedAt: string;
  databaseFile: string;
  workers: Record<WorkerName, WorkerStatus>;
}

/** 数据目录与数据库含会话/凭据，POSIX 下收紧为仅当前用户可读写。 */
function restrictPermissions(path: string, mode: number): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, mode);
  } catch {
    // 权限收紧失败不阻断启动；容器/只读挂载场景可能不允许 chmod。
  }
}

async function main(): Promise<void> {
  const config = resolveLocalServerConfig();
  mkdirSync(config.dataDir, { recursive: true });
  restrictPermissions(config.dataDir, 0o700);

  // Tauri 不注入主密钥：优先沿用 env（运维/Rust 显式提供），否则读取或
  // 生成 <AP_DATA_DIR>/credential.key，保证重启后仍能解密凭据。
  const masterKey = loadOrCreateCredentialMasterKey(
    config.dataDir,
    process.env,
  );
  if ((process.env.CREDENTIAL_MASTER_KEY ?? "").trim() === "") {
    process.env.CREDENTIAL_MASTER_KEY = masterKey;
  }

  const runtime = createLocalRuntime({
    dataDir: config.dataDir,
    intervals: config.intervals,
    env: process.env,
    handlers: ({ db, store }) => ({
      analysis: createLocalAnalysisHandler({ db, store, env: process.env }),
      scan: createLocalScanHandler({ db, store, env: process.env }),
      index: createLocalIndexHandler({ db, env: process.env }),
    }),
  });
  const integrations = await runtime.integrationsStatus();
  const workerReasons: Record<WorkerName, string> = {
    analysis: integrations.model.configured
      ? "ready"
      : `model not configured (${integrations.model.missing.join(", ") || "unknown"})`,
    scan: integrations.github.configured
      ? "ready"
      : "skipped: GITHUB_PAT is not configured",
    index: integrations.github.configured
      ? integrations.embedding.configured
        ? "ready (embedding + keyword)"
        : "ready (keyword fallback, EMBEDDING_* not configured)"
      : "skipped: GITHUB_PAT is not configured",
  };
  for (const [name, worker] of Object.entries(runtime.status().workers)) {
    console.log(
      `[aprism-local] worker ${name}: enabled=${worker.enabled} intervalMs=${worker.intervalMs} ${workerReasons[name as WorkerName]}`,
    );
  }
  const databaseFile = join(config.dataDir, "app.db");
  for (const file of [databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`]) {
    if (existsSync(file)) restrictPermissions(file, 0o600);
  }

  let server: LocalServer | null = null;
  let port: number;
  try {
    runtime.start();
    server = createLocalServer(config, runtime);
    ({ port } = await server.start());
  } catch (error) {
    if (server) await server.close().catch(() => undefined);
    await runtime.close().catch(() => undefined);
    throw error;
  }

  const runtimeFile = join(config.dataDir, "runtime.json");
  const info: RuntimeInfo = {
    port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    databaseFile,
    workers: runtime.status().workers,
  };
  writeFileSync(runtimeFile, JSON.stringify(info, null, 2));
  restrictPermissions(runtimeFile, 0o600);

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (server) await server.close();
    } finally {
      try {
        await runtime.close();
      } finally {
        rmSync(runtimeFile, { force: true });
      }
    }
    process.exit(0);
  };

  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

function fail(error: unknown): void {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(`[aprism-local] fatal: ${message}`);
  process.exit(1);
}

process.once("uncaughtException", fail);
process.once("unhandledRejection", fail);

main().catch(fail);
