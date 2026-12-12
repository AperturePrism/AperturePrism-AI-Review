/**
 * 模型账户与角色策略：对齐 `apps/api/src/commands/providers.ts` 的最小集合。
 *
 * - GET /providers → { policies, accounts }，accounts 只回 baseUrl/可用性，永不回密钥；
 * - POST /providers → 等价于 server 的 POST /setup/provider：加密保存密钥、
 *   持久化 base URL，并把候选写进各角色策略；
 * - POST /providers/delete → 删除账户并从策略候选中剔除。
 *
 * 本地模式没有 PG 的管理员/授权体系，token 已由 server 统一校验，这里按管理员处理。
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, like } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import {
  modelRolePolicies,
  providerAccounts,
  systemSettings,
} from "@apertureprism/database/sqlite/schema";
import { createCredentialCipher } from "../../../packages/config/src/credentials.js";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import { findProviderCredential } from "./local-store.js";

/** 与 server 端 SETUP_ROLES 保持一致（本地 worker 实际只读前两个）。 */
const SETUP_ROLES: readonly { role: string; version: string }[] = [
  { role: "issue_analysis", version: "issue-analysis-v1" },
  { role: "pr_review", version: "pr-review-v1" },
  { role: "duplicate_judgment", version: "duplicate-judgment-v1" },
  { role: "memory_consolidation", version: "memory-consolidation-v1" },
  { role: "expert_review", version: "expert-review-v1" },
  { role: "spam_detection", version: "spam-detection-v1" },
  { role: "issue_analysis_vision", version: "issue-analysis-v1" },
];

const BASE_URL_PREFIX = "model_provider_base_url:";

/**
 * 归一化用户填写的 Base URL（与 server 的 openAiApiRoot 相同）：
 * 去掉完整端点与尾斜杠，缺失时补 /v1。
 */
export function openAiApiRoot(rawBaseUrl: string): string {
  let base = rawBaseUrl.trim().replace(/\/+$/, "");
  base = base.replace(/\/(?:chat\/)?completions$/i, "");
  base = base.replace(/\/models$/i, "");
  base = base.replace(/\/+$/, "");
  if (!/\/v\d+$/i.test(base)) base = `${base}/v1`;
  return base;
}

function providerBaseUrlsFromEnv(
  env: NodeJS.ProcessEnv,
): Map<string, string> {
  const result = new Map<string, string>();
  const raw = env.MODEL_PROVIDER_BASE_URLS;
  if (!raw) return result;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return result;
    for (const [provider, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value === "string" && value.length > 0) {
        result.set(provider, value);
      }
    }
  } catch {
    // 非法 JSON 直接忽略，回退到数据库设置。
  }
  return result;
}

/** GET /providers —— 策略与账户概览（不含密钥）。 */
export async function listProviders(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  policies: {
    role: string;
    version: string;
    candidates: unknown;
    createdAt: Date;
  }[];
  accounts: {
    provider: string;
    name: string;
    baseUrl: string;
    available: boolean;
  }[];
}> {
  const [policies, accounts, baseRows] = await Promise.all([
    db
      .select({
        role: modelRolePolicies.role,
        version: modelRolePolicies.version,
        candidates: modelRolePolicies.candidates,
        createdAt: modelRolePolicies.createdAt,
      })
      .from(modelRolePolicies)
      .orderBy(asc(modelRolePolicies.role)),
    db
      .select({
        provider: providerAccounts.provider,
        name: providerAccounts.name,
        credential: providerAccounts.encryptedCredential,
      })
      .from(providerAccounts)
      .orderBy(asc(providerAccounts.provider)),
    db
      .select({ key: systemSettings.key, value: systemSettings.value })
      .from(systemSettings)
      .where(like(systemSettings.key, `${BASE_URL_PREFIX}%`)),
  ]);

  const baseByProvider = providerBaseUrlsFromEnv(env);
  for (const row of baseRows) {
    baseByProvider.set(row.key.slice(BASE_URL_PREFIX.length), row.value);
  }

  return {
    policies,
    accounts: accounts.map((account) => ({
      provider: account.provider,
      name: account.name,
      baseUrl: baseByProvider.get(account.provider) ?? "",
      available: account.credential.length > 0,
    })),
  };
}

