/**
 * 本地模式模型解析：优先读 SQLite 的角色策略 / provider 账号 / 系统设置，
 * 缺失时回退环境变量 LOCAL_LLM_*。只返回适配器与候选，不发起任何请求。
 */
import { createCredentialCipher } from "../../../packages/config/src/credentials.js";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import type {
  ModelCandidate,
  ModelProviderAdapter,
} from "../../../packages/domain/src/index.js";
import { createLocalGatewayAdapter } from "../../../packages/model-router/src/local-gateway.js";
import { readModelConnectTimeoutMs } from "../../../packages/model-router/src/transport.js";
import {
  findLatestModelPolicy,
  findProviderCredential,
  getSetting,
  setSetting,
} from "./local-store.js";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";

export type ModelRuntime = {
  configured: boolean;
  source: "environment" | "database" | null;
  provider: string | null;
  model: string | null;
  candidates: ModelCandidate[];
  adapters: Map<string, ModelProviderAdapter>;
  /** 未配置时的人读原因（不含密钥）。 */
  missing: string[];
};

/** GitHub PAT 加密后存放的系统设置键。 */
export const GITHUB_PAT_SETTING_KEY = "github.pat";

/** PAT 长度上限（GitHub 细粒度/经典令牌远小于该值）。 */
export const GITHUB_PAT_MAX_LENGTH = 512;

function readGithubPatFromEnv(env: NodeJS.ProcessEnv): string | null {
  const value = (env.GITHUB_PAT ?? "").trim();
  return value.length > 0 ? value : null;
}

/**
 * 读取 GitHub PAT：数据库（解密）优先，缺失或无法解密时回退 env GITHUB_PAT。
 * 所有 worker / API 共用这一个入口，保证 PAT 只在一处落库、解密。
 */
export async function readGithubPat(
  db: SqliteDatabase | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (db) {
    const sealed = await getSetting(db, GITHUB_PAT_SETTING_KEY);
    if (sealed !== null && sealed.length > 0) {
      const masterKey = (env.CREDENTIAL_MASTER_KEY ?? "").trim();
      if (masterKey.length > 0) {
        try {
          const value = createCredentialCipher(masterKey).open(sealed).trim();
          if (value.length > 0) return value;
        } catch {
          // 主密钥不匹配/密文损坏：回退 env，避免本地服务因旧数据不可用。
        }
      }
    }
  }
  return readGithubPatFromEnv(env);
}

/** 校验并加密保存 PAT；响应/异常都不会包含明文或密文。 */
export async function saveGithubPat(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv,
  rawPat: unknown,
  actor = "local",
): Promise<void> {
  const pat = typeof rawPat === "string" ? rawPat.trim() : "";
  if (pat.length === 0) {
    throw new LocalApiError(400, "pat_required");
  }
  if (pat.length > GITHUB_PAT_MAX_LENGTH) {
    throw new LocalApiError(400, "pat_too_long");
  }
  const masterKey = (env.CREDENTIAL_MASTER_KEY ?? "").trim();
  if (masterKey.length === 0) {
    throw new LocalApiError(400, "master_key_missing");
  }
  const sealed = createCredentialCipher(masterKey).seal(pat);
  await setSetting(db, GITHUB_PAT_SETTING_KEY, sealed);
  // 只留「PAT 已更新」，明文/密文都不进审计。
  await recordAudit(db, {
    actor,
    action: "github.pat.save",
    target: GITHUB_PAT_SETTING_KEY,
    detail: { configured: true },
  });
}

export type EmbeddingConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
};

