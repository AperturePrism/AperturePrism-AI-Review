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
 * 只在配置了 VITE_API_BASE_URL 时接管；网页版不修改原生 fetch。
 */
export function installApiBaseFetch(): void {
  if (!API_BASE_URL || typeof window === "undefined") return;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === "string") return nativeFetch(apiUrl(input), init);
    return nativeFetch(input, init);
  };
}
