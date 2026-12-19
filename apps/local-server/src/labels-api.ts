/**
 * 标签规则：对齐 `apps/api/src/commands/labels.ts`，数据落在本机 SQLite。
 *
 * - GET /label-rules → { items, prefixes }，首次为空时写入默认常用标签；
 * - PUT /label-rules → 新增或修改；label 为空表示删除该规则；
 * - DELETE /label-rules/<key> → 删除。
 *
 * 规则在 Issue 分析完成后用于给 GitHub Issue 打标签（见 analysis-handler）。
 */
import { randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { labelRules } from "@apertureprism/database/sqlite/schema";
import {
  DEFAULT_LABEL_RULES,
  LABEL_RULE_PREFIXES,
  type LabelRule,
} from "../../../packages/database/src/label-rules-core.js";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";

export async function readLabelRules(db: SqliteDatabase): Promise<LabelRule[]> {
  return db
    .select({
      key: labelRules.key,
      label: labelRules.label,
      enabled: labelRules.enabled,
    })
    .from(labelRules)
    .orderBy(asc(labelRules.key));
}

async function upsertRule(db: SqliteDatabase, rule: LabelRule): Promise<void> {
  await db
    .insert(labelRules)
    .values({ id: randomUUID(), ...rule })
    .onConflictDoUpdate({
      target: labelRules.key,
      set: { label: rule.label, enabled: rule.enabled, updatedAt: new Date() },
    });
}

export async function listLabelRules(
  db: SqliteDatabase,
): Promise<{ items: LabelRule[]; prefixes: readonly string[] }> {
  let items = await readLabelRules(db);
  if (items.length === 0) {
    for (const rule of DEFAULT_LABEL_RULES) {
      await upsertRule(db, { ...rule, enabled: true });
    }
    items = await readLabelRules(db);
  }
  return { items, prefixes: LABEL_RULE_PREFIXES };
}

export async function saveLabelRule(
  db: SqliteDatabase,
  body: Record<string, unknown>,
  actor = "local",
): Promise<{ status: "ok"; key: string; label: string; enabled: boolean }> {
  const key = typeof body.key === "string" ? body.key.trim() : "";
  const label = typeof body.label === "string" ? body.label.trim() : "";
  const enabled = body.enabled !== false;
  if (!key) throw new LocalApiError(400, "rule key required");
  if (label.length === 0) {
    await db.delete(labelRules).where(eq(labelRules.key, key));
  } else {
    await upsertRule(db, { key, label, enabled });
  }
  await recordAudit(db, {
    actor,
    action: label.length === 0 ? "label_rule.delete" : "label_rule.save",
    target: key,
    detail: { label, enabled },
  });
  return { status: "ok", key, label, enabled };
}

export async function deleteLabelRule(
  db: SqliteDatabase,
  key: string,
  actor = "local",
): Promise<{ status: "ok" }> {
  const trimmed = key.trim();
  if (!trimmed) throw new LocalApiError(400, "rule key required");
  const deleted = await db
    .delete(labelRules)
    .where(eq(labelRules.key, trimmed))
    .returning({ id: labelRules.id });
  if (deleted.length === 0) throw new LocalApiError(404, "not_found");
  await recordAudit(db, {
    actor,
    action: "label_rule.delete",
    target: trimmed,
    detail: {},
  });
  return { status: "ok" };
}