export function readEmbeddingConfig(
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingConfig | null {
  const baseUrl = (env.EMBEDDING_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const apiKey = (env.EMBEDDING_API_KEY ?? "").trim();
  if (baseUrl.length === 0 || apiKey.length === 0) return null;
  return {
    baseUrl,
    apiKey,
    model: (env.EMBEDDING_MODEL ?? "").trim() || "text-embedding-3-small",
  };
}

function parseCandidates(raw: unknown): ModelCandidate[] {
  if (!Array.isArray(raw)) return [];
  const candidates: ModelCandidate[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const value = entry as Record<string, unknown>;
    if (
      typeof value.provider === "string" &&
      value.provider.length > 0 &&
      typeof value.model === "string" &&
      value.model.length > 0 &&
      typeof value.accountName === "string"
    ) {
      candidates.push({
        provider: value.provider,
        model: value.model,
        accountName: value.accountName,
      });
    }
  }
  return candidates;
}

function providerBaseUrlFromEnv(
  env: NodeJS.ProcessEnv,
  provider: string,
): string | null {
  const raw = env.MODEL_PROVIDER_BASE_URLS;
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const value = (parsed as Record<string, unknown>)[provider];
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function resolveApiKey(
  env: NodeJS.ProcessEnv,
  accountName: string,
  encryptedCredential: string | null,
): string {
  if (!encryptedCredential) return "";
  const masterKey = (env.CREDENTIAL_MASTER_KEY ?? "").trim();
  if (masterKey.length === 0) return "";
  try {
    return createCredentialCipher(masterKey).open(encryptedCredential);
  } catch {
    return "";
  }
}

/** 解析指定任务角色可用的模型。多次调用会重复建适配器，但适配器无状态。 */
export async function resolveModelRuntime(
  db: SqliteDatabase,
  role: "issue_analysis" | "pr_review",
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): Promise<ModelRuntime> {
  const envBaseUrl = (env.LOCAL_LLM_BASE_URL ?? "").trim().replace(/\/+$/, "");
  const envModel = (env.LOCAL_LLM_MODEL ?? "").trim();
  // 连接超时按环境变量可调：默认 30s，够 IPv6 无出口时切到 IPv4 再连上。
  const connectTimeoutMs = readModelConnectTimeoutMs(env);
  const environmentFallback = (): ModelRuntime | null => {
    if (envBaseUrl.length === 0 || envModel.length === 0) return null;
    const provider = "local";
    const candidate: ModelCandidate = {
      provider,
      model: envModel,
      accountName: "local",
    };
    return {
      configured: true,
      source: "environment",
      provider,
      model: envModel,
      candidates: [candidate],
      adapters: new Map([
        [
          provider,
          createLocalGatewayAdapter({
            baseUrl: envBaseUrl,
            apiKey: (env.LOCAL_LLM_API_KEY ?? "").trim(),
            provider,
            connectTimeoutMs,
            ...(fetchImpl === undefined ? {} : { fetchImpl }),
          }),
        ],
      ]),
      missing: [],
    };
  };

  // 数据库策略优先；只有它完全不可用时才回退 LOCAL_LLM_*。
  const policy = await findLatestModelPolicy(db, role);
  const candidates = parseCandidates(policy?.candidates);
  if (candidates.length === 0) {
    const fallback = environmentFallback();
    if (fallback) return fallback;
    return {
      configured: false,
      source: null,
      provider: null,
      model: null,
      candidates: [],
      adapters: new Map(),
      missing: ["model_role_policy", "LOCAL_LLM_BASE_URL", "LOCAL_LLM_MODEL"],
    };
  }

  const adapters = new Map<string, ModelProviderAdapter>();
  const usable: ModelCandidate[] = [];
  const missing = new Set<string>();
  // 同一个 provider 下可能挂多个账号（不同网关分组/令牌）。这里按候选账号解密密钥，
  // 否则所有候选都会用第一个账号的密钥请求，上游会回
  // 「Model ... is not supported by any configured account in this group」。
  const accountKeys = new Map<string, Promise<string>>();
  const accountKeyResolver =
    (provider: string) => (accountName: string): Promise<string> => {
      const cacheKey = `${provider}\u0000${accountName}`;
      const cached = accountKeys.get(cacheKey);
      if (cached) return cached;
      const pending = findProviderCredential(db, provider, accountName)
        .then((credential) => resolveApiKey(env, accountName, credential))
        .catch((error: unknown) => {
          accountKeys.delete(cacheKey); // 读取失败不缓存，下一次重试还能重新解密。
          throw error;
        });
      accountKeys.set(cacheKey, pending);
      return pending;
    };
  for (const candidate of candidates) {
    const settingKey = `model_provider_base_url:${candidate.provider}`;
    const baseUrl =
      (await getSetting(db, settingKey)) ??
      providerBaseUrlFromEnv(env, candidate.provider) ??
      (candidate.provider === "local" ||
      candidate.provider === "openai-compatible"
        ? envBaseUrl || null
        : null);
    if (!baseUrl) {
      missing.add(`base_url:${candidate.provider}`);
      continue;
    }
    if (!adapters.has(candidate.provider)) {
      adapters.set(
        candidate.provider,
        createLocalGatewayAdapter({
          baseUrl,
          provider: candidate.provider,
          resolveApiKey: accountKeyResolver(candidate.provider),
          connectTimeoutMs,
          ...(fetchImpl === undefined ? {} : { fetchImpl }),
        }),
      );
    }
    usable.push(candidate);
  }

  if (usable.length === 0) {
    const fallback = environmentFallback();
    if (fallback) return fallback;
  }

  const first = usable[0];
  return {
    configured: usable.length > 0,
    source: usable.length > 0 ? "database" : null,
    provider: first?.provider ?? null,
    model: first?.model ?? null,
    candidates: usable,
    adapters,
    missing: [...missing],
  };
}

export type IntegrationStatus = {
  github: { configured: boolean; mode: "pat" };
  model: {
    configured: boolean;
    source: "environment" | "database" | null;
    provider: string | null;
    model: string | null;
    missing: string[];
  };
  embedding: { configured: boolean; model: string | null };
};

export async function readIntegrationStatus(
  db: SqliteDatabase,
  env: NodeJS.ProcessEnv = process.env,
): Promise<IntegrationStatus> {
  const model = await resolveModelRuntime(db, "issue_analysis", env);
  const embedding = readEmbeddingConfig(env);
  return {
    github: {
      configured: (await readGithubPat(db, env)) !== null,
      mode: "pat",
    },
    model: {
      configured: model.configured,
      source: model.source,
      provider: model.provider,
      model: model.model,
      missing: model.missing,
    },
    embedding: {
      configured: embedding !== null,
      model: embedding?.model ?? null,
    },
  };
}
