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

export const routes = [
  {
    path: "/health/live",
    methods: ["GET"],
    handle: (_request, response, id) => {
      json(response, 200, { status: "ok", service: "apertureprism-api" }, id);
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
