/**
 * 在线更新入口：查询状态、管理员查看历史、发起更新与回滚。
 * 调用示例：GET /update/status；POST /update/apply；
 *           GET /update/rollback/plan；POST /update/rollback。
 */
import {
  handleUpdateStatus,
  handleUpdateReleases,
  handleUpdateHistory,
  handleUpdateApply,
} from "../update.js";
import { handleRollbackPlan, handleUpdateRollback } from "../rollback.js";
import { audit } from "../identity.js";
import { database } from "../runtime.js";
import type { HttpRoute } from "../utils/routes.js";

export const routes = [
  {
    path: "/update/status",
    methods: ["GET"],
    handle: (request, response, id) =>
      handleUpdateStatus(
        response,
        id,
        database.db,
        new URL(request.url ?? "/", "http://localhost").searchParams.get("prerelease") === "true",
      ),
  },
  {
    path: "/update/releases",
    methods: ["GET"],
    handle: (request, response, id) =>
      handleUpdateReleases(
        response,
        id,
        new URL(request.url ?? "/", "http://localhost").searchParams.get("prerelease") === "true",
      ),
  },
  {
    path: "/update/history",
    methods: ["GET"],
    admin: true,
    handle: (_request, response, id) =>
      handleUpdateHistory(response, id, database.db),
  },
  {
    path: "/update/apply",
    methods: ["POST"],
    admin: true,
    handle: (request, response, id) =>
      handleUpdateApply(request, response, id, true, database.db, (detail) =>
        audit(request, "update.apply", undefined, detail),
      ),
  },
  {
    // 回滚前先看两个计划的检查结果，WebUI 据此禁用不兼容的兼容回滚。
    path: "/update/rollback/plan",
    methods: ["GET"],
    admin: true,
    handle: (request, response, id) =>
      handleRollbackPlan(request, response, id, true, database.db),
  },
  {
    path: "/update/rollback",
    methods: ["POST"],
    admin: true,
    handle: (request, response, id) =>
      handleUpdateRollback(
        request,
        response,
        id,
        true,
        database.db,
        (detail) => audit(request, "update.rollback", undefined, detail),
      ),
  },
] satisfies readonly HttpRoute[];
