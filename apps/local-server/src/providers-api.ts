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
import { describeTransportError } from "../../../packages/model-router/src/transport-error.js";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import { findProviderCredential, getSetting } from "./local-store.js";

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

/** 模型列表端点：与服务器模式的 `/setup/models` 拼法保持一致。 */
export function openAiModelsEndpoint(rawBaseUrl: string): string {
  return `${openAiApiRoot(rawBaseUrl)}/models`;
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

/** 模型列表探活默认超时/体积上限，与服务器模式的 `/setup/models` 一致。 */
const MODEL_LIST_TIMEOUT_MS = 15_000;
const MODEL_LIST_MAX_BYTES = 2 * 1024 * 1024;

/**
 * POST /setup/models —— 代理 OpenAI 兼容的 `/models`，供模型页下拉选择。
 *
 * 不落库：新密钥只在本次探活使用；沿用已保存账号时，旧密钥只允许访问
 * 该账号已保存的 Base URL（禁止跟随跳转换成别的接收方）。
 */
export async function probeProviderModels(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv,
  body: Record<string, unknown>,
): Promise<{ status: "ok"; models: string[] }> {
  let baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  let apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
  let savedCredential = false;

  if (apiKey.length === 0) {
    const provider =
      typeof body.provider === "string" ? body.provider.trim() : "";
    const accountName =
      typeof body.accountName === "string" ? body.accountName.trim() : "";
    if (!provider || !accountName) {
      throw new LocalApiError(
        400,
        "base_url_and_api_key_required",
        "请填写 Base URL 与 API Key，或选择已保存的账号",
      );
    }
    const [account] = await db
      .select({ credential: providerAccounts.encryptedCredential })
      .from(providerAccounts)
      .where(
        and(
          eq(providerAccounts.provider, provider),
          eq(providerAccounts.name, accountName),
        ),
      )
      .limit(1);
    if (!account) {
      throw new LocalApiError(
        404,
        "provider_account_not_found",
        "已保存的模型账号不存在，请刷新后重试",
      );
    }
    const savedBaseUrl =
      (await getSetting(db, `${BASE_URL_PREFIX}${provider}`)) ??
      providerBaseUrlsFromEnv(env).get(provider) ??
      "";
    if (savedBaseUrl.length === 0) {
      throw new LocalApiError(
        400,
        "provider_base_url_missing",
        "该账号尚未保存 Base URL，请先保存地址",
      );
    }
    if (
      baseUrl.length > 0 &&
      openAiApiRoot(baseUrl) !== openAiApiRoot(savedBaseUrl)
    ) {
      throw new LocalApiError(
        400,
        "saved_provider_url_changed",
        "Base URL 已修改；请先保存该账号，或输入新 API Key 验证新地址",
      );
    }
    if (account.credential.length > 0) {
      const masterKey = (env.CREDENTIAL_MASTER_KEY ?? "").trim();
      if (masterKey.length === 0) {
        throw new LocalApiError(
          503,
          "master_key_missing",
          "缺少 CREDENTIAL_MASTER_KEY，无法读取已保存的 API Key",
        );
      }
      try {
        apiKey = createCredentialCipher(masterKey).open(account.credential);
      } catch {
        throw new LocalApiError(
          503,
          "saved_credential_unavailable",
          "无法读取已保存的 API Key，请检查凭据配置或替换密钥",
        );
      }
    }
    baseUrl = savedBaseUrl;
    savedCredential = true;
  }

  if (baseUrl.length === 0) {
    throw new LocalApiError(
      400,
      "base_url_and_api_key_required",
      "请填写 Base URL 与 API Key",
    );
  }
  const models = await readProviderModels(baseUrl, apiKey, { savedCredential });
  return { status: "ok", models };
}

/**
 * 读取上游模型列表：完整响应受超时和大小限制；供应商回显 Authorization
 * 时也不会把密钥带回本地界面。
 */
export async function readProviderModels(
  baseUrl: string,
  apiKey: string,
  options: { savedCredential?: boolean; timeoutMs?: number } = {},
): Promise<string[]> {
  let endpoint: URL;
  try {
    endpoint = new URL(openAiModelsEndpoint(baseUrl));
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    )
      throw new Error("invalid URL");
  } catch {
    throw new LocalApiError(
      400,
      "invalid_provider_url",
      "Base URL 需为不带用户名、密码或查询参数的 HTTP(S) 地址",
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? MODEL_LIST_TIMEOUT_MS,
  );
  try {
    const res = await fetch(endpoint, {
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      // 旧密钥只能交给已保存的地址，不能跟随跳转换一个接收方。
      ...(options.savedCredential ? { redirect: "error" as const } : {}),
      signal: controller.signal,
    });
    const reader = res.body?.getReader();
    let body = "";
    if (reader) {
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > MODEL_LIST_MAX_BYTES)
            throw new LocalApiError(
              502,
              "models_response_too_large",
              "模型列表响应过大",
            );
          chunks.push(part.value);
        }
        body = Buffer.concat(chunks).toString("utf8");
      } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }
    }
    if (!res.ok) {
      throw new LocalApiError(
        502,
        "models_request_failed",
        `请检查供应商地址、密钥和访问权限（上游状态 ${res.status}）`,
      );
    }
    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch {
      throw new LocalApiError(
        502,
        "invalid_models_response",
        "供应商未返回有效的模型列表 JSON",
      );
    }
    const rows =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as { data?: unknown }).data
        : undefined;
    if (!Array.isArray(rows) || rows.length > 10_000)
      throw new LocalApiError(
        502,
        "invalid_models_response",
        "供应商返回的模型列表格式不正确",
      );
    const ids: string[] = rows.flatMap((row) =>
      row &&
      typeof row === "object" &&
      typeof (row as { id?: unknown }).id === "string" &&
      (row as { id: string }).id.trim()
        ? [(row as { id: string }).id]
        : [],
    );
    // 成功状态也可能把 Authorization 误放入模型 id；含完整密钥的条目一律丢弃。
    const models = ids.filter(
      (id) => apiKey.length === 0 || !id.includes(apiKey),
    );
    if (ids.length > 0 && models.length === 0)
      throw new LocalApiError(
        502,
        "models_credential_echo",
        "供应商模型列表包含凭据内容，已拒绝显示；请检查供应商响应",
      );
    return [...new Set(models)].sort();
  } catch (error) {
    if (error instanceof LocalApiError) throw error;
    // 到底是 DNS、TLS、代理还是超时，只有底层 errno 说得清；
    // 这里把它带进提示（仍然不含密钥），否则用户只能看到「无法连接」。
    const described = describeTransportError(error, 160);
    const detail =
      apiKey.length > 0
        ? described.split(apiKey).join("[REDACTED]")
        : described;
    const aborted = controller.signal.aborted;
    throw new LocalApiError(
      502,
      aborted ? "models_fetch_timeout" : "models_fetch_failed",
      aborted
        ? `请求供应商模型列表超时：${detail}`
        : `无法连接供应商模型列表（${detail}），请检查地址及网络`,
    );
  } finally {
    clearTimeout(timer);
  }
}
