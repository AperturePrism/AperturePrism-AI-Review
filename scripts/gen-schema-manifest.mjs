#!/usr/bin/env node
/**
 * 从数据库迁移目录生成 schema 清单（manifest），随 api 镜像打包。
 *
 *   node scripts/gen-schema-manifest.mjs
 *
 * 产物 packages/database/schema-manifest.json 描述「这个版本的镜像声明了哪些迁移」：
 *   { schemaVersion, generatedAt, migrations: [{ tag, when }] }
 * `/health/ready` 用它暴露 schemaVersion + migrations，回滚决策用它判断旧镜像是否
 * 认识当前数据库 schema（当前已应用迁移必须 ⊆ 目标镜像声明的迁移）。
 *
 * 迁移有增减时必须重新生成本文件（`npm run schema:manifest`），否则清单会低估实际
 * 迁移集合，回滚判断会不可信。
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_DIR = join(ROOT, "packages", "database", "migrations");
const OUTPUT = join(ROOT, "packages", "database", "schema-manifest.json");

const journal = JSON.parse(
  readFileSync(join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
);
const migrations = [...journal.entries]
  .sort((left, right) => left.idx - right.idx)
  .map((entry) => ({ tag: String(entry.tag), when: Number(entry.when) }));

if (migrations.length === 0 || migrations.some((item) => !item.tag || !Number.isFinite(item.when))) {
  console.error("gen-schema-manifest: journal 缺少可用的迁移条目");
  process.exit(1);
}

const schemaVersion = createHash("sha256")
  .update(migrations.map((item) => item.tag).join("\n"))
  .digest("hex")
  .slice(0, 12);

writeFileSync(
  OUTPUT,
  `${JSON.stringify({ schemaVersion, generatedAt: new Date().toISOString(), migrations }, null, 2)}\n`,
);
console.log(
  `gen-schema-manifest: ${migrations.length} migrations -> ${OUTPUT} (schemaVersion=${schemaVersion})`,
);
