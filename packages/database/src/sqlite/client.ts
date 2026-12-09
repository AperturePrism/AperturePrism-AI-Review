import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { drizzle, type SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema.js";

export type SqliteDatabase = SqliteRemoteDatabase<typeof schema>;

export type SqliteClient = {
  db: SqliteDatabase;
  raw: DatabaseSync;
  close: () => void;
};

export function createSqliteDatabase(file: string): SqliteClient {
  const raw = new DatabaseSync(file);
  raw.exec("PRAGMA foreign_keys = ON");
  raw.exec("PRAGMA busy_timeout = 5000");
  raw.exec("PRAGMA synchronous = NORMAL");
  if (file !== ":memory:") {
    raw.exec("PRAGMA journal_mode = WAL");
    // 数据库里可能存密码哈希/会话/加密凭据：POSIX 下仅当前用户可读写。
    if (process.platform !== "win32") {
      for (const target of [file, `${file}-wal`, `${file}-shm`]) {
        try {
          chmodSync(target, 0o600);
        } catch {
          // 文件可能尚未创建（WAL/SHM）；创建后的下一轮会收紧。
        }
      }
    }
  }

  const db = drizzle(
    async (query, params, method) => {
      const stmt = raw.prepare(query);
      const values = params as SQLInputValue[];
      stmt.setReturnArrays(true);
      if (method === "run") {
        stmt.run(...values);
        return { rows: [] };
      }
      if (method === "get") {
        const row = stmt.get(...values);
        return { rows: (row ?? undefined) as unknown as never[] };
      }
      return { rows: stmt.all(...values) as unknown as never[] };
    },
    { schema },
  );

  return {
    db,
    raw,
    close: () => raw.close(),
  };
}
