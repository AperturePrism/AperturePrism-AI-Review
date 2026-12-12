/**
 * 本地单机模式的审计日志：GET /audit?limit=&offset=[&action=&actor=&since=&until=]。
 * 返回结构与服务器端一致（items/total），仅管理员可读。
 * @example const page = await fetchLocalAuditLog({ limit: 20 });
 */
import type { AuditEntry } from "./audit";
import { getJson } from "./http";

export type LocalAuditQuery = {
  limit?: number;
  offset?: number;
  action?: string;
  actor?: string;
  /** 起始时间（含），ISO 字符串。 */
  since?: string;
  /** 结束时间（含），ISO 字符串。 */
  until?: string;
};

export type LocalAuditPage = {
  items: AuditEntry[];
  total: number;
  nextOffset?: number;
};

function buildQuery(query: LocalAuditQuery): string {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set("limit", String(query.limit));
  if (query.offset !== undefined) params.set("offset", String(query.offset));
  for (const key of ["action", "actor", "since", "until"] as const) {
    const value = query[key]?.trim();
    if (value) params.set(key, value);
  }
  const serialized = params.toString();
  return serialized === "" ? "" : `?${serialized}`;
}

/** 读取审计分页；响应缺少 total 时按当前页长度回落，避免页面显示 NaN。 */
export async function fetchLocalAuditLog(
  query: LocalAuditQuery = {},
): Promise<LocalAuditPage> {
  const data = (await getJson(`/audit${buildQuery(query)}`)) as {
    items?: AuditEntry[];
    total?: number;
    nextOffset?: number;
  };
  const items = data.items ?? [];
  return {
    items,
    total: typeof data.total === "number" ? data.total : items.length,
    ...(typeof data.nextOffset === "number"
      ? { nextOffset: data.nextOffset }
      : {}),
  };
}
