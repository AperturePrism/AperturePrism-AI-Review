import { and, asc, eq } from "drizzle-orm";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "./schema.js";
import { DEFAULT_LABEL_RULES, type LabelRule } from "./label-rules-core.js";

export {
  DEFAULT_LABEL_RULES,
  LABEL_RULE_PREFIXES,
  labelsForAnalysis,
  type AnalysisFields,
  type LabelRule,
} from "./label-rules-core.js";

type Database = PostgresJsDatabase<typeof schema>;

/** 写入默认标签规则（幂等，仅在表为空时调用）。 */
export async function seedDefaultLabelRules(db: Database): Promise<void> {
  for (const rule of DEFAULT_LABEL_RULES) {
    await upsertLabelRule(db, {
      key: rule.key,
      label: rule.label,
      enabled: true,
    });
  }
}

export async function listLabelRules(db: Database): Promise<LabelRule[]> {
  const rows = await db
    .select({
      key: schema.labelRules.key,
      label: schema.labelRules.label,
      enabled: schema.labelRules.enabled,
    })
    .from(schema.labelRules)
    .orderBy(asc(schema.labelRules.key));
  return rows;
}

/** Upserts a rule keyed on `key`; an empty `label` deletes the rule. */
export async function upsertLabelRule(
  db: Database,
  input: { key: string; label: string; enabled: boolean },
): Promise<void> {
  if (input.key.trim().length === 0) throw new Error("label rule key is empty");
  if (input.label.trim().length === 0) {
    await db.delete(schema.labelRules).where(eq(schema.labelRules.key, input.key));
    return;
  }
  await db
    .insert(schema.labelRules)
    .values({
      key: input.key.trim(),
      label: input.label.trim(),
      enabled: input.enabled,
    })
    .onConflictDoUpdate({
      target: schema.labelRules.key,
      set: {
        label: input.label.trim(),
        enabled: input.enabled,
        updatedAt: new Date(),
      },
    });
}

export async function deleteLabelRule(db: Database, key: string): Promise<boolean> {
  const deleted = await db
    .delete(schema.labelRules)
    .where(and(eq(schema.labelRules.key, key)))
    .returning({ id: schema.labelRules.id });
  return deleted.length > 0;
}

/**
 * 把 worker 实际打到 GitHub Issue 的标签同步进本地标签配置（issue #31）。
 * 只补录「本地还没有对应标签」的模型建议标签，避免与既有规则重复；key 统一用
 * `label:<name>`，该前缀不参与 rules 匹配（labelsForAnalysis 只认
 * category/severity/priority/quality），仅让 WebUI「标签配置」页能看到 bot 打过的标签。
 * 幂等；读取失败时静默跳过，不影响打标主流程。
 */
export async function syncAppliedLabels(
  db: Database,
  labels: readonly string[],
): Promise<void> {
  if (labels.length === 0) return;
  let existingLabels: Set<string>;
  try {
    const rules = await listLabelRules(db);
    existingLabels = new Set(rules.map((rule) => rule.label.trim().toLowerCase()));
  } catch {
    return;
  }
  for (const raw of labels) {
    const name = raw.trim();
    if (!name || existingLabels.has(name.toLowerCase())) continue;
    existingLabels.add(name.toLowerCase());
    await upsertLabelRule(db, {
      key: `label:${name}`,
      label: name,
      enabled: true,
    });
  }
}
