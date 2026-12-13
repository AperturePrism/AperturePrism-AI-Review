/**
 * Android 端的「服务包」回滚。
 *
 * Android 不允许降级安装旧 APK，所以回滚只能保持原生壳不动，改用旧版本的
 * `local-server.mjs`（服务包）。每次启动时 Rust 会把正在运行的服务包存档到
 * `<数据目录>/bundles/<版本>/`，同目录的 `bundle-manifest.json` 记录版本、
 * SQLite 迁移列表、最低壳版本和 sha256。
 *
 * 判定：目标服务包声明的迁移必须包含数据库已应用的全部迁移，否则它不认识当前
 * 表结构，只能走「恢复备份」（会丢失备份之后的数据）。
 * 选中的版本写入 `bundles/active.json`，由 Rust 在重启本地服务时读取。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { compareVersions } from "./app-update.js";
import { LocalApiError } from "./api-error.js";

export const BUNDLES_DIR = "bundles";
export const BUNDLE_FILE = "local-server.mjs";
export const MANIFEST_FILE = "bundle-manifest.json";
export const ACTIVE_FILE = "active.json";
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export interface BundleManifest {
  version: string;
  migrations: string[];
  minShellVersion: string;
  sha256: string;
}

export type BundleStatus =
  | "compatible"
  | "breaking"
  | "shell_too_old"
  | "hash_mismatch"
  | "invalid";

export interface BundleInfo {
  version: string;
  status: BundleStatus;
  current: boolean;
  /** 数据库已应用、但这个服务包不认识的迁移。 */
  missingMigrations: string[];
}

export interface BundleContext {
  dataDir: string;
  /** 正在运行的服务包版本（Rust 经环境变量传入）。 */
  currentVersion: string;
  /** 原生壳版本。 */
  shellVersion: string;
}

function bundleDir(dataDir: string, version: string): string {
  return join(dataDir, BUNDLES_DIR, version);
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function parseManifest(raw: string): BundleManifest | null {
  try {
    const value = JSON.parse(raw) as Partial<BundleManifest>;
    if (
      typeof value.version !== "string" || !VERSION.test(value.version) ||
      !Array.isArray(value.migrations) || !value.migrations.every((m) => typeof m === "string") ||
      typeof value.minShellVersion !== "string" || !VERSION.test(value.minShellVersion) ||
      typeof value.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(value.sha256)
    ) {
      return null;
    }
    return {
      version: value.version,
      migrations: [...value.migrations],
      minShellVersion: value.minShellVersion,
      sha256: value.sha256,
    };
  } catch {
    return null;
  }
}

function readBundle(dataDir: string, version: string): { manifest: BundleManifest | null; intact: boolean } {
  const dir = bundleDir(dataDir, version);
  const manifestPath = join(dir, MANIFEST_FILE);
  const filePath = join(dir, BUNDLE_FILE);
  if (!existsSync(manifestPath) || !existsSync(filePath)) return { manifest: null, intact: false };
  const manifest = parseManifest(readFileSync(manifestPath, "utf8"));
  if (!manifest || manifest.version !== version) return { manifest: null, intact: false };
  return { manifest, intact: sha256OfFile(filePath) === manifest.sha256 };
}

/** 数据库已应用的迁移；读取失败抛错（不能把「读不到」当成「没有迁移」）。 */
export function appliedMigrations(raw: DatabaseSync): string[] {
  try {
    return raw
      .prepare("SELECT name FROM __sqlite_migrations ORDER BY name")
      .all()
      .map((row) => String(row.name));
  } catch {
    throw new LocalApiError(500, "migrations_unreadable");
  }
}

function evaluate(
  ctx: BundleContext,
  version: string,
  applied: readonly string[],
): BundleInfo {
  const { manifest, intact } = readBundle(ctx.dataDir, version);
  const base = { version, current: version === ctx.currentVersion, missingMigrations: [] as string[] };
  if (!manifest) return { ...base, status: "invalid" };
  if (!intact) return { ...base, status: "hash_mismatch" };
  if (compareVersions(ctx.shellVersion, manifest.minShellVersion) < 0) {
    return { ...base, status: "shell_too_old" };
  }
  const known = new Set(manifest.migrations);
  const missing = applied.filter((name) => !known.has(name));
  return { ...base, status: missing.length === 0 ? "compatible" : "breaking", missingMigrations: missing };
}

/** 列出已存档的服务包，新版本在前，并标出能否保留数据回滚。 */
export function listBundles(ctx: BundleContext, applied: readonly string[]): BundleInfo[] {
  const root = join(ctx.dataDir, BUNDLES_DIR);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && VERSION.test(entry.name))
    .map((entry) => evaluate(ctx, entry.name, applied))
    .sort((a, b) => compareVersions(b.version, a.version));
}

const BLOCK_REASONS: Record<Exclude<BundleStatus, "compatible">, string> = {
  breaking: "bundle_schema_incompatible",
  shell_too_old: "bundle_shell_too_old",
  hash_mismatch: "bundle_corrupt",
  invalid: "bundle_not_found",
};

/**
 * 选定要回滚到的服务包。只有 compatible 才会写入 active.json；
 * 其余一律拒绝，不做任何修改（破坏性路径是「恢复备份」，由用户在备份页显式执行）。
 */
export function selectBundle(
  ctx: BundleContext,
  raw: DatabaseSync,
  version: string,
): BundleInfo {
  if (!VERSION.test(version)) throw new LocalApiError(400, "invalid_version");
  const info = evaluate(ctx, version, appliedMigrations(raw));
  if (info.current) throw new LocalApiError(409, "bundle_already_active");
  if (info.status !== "compatible") {
    throw new LocalApiError(409, BLOCK_REASONS[info.status], info.missingMigrations.join(", ") || undefined);
  }
  // 有任务在执行或发布时不换服务包，避免重启打断（与 task-store 的 activeStatuses 一致）。
  const busy = raw
    .prepare("SELECT COUNT(*) AS n FROM analysis_tasks WHERE status IN ('leased', 'running', 'publishing')")
    .get() as { n?: number };
  if (Number(busy?.n ?? 0) > 0) throw new LocalApiError(409, "tasks_running");
  const dir = join(ctx.dataDir, BUNDLES_DIR);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `${ACTIVE_FILE}.tmp`);
  writeFileSync(temp, JSON.stringify({ version, shell: ctx.shellVersion, at: Date.now() }), { mode: 0o600 });
  renameSync(temp, join(dir, ACTIVE_FILE));
  return info;
}
