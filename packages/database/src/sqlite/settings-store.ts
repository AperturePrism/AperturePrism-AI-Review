/**
 * SQLite 单机版的设置读取层，值保持 PG 版的原始字符串语义。
 *
 * 对应 `packages/database/src/settings-store.ts` 与 `repository-settings.ts`：
 * `system_settings` 是全局键值表，`repository_settings` 以
 * (repository_id, key) 为主键保存仓库级覆盖。字符串的解析与默认值仍由
 * config 包的 settings-registry 负责，这里只做存取。
 */
import { and, asc, eq } from "drizzle-orm";
import type { SqliteDatabase } from "./client.js";
import { repositorySettings, systemSettings } from "./schema.js";

export type SqliteSettingsStore = {
  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, valueJson: string): Promise<void>;
  listSettings(): Promise<Map<string, string>>;
  getRepositorySetting(
    repositoryId: string,
    key: string,
  ): Promise<string | null>;
  /** value 传 null 表示删除覆盖、回落到全局设置。 */
  setRepositorySetting(
    repositoryId: string,
    key: string,
    value: string | null,
  ): Promise<void>;
  listRepositorySettings(repositoryId: string): Promise<Map<string, string>>;
};

export function createSqliteSettingsStore(
  db: SqliteDatabase,
): SqliteSettingsStore {
  return {
    async getSetting(key) {
      const [row] = await db
        .select({ value: systemSettings.value })
        .from(systemSettings)
        .where(eq(systemSettings.key, key))
        .limit(1);
      return row?.value ?? null;
    },

    async setSetting(key, valueJson) {
      await db
        .insert(systemSettings)
        .values({ key, value: valueJson })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value: valueJson, updatedAt: new Date() },
        });
    },

    async listSettings() {
      const rows = await db
        .select({ key: systemSettings.key, value: systemSettings.value })
        .from(systemSettings)
        .orderBy(asc(systemSettings.key));
      return new Map(rows.map((row) => [row.key, row.value]));
    },

    async getRepositorySetting(repositoryId, key) {
      const [row] = await db
        .select({ value: repositorySettings.value })
        .from(repositorySettings)
        .where(
          and(
            eq(repositorySettings.repositoryId, repositoryId),
            eq(repositorySettings.key, key),
          ),
        )
        .limit(1);
      return row?.value ?? null;
    },

    async setRepositorySetting(repositoryId, key, value) {
      if (value === null) {
        await db
          .delete(repositorySettings)
          .where(
            and(
              eq(repositorySettings.repositoryId, repositoryId),
              eq(repositorySettings.key, key),
            ),
          );
        return;
      }
      await db
        .insert(repositorySettings)
        .values({ repositoryId, key, value })
        .onConflictDoUpdate({
          target: [repositorySettings.repositoryId, repositorySettings.key],
          set: { value, updatedAt: new Date() },
        });
    },

    async listRepositorySettings(repositoryId) {
      const rows = await db
        .select({
          key: repositorySettings.key,
          value: repositorySettings.value,
        })
        .from(repositorySettings)
        .where(eq(repositorySettings.repositoryId, repositoryId))
        .orderBy(asc(repositorySettings.key));
      return new Map(rows.map((row) => [row.key, row.value]));
    },
  };
}
