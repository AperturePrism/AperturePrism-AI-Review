/**
 * 健康检查：存活探针不依赖数据库；就绪探针并行检查 PostgreSQL 与 Redis。
 * 调用示例：GET /health/live 或 GET /health/ready。
 */
import {
  checkDatabase,
  checkRedis,
} from "../../../../packages/database/src/index.js";
import { config, database, redis } from "../runtime.js";
import { loadSchemaManifest } from "../schema-manifest.js";
import { json } from "../utils/http.js";
import type { HttpRoute } from "../utils/routes.js";

/** 写探针的回滚标记：抛出它让事务回滚，不留下任何数据。 */
class SmokeRollback extends Error {}
let lastSmokeAt = 0;
const SMOKE_MIN_INTERVAL_MS = 2000;

/** 在一个会回滚的事务里写一行 system_settings：确认当前进程能读写当前 schema。 */
async function writeSmoke(): Promise<boolean> {
  try {
    await database.sql.begin(async (tx) => {
      await tx`insert into system_settings (key, value) values ('__smoke__', 'ok')
        on conflict (key) do update set value = excluded.value, updated_at = now()`;
      const rows = await tx`select value from system_settings where key = '__smoke__'`;
      if (rows[0]?.value !== "ok") throw new Error("smoke read-back mismatch");
      throw new SmokeRollback();
    });
  } catch (error) {
    return error instanceof SmokeRollback;
  }
  return false;
}

export const routes = [
  {
    path: "/health/live",
    methods: ["GET"],
    handle: (_request, response, id) => {
      json(response, 200, { status: "ok", service: "apertureprism-api" }, id);
    },
  },
  {
    // 回滚后的冒烟检查：就绪 + 一次会回滚的关键写入。失败说明旧版本读写不了当前库。
    path: "/health/smoke",
    methods: ["GET"],
    handle: async (_request, response, id) => {
      const now = Date.now();
      if (now - lastSmokeAt < SMOKE_MIN_INTERVAL_MS) {
        json(response, 429, { status: "busy" }, id);
        return;
      }
      lastSmokeAt = now;
      const [databaseHealth, wrote] = await Promise.all([
        checkDatabase(database.sql, config.healthCheckTimeoutMs),
        writeSmoke(),
      ]);
      const ok = databaseHealth.status === "ok" && wrote;
      json(response, ok ? 200 : 503, { status: ok ? "ok" : "error", write: wrote }, id);
    },
  },
  {
    path: "/health/ready",
    methods: ["GET"],
    handle: async (_request, response, id) => {
      // local 模式没有 Redis 依赖，直接报告进程内事件总线就绪。
      const [databaseHealth, redisHealth] = await Promise.all([
        checkDatabase(database.sql, config.healthCheckTimeoutMs),
        config.runtime === "local"
          ? Promise.resolve({ status: "ok" as const, mode: "in-process" })
          : checkRedis(redis, config.healthCheckTimeoutMs),
      ]);
      const ready =
        databaseHealth.status === "ok" && redisHealth.status === "ok";
      // 回滚决策要求旧镜像能声明自己的迁移集合：这里暴露 schemaVersion 与
      // 镜像声明的 migrations，清单缺失时明确报 null（未知 ≠ 空集合）。
      const manifest = loadSchemaManifest();
      json(
        response,
        ready ? 200 : 503,
        {
          status: ready ? "ok" : "error",
          dependencies: { database: databaseHealth, redis: redisHealth },
          schemaVersion: manifest?.schemaVersion ?? null,
          migrations: manifest?.migrations.map((item) => item.tag) ?? [],
        },
        id,
      );
    },
  },
] satisfies readonly HttpRoute[];
