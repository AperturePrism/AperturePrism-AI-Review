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

/**
 * 按文件名顺序执行 `migrations-sqlite/*.sql`，已执行的记录在
 * `__sqlite_migrations`，整体包在事务里，重复调用幂等。
 */
export function migrateSqlite(
  raw: DatabaseSync,
  migrationsDir: string = defaultMigrationsDir,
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
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const insert = raw.prepare(
    "INSERT INTO __sqlite_migrations (name, applied_at) VALUES (?, ?)",
  );

  const executed: string[] = [];
  raw.exec("BEGIN");
  try {
    for (const file of files) {
      if (applied.has(file)) continue;
      raw.exec(readFileSync(join(migrationsDir, file), "utf8"));
      insert.run(file, Date.now());
      executed.push(file);
    }
    raw.exec("COMMIT");
  } catch (error) {
    raw.exec("ROLLBACK");
    throw error;
  }
  return executed;
}
