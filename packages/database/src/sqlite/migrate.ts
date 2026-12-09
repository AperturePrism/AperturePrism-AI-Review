import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

const defaultMigrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "migrations-sqlite",
);

export type SqliteMigration = {
  name: string;
  sql: string;
};

/**
 * 按名称顺序执行给定的迁移，已执行的记录在 `__sqlite_migrations`，
 * 整体包在事务里，重复调用幂等。
 *
 * 纯函数版本，供无法读取迁移文件的打包产物使用。
 */
export function applySqliteMigrations(
  raw: DatabaseSync,
  migrations: readonly SqliteMigration[],
): string[] {
  raw.exec(
    `CREATE TABLE IF NOT EXISTS __sqlite_migrations (
      name TEXT PRIMARY KEY NOT NULL,
      applied_at INTEGER NOT NULL
    )`,
  );
  const applied = new Set(
    raw
      .prepare("SELECT name FROM __sqlite_migrations")
      .all()
      .map((row) => String(row.name)),
  );
  const ordered = [...migrations].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const insert = raw.prepare(
    "INSERT INTO __sqlite_migrations (name, applied_at) VALUES (?, ?)",
  );

  const executed: string[] = [];
  raw.exec("BEGIN");
  try {
    for (const migration of ordered) {
      if (applied.has(migration.name)) continue;
      raw.exec(migration.sql);
      insert.run(migration.name, Date.now());
      executed.push(migration.name);
    }
    raw.exec("COMMIT");
  } catch (error) {
    raw.exec("ROLLBACK");
    throw error;
  }
  return executed;
}

/**
 * 读取 `migrations-sqlite/*.sql` 并交给 `applySqliteMigrations` 执行。
 */
export function migrateSqlite(
  raw: DatabaseSync,
  migrationsDir: string = defaultMigrationsDir,
): string[] {
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const migrations = files.map((file) => ({
    name: file,
    sql: readFileSync(join(migrationsDir, file), "utf8"),
  }));
  return applySqliteMigrations(raw, migrations);
}
