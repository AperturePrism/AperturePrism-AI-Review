/**
 * 迁移性质检查：判断每个 SQL 迁移是 additive（旧代码照常读写）还是 breaking。
 *
 * additive 严格限定为：
 *   - CREATE TABLE
 *   - ALTER TABLE ... ADD COLUMN（可空，或带 DEFAULT；不带 REFERENCES / CHECK / UNIQUE / PRIMARY KEY）
 *   - CREATE INDEX（不含 UNIQUE）
 * 其余（DROP、RENAME、SET NOT NULL、改类型、新增 CHECK / FK / 唯一约束、DO 块、数据改写等）一律按 breaking。
 *
 * 用法：
 *   node scripts/lib/migration-lint.mjs [--base <git-ref>]
 * 校验 packages/database/migration-metadata.json 与 journal、SQL 内容一致；带 --base 时，
 * 相对 base 新增的迁移若是 breaking（且未列入 allowBreaking）直接失败。
 * 发布约定：扩展（additive）→ 新代码（双写 + 回填）→ 收缩（breaking，单独一版发布）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ADDITIVE = "additive";
export const BREAKING = "breaking";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const MIGRATIONS_DIR = join(ROOT, "packages", "database", "migrations");
export const METADATA_PATH = join(ROOT, "packages", "database", "migration-metadata.json");

export function splitStatements(sql) {
  return sql
    .split(/-->\s*statement-breakpoint/i)
    .map((part) =>
      part
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/--[^\n]*/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);
}

