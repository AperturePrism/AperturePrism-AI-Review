import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveLocalServerConfig } from "./config.js";
import { createLocalRuntime } from "./runtime.js";
import type { WorkerStatus } from "./runtime.js";
import { createLocalServer } from "./server.js";
import type { LocalServer } from "./server.js";
import type { WorkerName } from "./config.js";

interface RuntimeInfo {
  port: number;
  pid: number;
  startedAt: string;
  databaseFile: string;
  workers: Record<WorkerName, WorkerStatus>;
}

async function main(): Promise<void> {
  const config = resolveLocalServerConfig();
  mkdirSync(config.dataDir, { recursive: true });

  const runtime = createLocalRuntime({
    dataDir: config.dataDir,
    intervals: config.intervals,
  });
  const databaseFile = join(config.dataDir, "app.db");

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
