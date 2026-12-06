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
