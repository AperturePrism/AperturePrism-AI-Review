/**
 * 本地模式的账号体系：GitHub 登录（Device Flow）、多用户与角色。
 *
 * - APP 内置的 `AP_AUTH_TOKEN` 始终代表本机所有者（管理员），不受账号表影响；
 * - 其他人通过 GitHub Device Flow 登录，只需 OAuth App 的 client id（不需要
 *   client secret，也不需要回调地址）。登录成功后换成本地会话令牌，GitHub 令牌不落盘；
 * - 新用户默认只读，由管理员在「用户」接口里提升为成员或管理员。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { userSessions, users } from "@apertureprism/database/sqlite/schema";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import { getSetting } from "./local-store.js";

export type Role = "admin" | "member" | "readonly";

/** 与 GET /auth/me、WebUI AccountInfo 保持一致的账号结构。 */
export type LocalAccount = {
  login: string;
  displayName: string;
  isAdmin: boolean;
  isReadOnly: boolean;
  hasPassword: false;
  authMethod: "bearer" | "github";
};

export function roleOf(account: Pick<LocalAccount, "isAdmin" | "isReadOnly">): Role {
  if (account.isAdmin) return "admin";
  return account.isReadOnly ? "readonly" : "member";
}

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LOGIN_TTL_CAP_MS = 15 * 60 * 1000;
const MAX_PENDING_LOGINS = 20;
const SEEN_UPDATE_INTERVAL_MS = 60_000;
const GITHUB_TIMEOUT_MS = 15_000;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

type PendingLogin = {
  deviceCode: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
};

export type AccountServiceOptions = {
  db: SqliteDatabase;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function toAccount(
  row: { login: string; displayName: string; isAdmin: boolean; isReadOnly: boolean },
  authMethod: LocalAccount["authMethod"],
): LocalAccount {
  return {
    login: row.login,
    displayName: row.displayName || row.login,
    isAdmin: row.isAdmin,
    isReadOnly: row.isAdmin ? false : row.isReadOnly,
    hasPassword: false,
    authMethod,
  };
}

function bodyString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value.trim() : "";
}