/** POST /providers —— 保存 base URL + 模型 + 可选密钥，并更新角色策略。 */
export async function saveProvider(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv,
  body: Record<string, unknown>,
  actor = "local",
): Promise<{
  status: "ok";
  provider: string;
  accountName: string;
  model: string;
  policiesUpdated: number;
}> {
  const provider =
    typeof body.provider === "string" ? body.provider.trim() : "";
  const baseUrl =
    typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  const model = typeof body.model === "string" ? body.model.trim() : "";
  const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  const accountName =
    typeof body.accountName === "string" && body.accountName.trim().length > 0
      ? body.accountName.trim()
      : `${provider || "model"}-main`;

  if (!provider || !baseUrl || !model) {
    throw new LocalApiError(400, "provider, baseUrl and model required");
  }

  let sealed = "";
  if (apiKey.length > 0) {
    const masterKey = (env.CREDENTIAL_MASTER_KEY ?? "").trim();
    if (masterKey.length === 0) {
      throw new LocalApiError(400, "master_key_missing");
    }
    sealed = createCredentialCipher(masterKey).seal(apiKey);
  } else {
    // 留空表示不改密钥：本地网关可以完全无密钥，因此没有旧密文时存空串。
    const existing = await findProviderCredential(db, provider, accountName);
    sealed = existing ?? "";
  }

  const now = new Date();
  await db
    .insert(providerAccounts)
    .values({
      id: randomUUID(),
      provider,
      name: accountName,
      encryptedCredential: sealed,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [providerAccounts.provider, providerAccounts.name],
      set: { encryptedCredential: sealed, updatedAt: now },
    });

  const apiRoot = openAiApiRoot(baseUrl);
  await db
    .insert(systemSettings)
    .values({ key: `${BASE_URL_PREFIX}${provider}`, value: apiRoot })
    .onConflictDoUpdate({
      target: systemSettings.key,
      set: { value: apiRoot, updatedAt: now },
    });

  const newCandidate = { provider, model, accountName };
  let policiesUpdated = 0;
  for (const { role, version } of SETUP_ROLES) {
    const [current] = await db
      .select({ candidates: modelRolePolicies.candidates })
      .from(modelRolePolicies)
      .where(eq(modelRolePolicies.role, role))
      .orderBy(desc(modelRolePolicies.createdAt))
      .limit(1);
    const existing = Array.isArray(current?.candidates)
      ? (current.candidates as unknown[])
      : [];
    const merged = [
      newCandidate,
      ...existing.filter((entry) => {
        const value = entry as Record<string, unknown>;
        return !(
          value.provider === provider && value.accountName === accountName
        );
      }),
    ];
    await db
      .insert(modelRolePolicies)
      .values({ id: randomUUID(), role, version, candidates: merged })
      .onConflictDoUpdate({
        target: [modelRolePolicies.role, modelRolePolicies.version],
        set: { candidates: merged },
      });
    policiesUpdated += 1;
  }

  // 只记 provider/账户/模型；密钥（apiKey）与密文永不进入审计。
  await recordAudit(db, {
    actor,
    action: "provider.save",
    target: `${provider}/${accountName}`,
    detail: { model, policiesUpdated, keyChanged: apiKey.length > 0 },
  });
  return { status: "ok", provider, accountName, model, policiesUpdated };
}

/** POST /providers/delete —— 删除账户并从所有策略候选中剔除。 */
export async function deleteProvider(
  db: SqliteDatabase,
  body: Record<string, unknown>,
  actor = "local",
): Promise<{ status: "ok"; provider: string; accountName: string }> {
  const provider =
    typeof body.provider === "string" ? body.provider.trim() : "";
  const accountName =
    typeof body.accountName === "string" ? body.accountName.trim() : "";
  if (!provider || !accountName) {
    throw new LocalApiError(400, "provider and accountName required");
  }

  await db
    .delete(providerAccounts)
    .where(
      and(
        eq(providerAccounts.provider, provider),
        eq(providerAccounts.name, accountName),
      ),
    );
  const rows = await db
    .select({
      id: modelRolePolicies.id,
      candidates: modelRolePolicies.candidates,
    })
    .from(modelRolePolicies);
  for (const row of rows) {
    const candidates = Array.isArray(row.candidates)
      ? (row.candidates as unknown[])
      : [];
    const pruned = candidates.filter((entry) => {
      const value = entry as Record<string, unknown>;
      return !(
        value.provider === provider && value.accountName === accountName
      );
    });
    if (pruned.length === candidates.length) continue;
    await db
      .update(modelRolePolicies)
      .set({ candidates: pruned })
      .where(eq(modelRolePolicies.id, row.id));
  }

  await recordAudit(db, {
    actor,
    action: "provider.delete",
    target: `${provider}/${accountName}`,
    detail: {},
  });
  return { status: "ok", provider, accountName };
}
