#!/usr/bin/env node
/**
 * 导出 AperturePrism PostgreSQL 数据库备份（plain SQL，可用 psql 直接恢复）。
 *
 *   node scripts/backup.mjs                       # 容器内：docker compose exec postgres pg_dump
 *   BACKUP_DIR=/data/backups node scripts/backup.mjs
 *   PG_HOST=... PG_PORT=5432 PG_USER=... node scripts/backup.mjs
 *
 * 输出：
 *   $BACKUP_DIR/<iso>.sql   —— pg_dump --clean --if-exists（恢复时表已存在也能成功）
 *   $BACKUP_DIR/<iso>.json  —— 版本、时间、库名、pg_dump 版本、大小、sha256
 *
 * 最后一行固定输出一段 JSON（{"backupFile","backupAt","sha256","bytes"}），
 * update.sh 据此把备份写进更新历史；失败时以非 0 退出，更新脚本必须立即停止。
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { config as loadDotenv } from "dotenv";

loadDotenv();

const iso = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = process.env.BACKUP_DIR?.trim() || "/app/backups";
const outFile = join(outDir, `${iso}.sql`);
const metaFile = join(outDir, `${iso}.json`);
const database = process.env.POSTGRES_DB ?? process.env.PG_DB ?? "apertureprism";

const useCompose = !process.env.PG_HOST;

/** 容器内默认经 compose exec 调 postgres 容器里的 pg_dump；直连模式直接调本机 pg_dump。 */
function commandArgs(extra) {
  return useCompose
    ? [
        "compose",
        "-f",
        process.env.COMPOSE_FILE ?? "docker/docker-compose.prod.yml",
        ...(process.env.AP_VERIFY === "1" ? ["-f", "docker/compose.verify.yml"] : []),
        "exec",
        "-T",
        "postgres",
        "pg_dump",
        ...extra,
      ]
    : extra;
}

function run(extra) {
  const args = commandArgs(extra);
  return new Promise((resolve) => {
    const child = spawn(useCompose ? "docker" : "pg_dump", args, {
      env: {
        ...process.env,
        PGPASSWORD: process.env.PGPASSWORD ?? process.env.POSTGRES_PASSWORD ?? "",
      },
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    child.on("error", (error) => resolve({ code: 1, stdout: Buffer.alloc(0), stderr: String(error.message) }));
    child.on("close", (code) =>
      resolve({ code: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString("utf8") }),
    );
  });
}

function fail(message) {
  console.error(`backup: ${message}`);
  process.exit(1);
}

const versionResult = await run(["--version"]);
const pgDumpVersion =
  versionResult.code === 0 ? versionResult.stdout.toString("utf8").trim() : "unknown";

const dumpArgs = [
  "-U",
  process.env.POSTGRES_USER ?? process.env.PG_USER ?? "apertureprism",
  "-d",
  database,
  "--clean",
  "--if-exists",
  "--no-owner",
  "--no-privileges",
];
if (!useCompose) {
  dumpArgs.unshift(
    "-h",
    process.env.PG_HOST,
    "-p",
    process.env.PG_PORT ?? "5432",
  );
}

mkdirSync(outDir, { recursive: true });
const dump = await run(dumpArgs);
if (dump.code !== 0) {
  if (dump.stderr.trim()) console.error(dump.stderr.trim());
  fail(`pg_dump exited with code ${dump.code}`);
}
if (dump.stdout.length === 0) fail("pg_dump produced an empty backup");

writeFileSync(outFile, dump.stdout);
const sha256 = createHash("sha256").update(dump.stdout).digest("hex");
const metadata = {
  backupFile: outFile,
  backupAt: new Date().toISOString(),
  version: process.env.UPDATE_VERSION ?? process.env.IMAGE_TAG ?? "unknown",
  database,
  pgDumpVersion,
  bytes: dump.stdout.length,
  sha256,
};
writeFileSync(metaFile, `${JSON.stringify(metadata, null, 2)}\n`);

console.log(`backup: done (${outFile}, ${metadata.bytes} bytes, sha256=${sha256})`);
console.log(JSON.stringify(metadata));