export function createAccountService(options: AccountServiceOptions) {
  const { db } = options;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const pending = new Map<string, PendingLogin>();
  const lastSeenWrites = new Map<string, number>();

  async function clientId(): Promise<string> {
    const stored = ((await getSetting(db, "oauth_client_id")) ?? "").trim();
    const value = stored || (env.GITHUB_OAUTH_CLIENT_ID ?? "").trim();
    if (!value) throw new LocalApiError(409, "oauth_not_configured");
    return value;
  }

  async function githubJson(
    url: string,
    init: RequestInit,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
        headers: { accept: "application/json", ...(init.headers ?? {}) },
      });
    } catch {
      throw new LocalApiError(502, "github_unreachable");
    }
    if (!response.ok) throw new LocalApiError(502, "github_error");
    const parsed: unknown = await response.json().catch(() => null);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  }

  function purgeExpired(): void {
    const current = now();
    for (const [id, login] of pending) {
      if (login.expiresAt <= current) pending.delete(id);
    }
  }

  async function startLogin(): Promise<Record<string, unknown>> {
    const id = await clientId();
    purgeExpired();
    if (pending.size >= MAX_PENDING_LOGINS) {
      throw new LocalApiError(429, "too_many_pending_logins");
    }
    const data = await githubJson("https://github.com/login/device/code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: id, scope: "read:user" }),
    });
    const deviceCode = typeof data.device_code === "string" ? data.device_code : "";
    const userCode = typeof data.user_code === "string" ? data.user_code : "";
    const verificationUri =
      typeof data.verification_uri === "string" ? data.verification_uri : "";
    if (!deviceCode || !userCode || !verificationUri) {
      throw new LocalApiError(502, "github_error");
    }
    const interval = Math.max(Number(data.interval) || 5, 1);
    const expiresIn = Math.min(
      Math.max(Number(data.expires_in) || 900, 1) * 1000,
      LOGIN_TTL_CAP_MS,
    );
    const loginId = randomBytes(16).toString("hex");
    pending.set(loginId, {
      deviceCode,
      expiresAt: now() + expiresIn,
      intervalMs: interval * 1000,
      nextPollAt: now() + interval * 1000,
    });
    return {
      loginId,
      userCode,
      verificationUri,
      interval,
      expiresIn: Math.floor(expiresIn / 1000),
    };
  }

  async function createSession(login: string): Promise<string> {
    const token = `aps_${randomBytes(32).toString("base64url")}`;
    const issued = new Date(now());
    await db.insert(userSessions).values({
      id: randomUUID(),
      userLogin: login,
      tokenHash: hashToken(token),
      authMethod: "github",
      issuedAt: issued,
      expiresAt: new Date(issued.getTime() + SESSION_TTL_MS),
      lastSeenAt: issued,
    });
    return token;
  }

  /** 新用户默认只读；已有用户保留原角色。 */
  async function upsertUser(login: string, displayName: string) {
    const normalized = login.toLowerCase();
    const [existing] = await db
      .select()
      .from(users)
      .where(eq(users.login, normalized))
      .limit(1);
    const at = new Date(now());
    if (existing) {
      await db
        .update(users)
        .set({ displayName, lastLoginAt: at, updatedAt: at })
        .where(eq(users.login, normalized));
      return { ...existing, displayName };
    }
    const created = {
      id: randomUUID(),
      login: normalized,
      displayName,
      isAdmin: false,
      isReadOnly: true,
    };
    await db.insert(users).values({
      ...created,
      lastLoginAt: at,
      createdAt: at,
      updatedAt: at,
    });
    return created;
  }

  async function pollLogin(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const loginId = bodyString(body, "loginId");
    const login = pending.get(loginId);
    if (!login || login.expiresAt <= now()) {
      pending.delete(loginId);
      throw new LocalApiError(410, "login_expired");
    }
    if (now() < login.nextPollAt) {
      return { status: "pending", interval: Math.ceil(login.intervalMs / 1000) };
    }
    const data = await githubJson("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: await clientId(),
        device_code: login.deviceCode,
        grant_type: DEVICE_GRANT,
      }),
    });
    const accessToken =
      typeof data.access_token === "string" ? data.access_token : "";
    if (!accessToken) {
      const error = typeof data.error === "string" ? data.error : "";
      if (error === "authorization_pending" || error === "slow_down") {
        if (error === "slow_down") login.intervalMs += 5_000;
        login.nextPollAt = now() + login.intervalMs;
        return { status: "pending", interval: Math.ceil(login.intervalMs / 1000) };
      }
      pending.delete(loginId);
      if (error === "access_denied") throw new LocalApiError(403, "access_denied");
      throw new LocalApiError(410, "login_expired");
    }
    pending.delete(loginId);

    const profile = await githubJson("https://api.github.com/user", {
      headers: { authorization: `Bearer ${accessToken}`, "user-agent": "apertureprism-local" },
    });
    const githubLogin = typeof profile.login === "string" ? profile.login : "";
    if (!githubLogin) throw new LocalApiError(502, "github_error");
    const displayName =
      typeof profile.name === "string" && profile.name ? profile.name : githubLogin;
    const user = await upsertUser(githubLogin, displayName);
    const token = await createSession(user.login);
    await recordAudit(db, {
      actor: user.login,
      action: "auth.login",
      target: user.login,
      detail: { authMethod: "github" },
    });
    return { status: "ok", token, account: toAccount(user, "github") };
  }

  async function authenticate(token: string): Promise<LocalAccount | null> {
    if (!token) return null;
    const hash = hashToken(token);
    const at = new Date(now());
    const [row] = await db
      .select({
        sessionId: userSessions.id,
        login: users.login,
        displayName: users.displayName,
        isAdmin: users.isAdmin,
        isReadOnly: users.isReadOnly,
      })
      .from(userSessions)
      .innerJoin(users, eq(users.login, userSessions.userLogin))
      .where(
        and(
          eq(userSessions.tokenHash, hash),
          isNull(userSessions.revokedAt),
          gt(userSessions.expiresAt, at),
        ),
      )
      .limit(1);
    if (!row) return null;
    const last = lastSeenWrites.get(row.sessionId) ?? 0;
    if (at.getTime() - last >= SEEN_UPDATE_INTERVAL_MS) {
      lastSeenWrites.set(row.sessionId, at.getTime());
      await db
        .update(userSessions)
        .set({ lastSeenAt: at })
        .where(eq(userSessions.id, row.sessionId));
    }
    return toAccount(row, "github");
  }

  async function logout(token: string): Promise<void> {
    if (!token) return;
    const hash = hashToken(token);
    const [session] = await db
      .select({ login: userSessions.userLogin })
      .from(userSessions)
      .where(and(eq(userSessions.tokenHash, hash), isNull(userSessions.revokedAt)))
      .limit(1);
    await db
      .update(userSessions)
      .set({ revokedAt: new Date(now()) })
      .where(eq(userSessions.tokenHash, hash));
    if (session) {
      await recordAudit(db, {
        actor: session.login,
        action: "auth.logout",
        target: session.login,
        detail: {},
      });
    }
  }

  async function listUsers(): Promise<{ items: Record<string, unknown>[] }> {
    const rows = await db.select().from(users).orderBy(asc(users.login));
    return {
      items: rows.map((row) => ({
        login: row.login,
        displayName: row.displayName || row.login,
        isAdmin: row.isAdmin,
        isReadOnly: row.isAdmin ? false : row.isReadOnly,
        role: roleOf(toAccount(row, "github")),
        lastLoginAt: row.lastLoginAt,
        createdAt: row.createdAt,
      })),
    };
  }

  async function updateUser(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const login = bodyString(body, "login").toLowerCase();
    if (!login) throw new LocalApiError(400, "login_required");
    const [existing] = await db
      .select({
        login: users.login,
        isAdmin: users.isAdmin,
        isReadOnly: users.isReadOnly,
      })
      .from(users)
      .where(eq(users.login, login))
      .limit(1);
    if (!existing) throw new LocalApiError(404, "user_not_found");

    // 角色位：管理员 / 只读操作员，各自独立；未提供则保持原值。
    // 兼容旧调用方传入的三态 role。
    let isAdmin = existing.isAdmin;
    let isReadOnly = existing.isReadOnly;
    const legacyRole = bodyString(body, "role");
    if (legacyRole !== "") {
      if (legacyRole !== "admin" && legacyRole !== "member" && legacyRole !== "readonly") {
        throw new LocalApiError(400, "invalid_role");
      }
      isAdmin = legacyRole === "admin";
      isReadOnly = legacyRole === "readonly";
    }
    if (typeof body.isAdmin === "boolean") {
      isAdmin = body.isAdmin;
      if (isAdmin) isReadOnly = false;
    }
    if (typeof body.isReadOnly === "boolean") {
      isReadOnly = body.isReadOnly;
      if (isReadOnly) isAdmin = false;
    }

    await db
      .update(users)
      .set({ isAdmin, isReadOnly, updatedAt: new Date(now()) })
      .where(eq(users.login, login));
    await recordAudit(db, {
      actor: login,
      action: "users.update_role",
      target: login,
      detail: { isAdmin, isReadOnly },
    });
    return { status: "ok", login, isAdmin, isReadOnly };
  }

  async function deleteUser(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const login = bodyString(body, "login").toLowerCase();
    if (!login) throw new LocalApiError(400, "login_required");
    await db.delete(userSessions).where(eq(userSessions.userLogin, login));
    await db.delete(users).where(eq(users.login, login));
    await recordAudit(db, {
      actor: login,
      action: "users.delete",
      target: login,
      detail: {},
    });
    return { status: "ok", login };
  }

  return { startLogin, pollLogin, authenticate, logout, listUsers, updateUser, deleteUser };
}

export type AccountService = ReturnType<typeof createAccountService>;
