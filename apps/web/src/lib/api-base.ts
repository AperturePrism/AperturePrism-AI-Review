/**
 * 后端基地址的唯一来源。
 * 网页版保持相对路径（Vite 代理或同源部署）；APP 版在构建时通过
 * VITE_API_BASE_URL 注入 Cloudflare Tunnel 等公网地址。
 * @example apiUrl("/auth/login") // => "https://prism.example.com/auth/login"
 */
const configuredBase = (import.meta.env.VITE_API_BASE_URL ?? "").trim();

/** 去掉末尾斜杠，避免与以 "/" 开头的路径拼接出双斜杠。 */
export const API_BASE_URL = configuredBase.replace(/\/+$/, "");

/** 运行在 Tauri WebView 内时为 true；网页版为 false。 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** 把站内相对路径解析为后端绝对地址；已经是绝对 URL 的保持原样。 */
export function apiUrl(path: string): string {
  if (!API_BASE_URL || /^[a-z][a-z\d+.-]*:/i.test(path)) return path;
  return `${API_BASE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * 让现有相对路径调用（fetch("/tasks") 等）在 APP 版自动指向公网后端。
 * 网页版（未配置 VITE_API_BASE_URL）是明确的 no-op，原生 fetch 不被替换。
 * 字符串、同源 URL、同源 Request 三种入参都会改写；其它地址保持原样。
 */
export function installApiBaseFetch(): void {
  if (!API_BASE_URL || typeof window === "undefined") return;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) =>
    nativeFetch(rewriteRequestInput(input), init);
}

function rewriteRequestInput(input: RequestInfo | URL): RequestInfo | URL {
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
