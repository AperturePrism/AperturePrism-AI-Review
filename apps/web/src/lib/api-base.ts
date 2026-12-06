/**
 * 后端基地址的唯一来源。
 *
 * - 网页版：保持相对路径（Vite 代理或 nginx 同源部署）——除非用户显式设置。
 * - APP 版（Tauri）：没有同源反代，必须在运行时确定后端绝对地址。优先级：
 *     1) 用户在「服务器地址」页填写的地址（存 localStorage，卸载即失效）；
 *     2) APP 内嵌本地服务经 invoke("local_api_base") 拿到的回环地址；
 *     3) 构建期注入的 VITE_API_BASE_URL（官方托管包可预填一个默认后端）；
 *     4) 都没有 → 需要用户在 APP 内先填写，否则请求会打到一个无效地址。
 *
 * @example apiUrl("/auth/login") // => "https://prism.example.com/auth/login"
 */

/** 用户运行时设置的服务器地址（APP 内可随时修改，存 localStorage）。 */
const SERVER_STORAGE_KEY = "apertureprism.serverBase";

/** 构建期注入的后端地址（官方托管包可预置；自托管留空）。 */
const buildBase = (import.meta.env.VITE_API_BASE_URL ?? "").trim();

/** 启动时从 Tauri invoke 拿到的本地服务地址；非 APP 版始终为空。 */
let localRuntimeBase = "";

/** 规范化：补协议、去末尾斜杠；非法/空返回 ""。 */
export function normalizeServerBase(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(value)
    ? value
    : `https://${value}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  // 只保留 origin + 可选子路径，丢弃查询/哈希。
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function readStoredBase(): string {
  try {
    return normalizeServerBase(localStorage.getItem(SERVER_STORAGE_KEY) ?? "");
  } catch {
    return "";
  }
}

/**
 * APP 版启动时向 Rust 请求内嵌本地服务的回环地址。
 * 仅在 Tauri WebView 内执行；非 APP 版是 no-op。失败/非法地址返回 ""，不抛错。
 */
export async function initLocalApiBase(): Promise<string> {
  localRuntimeBase = "";
  if (!isTauri()) return "";
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== "function") return "";
  try {
    const raw = await internals.invoke("local_api_base");
    if (typeof raw === "string") localRuntimeBase = normalizeServerBase(raw);
  } catch {
    localRuntimeBase = "";
  }
  return localRuntimeBase;
}

/** 当前生效的后端基地址（用户设置 > 本地服务 > 构建期）；没有则为 ""。 */
export function getApiBase(): string {
  return readStoredBase() || localRuntimeBase || normalizeServerBase(buildBase);
}

/** 是否已经确定了可用的后端地址。 */
export function hasApiBase(): boolean {
  return getApiBase().length > 0;
}

/** 设置/清除运行时后端地址；返回是否保存成功。 */
export function setServerBase(raw: string): boolean {
  const normalized = normalizeServerBase(raw);
  try {
    if (normalized) localStorage.setItem(SERVER_STORAGE_KEY, normalized);
    else localStorage.removeItem(SERVER_STORAGE_KEY);
  } catch {
    return false;
  }
  return normalized.length > 0;
}

/** 运行在 Tauri WebView 内时为 true；网页版为 false。 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** 把站内相对路径解析为后端绝对地址；已经是绝对 URL 的保持原样。 */
export function apiUrl(path: string): string {
  const base = getApiBase();
  if (!base || /^[a-z][a-z\d+.-]*:/i.test(path)) return path;
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * 让现有相对路径调用（fetch("/tasks") 等）在配置了后端地址时自动指向它。
 * 用动态 getApiBase()（而非模块加载期常量）读取，用户改地址后立即生效。
 * 网页版在未配置地址时是明确的 no-op，原生 fetch 不被替换。
 */
export function installApiBaseFetch(): void {
  if (typeof window === "undefined") return;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => nativeFetch(rewriteRequestInput(input), init);
}

function rewriteRequestInput(input: RequestInfo | URL): RequestInfo | URL {
  // 没有配置后端地址时不改写（网页版同源；APP 版则等待用户填写）。
  if (!getApiBase()) return input;
  if (typeof input === "string")
    return input.startsWith("/") ? apiUrl(input) : input;
  if (input instanceof URL) {
    const path = sameOriginPath(input);
    return path ? apiUrl(path) : input;
  }
  if (typeof Request !== "undefined" && input instanceof Request) {
    const path = sameOriginPath(new URL(input.url));
    // Request 里的 url 已被解析成同源绝对地址；换成后端地址并保留其余字段。
    return path ? new Request(apiUrl(path), input) : input;
  }
  return input;
}

/** 同源绝对地址还原成以 "/" 开头的路径；跨域地址返回 null。 */
function sameOriginPath(url: URL): string | null {
  if (url.origin !== window.location.origin) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}
