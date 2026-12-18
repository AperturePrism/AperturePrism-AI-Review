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

/** 启动时从 Tauri invoke 拿到的本地服务地址；非 APP 版或桌面端始终为空。 */
let localRuntimeBase = "";

/** 本地服务的一次性访问令牌；仅有本地服务的 Android 端会设置。 */
let localRuntimeToken = "";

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
 * APP 版启动时向 Rust 请求内嵌本地服务的回环地址，并取一次性访问令牌。
 *
 * 仅 Android 打包了内嵌 Node：桌面端的 `local_api_base` 返回 Err，
 * 这里会保持 `localRuntimeBase` 为空，`getApiBase()` 因此回退到用户设置 /
 * 构建期地址，不会把请求（及 bearer token）发到本机 37901。
 */
export async function initLocalApiBase(): Promise<string> {
  localRuntimeBase = "";
  localRuntimeToken = "";
  if (!isTauri()) return "";
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== "function") return "";
  try {
    const raw = await internals.invoke("local_api_base");
    if (typeof raw === "string") localRuntimeBase = normalizeServerBase(raw);
  } catch {
    localRuntimeBase = "";
  }
  if (localRuntimeBase) {
    try {
      const token = await internals.invoke("local_api_token");
      if (typeof token === "string") localRuntimeToken = token;
    } catch {
      // 兼容未实现该命令的旧壳：没有令牌时按原行为继续（服务端不鉴权）。
      localRuntimeToken = "";
    }
    // 本地单机模式没有登录页可填：拿到本地地址 + 令牌后直接写入登录态，
    // 让 App 跳过 LoginGate。用户显式配置了服务器地址时不写入，避免污染。
    if (localRuntimeToken && readStoredBase() === "") {
      try {
        const { setToken } = await import("./auth");
        setToken(localRuntimeToken);
      } catch {
        // 存储不可用时保持原行为，由登录页处理。
      }
    }
  }
  return localRuntimeBase;
}

/** 最近一次 `startLocalRuntime` 失败的详细信息（展示在服务器设置页，方便排查真机问题）。 */
let lastLocalRuntimeError = "";

/** 最近一次启用本机服务失败的原因；成功或未尝试时为空。 */
export function getLastLocalRuntimeError(): string {
  return lastLocalRuntimeError;
}

/**
 * 跳过服务器配置，直接启用本机内嵌服务（Android APP）。
 *
 * 正常启动时 `initLocalApiBase` 已经拿到回环地址；只有内嵌 Node 首次启动
 * 失败（迁移较慢、进程异常退出等）才会停在「服务器地址」页。此时先重试
 * 一次取地址，仍失败就让原生壳重启本地服务后再取。
 *
 * 失败原因会写入 `lastLocalRuntimeError`（含原生壳返回的 backend.log 尾部），
 * 由服务器设置页展示，避免只能看到一句泛化提示。
 *
 * 桌面端没有内嵌服务（Rust 不启动本地服务），始终返回 false。
 */
export async function startLocalRuntime(): Promise<boolean> {
  lastLocalRuntimeError = "";
  if (!isTauri()) {
    lastLocalRuntimeError = "当前不在 APP 运行环境内";
    return false;
  }
  if (await initLocalApiBase()) return true;
  try {
    await invokeNative("restart_local_server");
  } catch (error) {
    lastLocalRuntimeError =
      typeof error === "string"
        ? error
        : error instanceof Error
          ? error.message
          : String(error);
    return false;
  }
  if ((await initLocalApiBase()).length > 0) return true;
  lastLocalRuntimeError = "内嵌服务重启后仍未返回可用地址（local_api_base 为空）";
  return false;
}

/** 当前是否运行在 Tauri 内嵌本地服务模式（未被用户配置的服务器地址覆盖）。 */
export function isLocalRuntime(): boolean {
  return localRuntimeBase.length > 0 && readStoredBase() === "";
}

/** 当前本地服务令牌；非 Android 或未启动时为空。 */
export function getLocalApiToken(): string {
  return localRuntimeToken;
}

/**
 * 内嵌本地服务的回环地址；桌面端或服务未启动时为空。
 *
 * 与 `getApiBase()` 不同：用户填了自建服务器时它仍然返回本地地址，
 * 启动自更新这类「只和本机服务有关」的请求要显式指向它。
 */
export function getLocalApiBase(): string {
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

/** 调用 APP 壳提供的原生命令（invoke）；网页版没有原生壳，直接报错。 */
export async function invokeNative(
  command: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  const internals = window.__TAURI_INTERNALS__;
  if (!internals || typeof internals.invoke !== "function") {
    throw new Error("native bridge unavailable");
  }
  return internals.invoke(command, args);
}

/** 原生壳报告的平台（"android" | "desktop"）；未取得时为空，isAndroidApp 回退到 UA。 */
let nativePlatform = "";

/**
 * 启动时向原生壳询问运行平台。
 * 不用 navigator.userAgent 猜：部分华为等 Android WebView 的 UA 不含 "Android"，
 * 按 UA 判断会把「应用内更新」「服务包回退」等 Android 专属入口藏掉。
 */
export async function initNativePlatform(): Promise<void> {
  if (!isTauri()) return;
  try {
    const platform = await invokeNative("app_platform");
    if (typeof platform === "string" && platform) nativePlatform = platform;
  } catch {
    // 旧壳没有该命令时保持为空，isAndroidApp 回退到 UA 判断。
  }
}

/** 是否运行在 Android APP 内（APP 内更新等 Android 专属入口只在这里可用）。 */
export function isAndroidApp(): boolean {
  if (nativePlatform) return nativePlatform === "android";
  return isTauri() && /Android/i.test(navigator.userAgent);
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
  window.fetch = (input, init) => {
    const rewritten = rewriteRequestInput(input);
    return nativeFetch(rewritten, withLocalAuth(rewritten, init));
  };
}

/**
 * 请求目标是本地服务时补上 Bearer 令牌。
 * 只对 localRuntimeBase 生效，用户自建服务器不会拿到这个令牌。
 */
function withLocalAuth(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): RequestInit | undefined {
  if (!localRuntimeToken || !localRuntimeBase) return init;
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  if (!url.startsWith(localRuntimeBase)) return init;
  const headers = new Headers(init?.headers);
  if (!headers.has("authorization")) {
    headers.set("authorization", `Bearer ${localRuntimeToken}`);
  }
  return { ...init, headers };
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
