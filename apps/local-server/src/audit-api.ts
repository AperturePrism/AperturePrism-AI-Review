/**
 * 本地模式的审计日志：镜像 `apps/api/src/commands/users.ts` 的 GET /audit 契约。
 *
 * - 记录本地写操作（设置、Provider、仓库、扫描、机器人、备份、登录/token 变更）；
 * - 返回结构 { items } 与服务器端一致（id/actor/action/target/detail/ip/createdAt）；
 * - detail 写入前统一脱敏，PAT、密钥与令牌不会进入审计表。
 *
 * 本地只有回环请求，ip 恒为空；actor 由调用方传入（本机 token 为 local）。
 */
import { randomUUID } from "node:crypto";
import { and, count, desc, eq, gte, lte, type SQL } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { auditLogs } from "@apertureprism/database/sqlite/schema";
import { redactDiagnosticValue } from "../../../packages/observability/src/redaction.js";
import { LocalApiError } from "./api-error.js";

/** 与服务器端一致的默认/最大条数。 */
const AUDIT_DEFAULT_LIMIT = 50;
const AUDIT_MAX_LIMIT = 200;
const DETAIL_MAX_STRING = 200;
const DETAIL_MAX_ITEMS = 20;
const DETAIL_MAX_DEPTH = 4;

export type AuditEntry = {
  id: string;
  actor: string;
  action: string;
  target: string | null;
  detail: Record<string, unknown>;
  ip: string | null;
  createdAt: Date;
};

export type AuditInput = {
  actor: string;
  action: string;
  target?: string | null;
  detail?: unknown;
  ip?: string | null;
};

/**
 * 写前脱敏：键名命中凭据词（token/password/secret/apiKey…）直接替换，
 * 字符串按令牌规则清洗并截断，避免把 PAT 或密钥写进审计表。
 */
export function sanitizeAuditDetail(detail: unknown): Record<string, unknown> {
  if (detail === undefined || detail === null) return {};
  const redacted = redactDiagnosticValue(detail, {
    maxDepth: DETAIL_MAX_DEPTH,
    maxStringLength: DETAIL_MAX_STRING,
    maxItems: DETAIL_MAX_ITEMS,
  });
  if (typeof redacted !== "object" || redacted === null || Array.isArray(redacted))
    return {};
  // 脱敏实现返回 null 原型对象；转成普通对象再交给 drizzle 的 insert 包装。
  return { ...(redacted as Record<string, unknown>) };
}

/** 追加一条审计记录；失败向上抛出，避免「写了但没留痕」。 */
export async function recordAudit(
  db: SqliteDatabase,
  input: AuditInput,
): Promise<void> {
  const target = input.target?.trim() ?? "";
  // drizzle 的 sqlite insert 不接受显式的 null 值，缺失字段直接省略。
  await db.insert(auditLogs).values({
    id: randomUUID(),
    actor: input.actor.trim() || "local",
    action: input.action,
    detail: sanitizeAuditDetail(input.detail),
    createdAt: new Date(),
    ...(target === "" ? {} : { target }),
    ...(input.ip ? { ip: input.ip } : {}),
  });
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw.trim() === "") return AUDIT_DEFAULT_LIMIT;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1 || value > AUDIT_MAX_LIMIT) {
    throw new LocalApiError(400, "invalid_limit");
  }
  return value;
}

function parseOffset(raw: string | null): number {
  if (raw === null || raw.trim() === "") return 0;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 0) {
    throw new LocalApiError(400, "invalid_offset");
  }
  return value;
}

/** 时间过滤只接受可解析的 ISO/日期字符串，无法解析按 400 拒绝。 */
function parseInstant(raw: string | null, reason: string): Date | null {
  if (raw === null || raw.trim() === "") return null;
  const parsed = new Date(raw.trim());
  if (!Number.isFinite(parsed.getTime())) {
    throw new LocalApiError(400, reason);
  }
  return parsed;
}

/**
 * GET /audit?limit=&offset=[&action=&actor=&since=&until=] —— 最新在前。
 * 返回 items/total（与 WebUI 分页控件一致）与满页时的 nextOffset。
 */
export async function listAuditLogs(
  db: SqliteDatabase,
  searchParams: URLSearchParams,
): Promise<{
  items: AuditEntry[];
  total: number;
  nextOffset?: number;
}> {
  const limit = parseLimit(searchParams.get("limit"));
  const offset = parseOffset(searchParams.get("offset"));
  const action = searchParams.get("action")?.trim() ?? "";
  const actor = searchParams.get("actor")?.trim() ?? "";
  const since = parseInstant(searchParams.get("since"), "invalid_since");
  const until = parseInstant(searchParams.get("until"), "invalid_until");

  const conditions = [
    action === "" ? undefined : eq(auditLogs.action, action),
    actor === "" ? undefined : eq(auditLogs.actor, actor),
    since === null ? undefined : gte(auditLogs.createdAt, since),
    until === null ? undefined : lte(auditLogs.createdAt, until),
  ].filter((value): value is SQL => value !== undefined);
  const where = conditions.length === 0 ? undefined : and(...conditions);

  const rows = await db
    .select({
      id: auditLogs.id,
      actor: auditLogs.actor,
      action: auditLogs.action,
      target: auditLogs.target,
      detail: auditLogs.detail,
      ip: auditLogs.ip,
      createdAt: auditLogs.createdAt,
    })
    .from(auditLogs)
    .where(where)
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(limit)
    .offset(offset);

  const totals = await db
    .select({ value: count() })
    .from(auditLogs)
    .where(where);
  const total = Number(totals[0]?.value ?? 0);

  // 历史记录可能由旧版本写入非对象 detail；读出时统一归一。
  const items: AuditEntry[] = rows.map((row) => ({
    ...row,
    detail: sanitizeAuditDetail(row.detail),
  }));

  return items.length === limit
    ? { items, total, nextOffset: offset + limit }
    : { items, total };
}
