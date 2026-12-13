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
 * 每项还带 compatibility（additive / breaking），来自 packages/database/migration-metadata.json：
 * 回滚时当前库里「目标镜像不认识」的迁移全部是 additive 才允许保留数据回滚。
 *
 * 迁移有增减时必须重新生成本文件（`npm run schema:manifest`）。`--check` 只校验：
 * 元数据与 journal / SQL 一致、已提交的清单与重新生成的结果一致（CI 与镜像构建都会跑）。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lintMigrations, readMetadata } from "./lib/migration-lint.mjs";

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

const metadata = readMetadata();
const lintErrors = lintMigrations({
  tags: migrations.map((item) => item.tag),
  metadata,
  readSql: (tag) => {
    const file = join(MIGRATIONS_DIR, `${tag}.sql`);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  },
});
if (lintErrors.length > 0) {
  for (const error of lintErrors) console.error(`gen-schema-manifest: ${error}`);
  process.exit(1);
}
for (const item of migrations) item.compatibility = metadata.migrations[item.tag];

const schemaVersion = createHash("sha256")
  .update(migrations.map((item) => item.tag).join("\n"))
  .digest("hex")
  .slice(0, 12);

if (process.argv.includes("--check")) {
  let committed = null;
  try {
    committed = JSON.parse(readFileSync(OUTPUT, "utf8"));
  } catch {
    // 缺失或损坏都算不一致。
  }
  const same =
    committed?.schemaVersion === schemaVersion &&
    JSON.stringify(committed.migrations) === JSON.stringify(migrations);
  if (!same) {
    console.error("gen-schema-manifest: schema-manifest.json 与 journal / migration-metadata.json 不一致，请运行 npm run schema:manifest");
    process.exit(1);
  }
  console.log("gen-schema-manifest: ok");
  process.exit(0);
}

writeFileSync(
  OUTPUT,
  `${JSON.stringify({ schemaVersion, generatedAt: new Date().toISOString(), migrations }, null, 2)}\n`,
);
console.log(
  `gen-schema-manifest: ${migrations.length} migrations -> ${OUTPUT} (schemaVersion=${schemaVersion})`,
);