function tableName(raw) {
  return raw.replace(/"/g, "").replace(/^public\./i, "").toLowerCase();
}

/** 同一个迁移里新建的表：之后加唯一索引 / 外键 / 约束，旧代码不会碰到，仍算 additive。 */
function createdTables(statements) {
  const names = new Set();
  for (const statement of statements) {
    const match = /^create table\s+(?:if not exists\s+)?(\S+)/i.exec(statement);
    if (match) names.add(tableName(match[1]));
  }
  return names;
}

/** 返回 null 表示该语句是 additive，否则返回原因。newTables 为同一迁移里新建的表。 */
export function classifyStatement(statement, newTables = new Set()) {
  const text = statement.replace(/;$/, "").trim();
  if (/^create table\b/i.test(text)) return null;
  if (/^create (?:type|extension)\b/i.test(text)) return null;
  if (/^create index\b/i.test(text)) return null;
  const unique = /^create unique index\b.*?\bon\s+(?:only\s+)?(\S+)/i.exec(text);
  if (unique) {
    return newTables.has(tableName(unique[1])) ? null : "唯一索引会挡住旧代码的写入";
  }
  if (/^do\b/i.test(text)) {
    const targets = [...text.matchAll(/alter table\s+(?:only\s+)?(\S+)\s+add constraint/gi)].map((m) => tableName(m[1]));
    const onlyConstraints = targets.length > 0 && !/\b(drop|update|delete|insert)\b/i.test(text);
    return onlyConstraints && targets.every((name) => newTables.has(name))
      ? null
      : "DO 块里的约束作用在已有表上，会挡住旧代码的写入";
  }
  const alter = /^alter table\s+(?:if exists\s+)?(?:only\s+)?(\S+)\s+(.*)$/i.exec(text);
  if (alter && newTables.has(tableName(alter[1]))) return null;
  if (alter) {
    const actions = alter[2].split(/,\s*(?=add\b|drop\b|alter\b|rename\b)/i);
    for (const action of actions) {
      const add = /^add\s+(?:column\s+)?(?:if not exists\s+)?(.*)$/i.exec(action.trim());
      if (!add || /^(constraint|primary|unique|foreign|check)\b/i.test(add[1])) {
        return "只允许 ADD COLUMN，约束、删除、重命名、改类型都不是 additive";
      }
      const definition = add[1];
      if (/\b(references|check|unique|primary key|generated)\b/i.test(definition)) {
        return "新增列不能带 REFERENCES / CHECK / UNIQUE / PRIMARY KEY";
      }
      if (/\bnot null\b/i.test(definition) && !/\bdefault\b/i.test(definition)) {
        return "新增 NOT NULL 列必须带 DEFAULT，否则旧代码无法写入";
      }
    }
    return null;
  }
  return `不在 additive 白名单内：${text.slice(0, 60)}`;
}

export function classifyMigrationSql(sql) {
  const violations = [];
  const statements = splitStatements(sql);
  const newTables = createdTables(statements);
  for (const statement of statements) {
    const reason = classifyStatement(statement, newTables);
    if (reason) violations.push(reason);
  }
  return { kind: violations.length === 0 ? ADDITIVE : BREAKING, violations };
}

export function readJournalTags(dir = MIGRATIONS_DIR) {
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8"));
  return [...journal.entries].sort((a, b) => a.idx - b.idx).map((entry) => String(entry.tag));
}

export function readMetadata(path = METADATA_PATH) {
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  return {
    migrations: parsed.migrations && typeof parsed.migrations === "object" ? parsed.migrations : {},
    allowBreaking: Array.isArray(parsed.allowBreaking) ? parsed.allowBreaking : [],
  };
}

/**
 * 校验元数据，返回错误列表（空表示通过）。
 * @param {{ tags: string[], metadata: ReturnType<typeof readMetadata>, readSql: (tag: string) => string, newTags?: string[] }} input
 */
export function lintMigrations({ tags, metadata, readSql, newTags = [] }) {
  const errors = [];
  const known = new Set(tags);
  for (const tag of Object.keys(metadata.migrations)) {
    if (!known.has(tag)) errors.push(`migration-metadata.json 含有 journal 里没有的迁移：${tag}`);
  }
  for (const tag of tags) {
    const declared = metadata.migrations[tag];
    if (declared !== ADDITIVE && declared !== BREAKING) {
      errors.push(`${tag} 没有在 migration-metadata.json 里声明 additive / breaking`);
      continue;
    }
    const actual = classifyMigrationSql(readSql(tag));
    if (declared === ADDITIVE && actual.kind === BREAKING) {
      errors.push(`${tag} 声明为 additive，但包含破坏性语句：${actual.violations.join("；")}`);
    }
    if (newTags.includes(tag) && actual.kind === BREAKING && !metadata.allowBreaking.includes(tag)) {
      errors.push(
        `${tag} 是新增的破坏性迁移（${actual.violations.join("；")}）。请拆成「扩展 → 新代码 → 收缩」三个版本；确需收缩时把它列入 allowBreaking`,
      );
    }
  }
  return errors;
}

function newMigrationTags(base) {
  const output = execFileSync(
    "git",
    ["diff", "--name-only", "--diff-filter=A", `${base}...HEAD`, "--", "packages/database/migrations"],
    { cwd: ROOT, encoding: "utf8" },
  );
  return output
    .split("\n")
    .map((line) => /migrations\/([^/]+)\.sql$/.exec(line.trim())?.[1])
    .filter(Boolean);
}

function main() {
  const baseIndex = process.argv.indexOf("--base");
  const base = baseIndex > 0 ? process.argv[baseIndex + 1] : null;
  const errors = lintMigrations({
    tags: readJournalTags(),
    metadata: readMetadata(),
    readSql: (tag) => {
      const file = join(MIGRATIONS_DIR, `${tag}.sql`);
      return existsSync(file) ? readFileSync(file, "utf8") : "";
    },
    newTags: base ? newMigrationTags(base) : [],
  });
  if (errors.length > 0) {
    for (const error of errors) console.error(`migration-lint: ${error}`);
    process.exit(1);
  }
  console.log("migration-lint: ok");
}

const invokedDirectly =
  typeof process.argv[1] === "string" &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) main();
