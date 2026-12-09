/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** APP 版后端公网地址；网页版留空以使用相对路径。 */
  readonly VITE_API_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Tauri 在 WebView 中注入的内部标记，用于区分 APP 与网页版。 */
interface Window {
  __TAURI_INTERNALS__?: {
    invoke?: (command: string, args?: unknown) => Promise<unknown>;
  };
}
