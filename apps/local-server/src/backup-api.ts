/**
 * 本地单机模式的数据库备份：快照、列表、下载校验与恢复。
 *
 * - POST /backup：先 WAL checkpoint 再 `VACUUM INTO` 生成一致性快照，
 *   落盘到 `<AP_DATA_DIR>/backups/<timestamp>.db`（目录 0700、文件 0600）；
 * - GET /backup：按创建时间倒序列出本机备份；
 * - GET /backup/:name/download：白名单校验文件名，禁止路径穿越；
 * - POST /backup/import：校验 SQLite 头与必需表，留存 pre-restore 备份后
 *   原子替换 app.db，并返回 status="restart_required"（进程重启后才使用新库）。
 *
 * Windows 不允许重命名仍被打开的数据库文件，因此替换失败时先释放句柄
 * 再重试；此时运行中的连接已失效，调用方必须提示用户重启。
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { recordAudit } from "./audit-api.js";
import { LocalApiError } from "./api-error.js";

/** 上传上限：与 WebUI 的备份导入保持一致，避免一次请求耗尽内存。 */
export const MAX_IMPORT_BYTES = 64 * 1024 * 1024;

const SQLITE_HEADER = "SQLite format 3\0";
const HEADER_BYTES = 16;
const BACKUP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.db$/;
const BACKUP_NAME_MAX_LENGTH = 120;

/** 恢复前必须存在的表；缺任何一张都说明不是本应用的数据库。 */
const REQUIRED_TABLES = [
  "repositories",
  "analysis_tasks",
  "subject_results",
  "system_settings",
  "audit_logs",
] as const;

export type BackupMeta = {
  name: string;
  size: number;
  createdAt: string;
};

/** 备份需要的数据库能力；所有路径都相对 dataDir，调用方不需要拼字符串。 */
export type BackupContext = {
  dataDir: string;
  dbPath: string;
  db: SqliteDatabase;
  raw: DatabaseSync;
  /** 释放数据库句柄（导入时 Windows 需要先关闭才能替换文件）。 */
  closeDatabase: () => void;
};

function backupDir(dataDir: string): string {
  return join(dataDir, "backups");
}

/** 备份目录只允许当前用户访问（Windows 无 POSIX 权限位，跳过）。 */
function ensureBackupDir(dataDir: string): string {
  const dir = backupDir(dataDir);
  mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // 只读挂载等场景无法修改权限，不阻断备份。
    }
  }
  return dir;
}

function restrictFile(path: string): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, 0o600);
  } catch {
    // 权限收紧失败不阻断备份。
  }
}

