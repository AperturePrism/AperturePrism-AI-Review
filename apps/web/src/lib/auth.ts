import { apiUrl, isTauri } from "./api-base";

const STORAGE_KEY = "apertureprism.token";
/** APP 版登录完成后跳回的自定义协议。 */
export const APP_OAUTH_CALLBACK = "aprism://auth/callback";
/** PKCE verifier 只保存在本机，深链里只有一次性 code。 */
const PKCE_STORAGE_KEY = "apertureprism.pkce";

export function getToken(): string {
  return typeof localStorage === "undefined"
    ? ""
    : (localStorage.getItem(STORAGE_KEY) ?? "");
}

export function setToken(token: string): void {
  if (token) localStorage.setItem(STORAGE_KEY, token);
  else localStorage.removeItem(STORAGE_KEY);
}

/** Returns `Authorization: Bearer <token>` when a token is stored. */
export function authHeaders(): Record<string, string> {
  const token = getToken();
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** SSE endpoint carrying the token as a query param (EventSource cannot set headers). */
export function eventsUrl(): string {
  const token = getToken();
  const base = apiUrl("/events");
  if (!token) return base;
  return `${base}?token=${encodeURIComponent(token)}`;
}

/**
 * GitHub 登录入口。网页版走同源 /auth/login；APP 版额外带上
 * redirect_uri，让后端在登录完成后用 aprism:// 深链跳回应用。
 */
export function githubLoginHref(): string {
  const base = apiUrl("/auth/login");
  if (!isTauri()) return base;
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}redirect_uri=${encodeURIComponent(APP_OAUTH_CALLBACK)}`;
}

/** 生成 PKCE verifier：随机 base64url 字符串。 */
function randomBase64Url(bytes = 32): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return toBase64Url(buffer);
}

function toBase64Url(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * APP 版发起 OAuth：生成 PKCE verifier/challenge，并把 verifier 留在本机。
 * 深链只会带回一次性 code，必须用它 + verifier 才能兑换会话令牌。
 */
export async function beginAppOAuth(): Promise<string> {
  const verifier = randomBase64Url(32);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = toBase64Url(new Uint8Array(digest));
  localStorage.setItem(PKCE_STORAGE_KEY, verifier);
  const base = apiUrl("/auth/login");
  const params = new URLSearchParams({
    redirect_uri: APP_OAUTH_CALLBACK,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return `${base}?${params.toString()}`;
}

/** 用深链 code + 本机 verifier 换取会话令牌；code 一次性，失败即作废。 */
export async function exchangeAppOAuthCode(code: string): Promise<string> {
  const verifier = localStorage.getItem(PKCE_STORAGE_KEY) ?? "";
  if (!verifier) throw new Error("missing PKCE verifier");
  const response = await fetch(apiUrl("/auth/exchange"), {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ code, code_verifier: verifier }),
  });
  const data = (await response.json().catch(() => ({}))) as {
    token?: unknown;
    reason?: string;
  };
  if (!response.ok || typeof data.token !== "string") {
    throw new Error(data.reason ?? `exchange failed with ${response.status}`);
  }
  localStorage.removeItem(PKCE_STORAGE_KEY);
  return data.token;
}

// 令牌失效全局回调：任一 API 返回 401 时触发，让应用回到登录页（真正的密码门禁）。
let unauthorizedHandler: (() => void) | null = null;

export function onUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function notifyUnauthorized(): void {
  unauthorizedHandler?.();
}