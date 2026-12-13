/**
 * 镜像声明的数据库迁移清单。
 *
 * 清单由 `node scripts/gen-schema-manifest.mjs` 在构建时从
 * `packages/database/migrations/meta/_journal.json` 生成，并随 api 镜像打包
 * （镜像内 `/app/schema-manifest.json`）。`/health/ready` 用它对外声明
 * `schemaVersion` 与 `migrations`，回滚决策据此判断旧镜像是否认识当前 schema。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export interface SchemaMigration {
  tag: string;
  when: number;
  /** additive：只新增表 / 可空列 / 索引，旧代码照常读写；缺省视为未知（按 breaking 处理）。 */
  compatibility?: "additive" | "breaking";
}

export interface SchemaManifest {
  schemaVersion: string;
  migrations: SchemaMigration[];
}

let cached: SchemaManifest | null | undefined;

/** 候选路径：镜像内根目录 → 源码目录 → 编译产物旁的 packages 目录。 */
function candidatePaths(): string[] {
  const paths: string[] = [];
  const configured = process.env.SCHEMA_MANIFEST_PATH?.trim();
  if (configured) paths.push(configured);
  paths.push(resolve(process.cwd(), "schema-manifest.json"));
  paths.push(resolve(process.cwd(), "packages", "database", "schema-manifest.json"));
  paths.push(
    fileURLToPath(
      new URL("../../../packages/database/schema-manifest.json", import.meta.url),
    ),
  );
  return paths;
}

function parseManifest(raw: string): SchemaManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const manifest = parsed as { schemaVersion?: unknown; migrations?: unknown };
  if (typeof manifest.schemaVersion !== "string" || !manifest.schemaVersion) return null;
  if (!Array.isArray(manifest.migrations)) return null;
  const migrations: SchemaMigration[] = [];
  for (const item of manifest.migrations) {
    if (!item || typeof item !== "object") return null;
    const entry = item as { tag?: unknown; when?: unknown; compatibility?: unknown };
    if (typeof entry.tag !== "string" || !entry.tag) return null;
    if (typeof entry.when !== "number" || !Number.isFinite(entry.when)) return null;
    migrations.push({
      tag: entry.tag,
      when: entry.when,
      ...(entry.compatibility === "additive" || entry.compatibility === "breaking"
        ? { compatibility: entry.compatibility }
        : {}),
    });
  }
  return { schemaVersion: manifest.schemaVersion, migrations };
}

/** 读取本镜像声明的迁移清单；读不到时返回 null（未知，不能当作空集合）。 */
export function loadSchemaManifest(): SchemaManifest | null {
  if (cached !== undefined) return cached;
  for (const path of candidatePaths()) {
    try {
      const manifest = parseManifest(readFileSync(path, "utf8"));
      if (manifest) {
        cached = manifest;
        return cached;
      }
    } catch {
      // 换下一个候选路径。
    }
  }
  cached = null;
  return cached;
}

/** 测试用：清空缓存（生产环境清单随镜像固定，不需要刷新）。 */
export function resetSchemaManifestCache(): void {
  cached = undefined;
}

export function schemaSummary(): { schemaVersion: string; migrations: string[] } | null {
  const manifest = loadSchemaManifest();
  if (!manifest) return null;
  return {
    schemaVersion: manifest.schemaVersion,
    migrations: manifest.migrations.map((item) => item.tag),
  };
}
