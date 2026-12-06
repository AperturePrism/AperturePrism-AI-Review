import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveLocalServerConfig } from "./config.js";
import { createLocalServer } from "./server.js";

interface RuntimeInfo {
  port: number;
  pid: number;
  startedAt: string;
}

async function main(): Promise<void> {
  const config = resolveLocalServerConfig();
  mkdirSync(config.dataDir, { recursive: true });

  const server = createLocalServer(config);
  const { port } = await server.start();

  const runtimeFile = join(config.dataDir, "runtime.json");
  const runtime: RuntimeInfo = {
    port,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  };
  writeFileSync(runtimeFile, JSON.stringify(runtime, null, 2));

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await server.close();
    } finally {
      rmSync(runtimeFile, { force: true });
    }
    process.exit(0);
  };

  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

function fail(error: unknown): void {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(`[aprism-local] fatal: ${message}`);
  process.exit(1);
}

process.once("uncaughtException", fail);
process.once("unhandledRejection", fail);

main().catch(fail);
