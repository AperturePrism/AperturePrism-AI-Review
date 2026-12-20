/**
 * 本地模式的全局设置读写：契约与 `apps/api/src/commands/settings.ts` 的
 * GET / PUT /settings 保持一致，数据存 SQLite 的 system_settings。
 *
 * 注册表、默认值与校验全部来自 packages/config，避免本地/服务器两套口径。
 * 本地没有密钥轮换与管理员审计，因此只做「读取生效值 / 保存覆盖 / 清除覆盖」。
 */
import { asc, eq } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { systemSettings } from "@apertureprism/database/sqlite/schema";
import {
  BOOLEAN_DEFAULTS,
  DEFAULT_GLOBAL_REVIEW_RULES_LIMIT_TIER,
  KNOWN_SETTING_KEYS,
  SECRET_SETTING_KEYS,
  getSettingSpec,
  validateSettingValue,
} from "../../../packages/config/src/settings-registry.js";
import { DEFAULT_ISSUE_RESULT_SECTIONS_VALUE } from "../../../packages/issue-analysis/src/prompt.js";
import { DEFAULT_MIN_CHANGE_RATIO } from "../../../packages/issue-analysis/src/reanalyze.js";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import { listSettingValues } from "./local-store.js";

/** 与 server 的 GET /settings 保持一致的设置项结构。 */
export type LocalSettingItem = {
  key: string;
  group: string;
  kind: string;
  label: string;
  hint: string;
  secret: boolean;
  repoScoped: boolean;
  hotReload: string;
  options?: readonly string[];
  multiline?: boolean;
  maxLength?: number;
  source: "database" | "env" | "default";
  value: string;
  envConfigured: boolean;
  envVar: string | null;
  defaultValue: string;
  hasValue: boolean;
  updatedAt: Date | null;
};

/** 与 server 一致：这些键只能走专用接口，通用 /settings 不读也不写。 */
const DEDICATED_SETTING_KEYS = new Set([
  "review_rules_global",
  "github_app_private_key",
]);

function settingEnvValue(
  env: NodeJS.ProcessEnv,
  key: string,
): string | undefined {
  const spec = getSettingSpec(key);
  if (!spec?.envVar) return undefined;
  const raw = env[spec.envVar];
  return raw === undefined || raw.trim().length === 0 ? undefined : raw;
}

/**
 * 应用默认值（字符串形式），用于「应用默认：…」提示。
 * 布尔默认唯一的来源是 BOOLEAN_DEFAULTS；其余非空默认与服务器端一致。
 */
export function localSettingDefaultValue(
  key: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const spec = getSettingSpec(key);
  if (spec?.kind === "boolean") {
    const fallback = BOOLEAN_DEFAULTS[key];
    return fallback === undefined ? "false" : String(fallback);
  }
  if (key === "spam_handling") return "close";
  if (key === "pr_auto_merge_method") return "squash";
  if (key === "review_rules_global_tier")
    return DEFAULT_GLOBAL_REVIEW_RULES_LIMIT_TIER;
  if (key === "issue_reanalyze_min_change")
    return String(DEFAULT_MIN_CHANGE_RATIO);
  if (key === "issue_prompt_version") return "v9";
  if (key === "issue_prompt_mode") return "adaptive";
  if (key === "issue_result_sections")
    return DEFAULT_ISSUE_RESULT_SECTIONS_VALUE;
  if (key === "embedding_model")
    return (env.EMBEDDING_MODEL ?? "").trim() || "text-embedding-3-small";
  if (key === "qq_official_intents") return String(1 << 25);
  if (key === "log_level") return (env.LOG_LEVEL ?? "").trim() || "info";
  return "";
}

/** 读取全部已知设置项（含默认值、来源与生效值）。 */
export async function listSettings(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ items: LocalSettingItem[] }> {
  const rows = await db
    .select({
      key: systemSettings.key,
      value: systemSettings.value,
      updatedAt: systemSettings.updatedAt,
    })
    .from(systemSettings)
    .orderBy(asc(systemSettings.key));
  const byKey = new Map(rows.map((row) => [row.key, row]));

  const items = KNOWN_SETTING_KEYS.filter(
    (key) => !DEDICATED_SETTING_KEYS.has(key),
  ).map((key): LocalSettingItem => {
    const spec = getSettingSpec(key);
    const row = byKey.get(key);
    const envValue = settingEnvValue(env, key);
    const dbValue = row?.value?.trim().length ? row.value : undefined;
    const source: LocalSettingItem["source"] =
      dbValue !== undefined ? "database" : envValue !== undefined ? "env" : "default";
    const resolved = dbValue ?? envValue;
    const secret = SECRET_SETTING_KEYS.has(key);
    const defaultValue = localSettingDefaultValue(key, env);
    const effective =
      resolved === undefined
        ? defaultValue
        : secret
          ? "••••••••"
          : resolved;
    return {
      key,
      group: spec?.group ?? "ops",
      kind: spec?.kind ?? "string",
      label: spec?.label ?? key,
      hint: key === "repo_rules_enabled"
        ? "开启后，分析时会同时使用本机为该仓库保存的规则文件。"
        : spec?.hint ?? "",
      secret,
      repoScoped: spec?.repoScoped ?? false,
      hotReload: spec?.hotReload ?? "poll",
      ...(spec?.options ? { options: spec.options } : {}),
      ...(spec?.multiline ? { multiline: true } : {}),
      ...(spec?.maxLength !== undefined ? { maxLength: spec.maxLength } : {}),
      source,
      value: effective,
      envConfigured: envValue !== undefined,
      envVar: spec?.envVar ?? null,
      defaultValue,
      hasValue: dbValue !== undefined,
      updatedAt: row?.updatedAt ?? null,
    };
  });
  return { items };
}

/** PUT /settings：value 为 null 表示清除覆盖，字符串则校验后写入。 */
export async function saveSetting(
  db: SqliteDatabase,
  body: Record<string, unknown>,
  actor = "local",
): Promise<Record<string, unknown>> {
  const key = typeof body.key === "string" ? body.key : "";
  if (!key || !getSettingSpec(key)) {
    throw new LocalApiError(400, "unsupported_setting_key");
  }
  if (DEDICATED_SETTING_KEYS.has(key)) {
    throw new LocalApiError(400, "dedicated_settings_endpoint_required");
  }

  if (body.value === null) {
    await db.delete(systemSettings).where(eq(systemSettings.key, key));
    await recordAudit(db, {
      actor,
      action: "settings.update",
      target: key,
      detail: { cleared: true },
    });
    return { status: "ok", key, cleared: true, rolledBack: false };
  }

  const value = typeof body.value === "string" ? body.value : "";
  const invalid = validateSettingValue(key, value);
  if (invalid) {
    throw new LocalApiError(400, "invalid_setting_value", invalid);
  }

  const now = new Date();
  await db
    .insert(systemSettings)
    .values({ key, value })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: { value, updatedAt: now },
    });
  // 密钥类设置只留「改过」，值本身不落审计。
  await recordAudit(db, {
    actor,
    action: "settings.update",
    target: key,
    detail: { value: SECRET_SETTING_KEYS.has(key) ? "[REDACTED]" : value },
  });
  return { status: "ok", key, rotated: false };
}

/** 自动合并与结果页共用：一次读出需要的全局键。 */
export async function readGlobalSettingValues(
  db: SqliteDatabase,
  keys: readonly string[],
): Promise<Map<string, string>> {
  return listSettingValues(db, keys);
}