/** 文件名只用 ISO 时间（冒号/点替换为短横线，兼容 Windows）。 */
export function backupFileName(prefix = ""): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${prefix === "" ? "" : `${prefix}-`}${stamp}.db`;
}

function metaOf(name: string, path: string): BackupMeta {
  const stat = statSync(path);
  return {
    name,
    size: stat.size,
    createdAt: stat.mtime.toISOString(),
  };
}

/** 生成证据快照；旧快照保留，不会被新备份覆盖。 */
export async function createBackup(
  ctx: BackupContext,
  input: { actor: string; prefix?: "pre-restore" },
): Promise<BackupMeta> {
  const dir = ensureBackupDir(ctx.dataDir);
  // WAL 里可能还有未合并的页；checkpoint 后再 VACUUM INTO 才能得到一致性快照。
  try {
    ctx.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch {
    // 只读/内存库没有 WAL；VACUUM INTO 仍会输出当前可见内容。
  }
  let name = backupFileName(input.prefix ?? "");
  for (let attempt = 0; existsSync(join(dir, name)) && attempt < 5; attempt += 1) {
    name = backupFileName(input.prefix ?? "");
  }
  const target = join(dir, name);
  ctx.raw.prepare("VACUUM INTO ?").run(target);
  restrictFile(target);
  const meta = metaOf(name, target);
  await recordAudit(ctx.db, {
    actor: input.actor,
    action: "backup.create",
    target: meta.name,
    detail: {
      size: meta.size,
      preRestore: input.prefix === "pre-restore",
    },
  });
  return meta;
}

/** 全部本机备份，最新在前。 */
export async function listBackups(ctx: BackupContext): Promise<BackupMeta[]> {
  const dir = backupDir(ctx.dataDir);
  if (!existsSync(dir)) return [];
  const items: BackupMeta[] = [];
  for (const name of readdirSync(dir)) {
    if (!BACKUP_NAME_PATTERN.test(name)) continue;
    const path = join(dir, name);
    try {
      const stat = statSync(path);
      if (!stat.isFile()) continue;
      items.push({ name, size: stat.size, createdAt: stat.mtime.toISOString() });
    } catch {
      // 并发删除的条目直接跳过。
    }
  }
  return items.sort((left, right) =>
    right.createdAt.localeCompare(left.createdAt),
  );
}

/**
 * 解析下载目标：只接受 backups 目录下的 `<safe>.db`，
 * 任何分隔符、`..` 或越界路径都按 400 拒绝。
 */
export function resolveBackupFile(
  dataDir: string,
  rawName: string,
): { path: string; name: string; size: number } {
  const name = rawName.trim();
  if (
    name.length === 0 ||
    name.length > BACKUP_NAME_MAX_LENGTH ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\") ||
    !BACKUP_NAME_PATTERN.test(name)
  ) {
    throw new LocalApiError(400, "invalid_backup_name");
  }
  const dir = resolve(backupDir(dataDir));
  const path = resolve(dir, name);
  if (!path.startsWith(`${dir}${sep}`)) {
    throw new LocalApiError(400, "invalid_backup_name");
  }
  if (!existsSync(path)) throw new LocalApiError(404, "backup_not_found");
  const stat = statSync(path);
  if (!stat.isFile()) throw new LocalApiError(404, "backup_not_found");
  return { path, name, size: stat.size };
}

/**
 * 删除一份本机备份。文件名走与下载相同白名单，
 * 越界路径按 400、已不存在按 404 处理，删除后写审计。
 */
export async function deleteBackup(
  ctx: BackupContext,
  input: { name: string; actor: string },
): Promise<{ name: string; deleted: true }> {
  const file = resolveBackupFile(ctx.dataDir, input.name);
  rmSync(file.path, { force: true });
  await recordAudit(ctx.db, {
    actor: input.actor,
    action: "backup.delete",
    target: file.name,
    detail: { size: file.size },
  });
  return { name: file.name, deleted: true };
}

/** JSON base64 或原始二进制都接受；其他类型明确 415。 */
export function decodeBackupUpload(
  contentType: string,
  body: Buffer,
): Buffer {
  const type = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  const binary =
    type === "" ||
    type === "application/octet-stream" ||
    type === "application/x-sqlite3" ||
    type === "application/vnd.sqlite3";
  if (binary) return body;
  if (type !== "application/json") {
    throw new LocalApiError(415, "unsupported_media_type");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    throw new LocalApiError(400, "invalid_json");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new LocalApiError(400, "invalid_json");
  }
  const rawContent = (parsed as Record<string, unknown>).content;
  if (typeof rawContent !== "string" || rawContent.trim().length === 0) {
    throw new LocalApiError(400, "backup_content_required");
  }
  const compact = rawContent.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new LocalApiError(400, "invalid_backup_encoding");
  }
  const bytes = Buffer.from(compact, "base64");
  if (bytes.length === 0) throw new LocalApiError(400, "invalid_backup_encoding");
  return bytes;
}

/** 校验 SQLite 文件头与必需表；不合格的文件绝不进入替换流程。 */
export function assertSqliteBackup(path: string): void {
  if (statSync(path).size < HEADER_BYTES) {
    throw new LocalApiError(400, "invalid_backup");
  }
  const fd = openSync(path, "r");
  try {
    const header = Buffer.alloc(HEADER_BYTES);
    readSync(fd, header, 0, HEADER_BYTES, 0);
    if (header.toString("latin1") !== SQLITE_HEADER) {
      throw new LocalApiError(400, "invalid_backup");
    }
  } finally {
    closeSync(fd);
  }

  let probe: DatabaseSync;
  try {
    probe = new DatabaseSync(path);
  } catch {
    throw new LocalApiError(400, "invalid_backup");
  }
  try {
    const rows = probe
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name?: unknown }[];
    const names = new Set(
      rows
        .map((row) => row.name)
        .filter((name): name is string => typeof name === "string"),
    );
    const missing = REQUIRED_TABLES.filter((table) => !names.has(table));
    if (missing.length > 0) {
      throw new LocalApiError(400, "invalid_backup", `missing: ${missing.join(",")}`);
    }
  } finally {
    probe.close();
  }
}

/**
 * 恢复：先留存 pre-restore 快照，再原子替换 app.db。
 * 返回值恒为 restart_required —— 运行中的连接不会切换到新文件。
 */
export async function importBackup(
  ctx: BackupContext,
  input: { actor: string; contentType: string; body: Buffer },
): Promise<{
  status: "restart_required";
  needRestart: true;
  size: number;
  previousBackup: BackupMeta;
}> {
  if (input.body.length === 0) throw new LocalApiError(400, "empty_body");
  if (input.body.length > MAX_IMPORT_BYTES) {
    throw new LocalApiError(413, "payload_too_large");
  }
  const bytes = decodeBackupUpload(input.contentType, input.body);
  if (bytes.length > MAX_IMPORT_BYTES) {
    throw new LocalApiError(413, "payload_too_large");
  }

  const dir = ensureBackupDir(ctx.dataDir);
  const tempPath = join(dir, `.import-${randomBytes(8).toString("hex")}.db`);
  writeFileSync(tempPath, bytes, { mode: 0o600 });

  try {
    assertSqliteBackup(tempPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }

  // 替换前留存当前库：恢复错了还能退回去。
  const previousBackup = await createBackup(ctx, {
    actor: input.actor,
    prefix: "pre-restore",
  });

  try {
    renameSync(tempPath, ctx.dbPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
      rmSync(tempPath, { force: true });
      throw new LocalApiError(500, "backup_replace_failed");
    }
    // 运行中的 SQLite 连接阻止了替换：先释放句柄再重试。
    ctx.closeDatabase();
    try {
      renameSync(tempPath, ctx.dbPath);
    } catch {
      rmSync(tempPath, { force: true });
      throw new LocalApiError(500, "backup_replace_failed");
    }
  }

  // 旧的 WAL/SHM 属于被替换掉的库；留着会让新连接读到过期的页。
  for (const suffix of ["-wal", "-shm"]) {
    rmSync(`${ctx.dbPath}${suffix}`, { force: true });
  }

  // 审计写进恢复后的库：旧库随后会被替换，写在那里等于丢失。
  recordAuditInFile(ctx.dbPath, {
    actor: input.actor,
    action: "backup.import",
    target: previousBackup.name,
    detail: {
      size: bytes.length,
      previous: previousBackup.name,
      needRestart: true,
    },
  });

  return {
    status: "restart_required",
    needRestart: true,
    size: bytes.length,
    previousBackup,
  };
}

/** 恢复后运行中的连接可能已释放，这里直接开一个短连接写审计。 */
function recordAuditInFile(
  dbPath: string,
  entry: { actor: string; action: string; target: string; detail: unknown },
): void {
  let probe: DatabaseSync;
  try {
    probe = new DatabaseSync(dbPath);
  } catch {
    return;
  }
  try {
    probe
      .prepare(
        "INSERT INTO audit_logs (id, actor, action, target, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        randomUUID(),
        entry.actor.trim() || "local",
        entry.action,
        entry.target,
        JSON.stringify(entry.detail ?? {}),
        Date.now(),
      );
  } catch (error) {
    // 审计失败不推翻已经完成的恢复；调用方仍会收到 needRestart。
    console.error(
      "[backup] failed to audit restored database",
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    probe.close();
  }
}
