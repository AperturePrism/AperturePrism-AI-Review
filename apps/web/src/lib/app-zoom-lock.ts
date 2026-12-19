/**
 * APP（Tauri 原生壳）内锁定页面缩放：页面始终按默认比例显示，用户无法放大或缩小。
 *
 * 网页版不受影响——浏览器里保留自带的缩放能力（无障碍要求），这里只在
 * APP 壳（存在 `__TAURI_INTERNALS__`）时生效：
 * - 视口 meta 固定 `initial-scale=1`、`user-scalable=no`，阻止 WebView 按手势重算缩放；
 * - 给 <html> 打 `app-zoom-locked` 类，由 CSS 把 touch-action 收窄为平移，关闭双指/双击缩放；
 * - 拦截桌面壳的 Ctrl+滚轮、Ctrl(+/-/0) 快捷键与 WKWebView 的 gesture 缩放事件。
 */
const LOCKED_VIEWPORT =
  "width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover";

/** 浏览器/WebView 里与「放大/缩小/重置」绑定的按键。 */
const ZOOM_KEYS = new Set(["+", "-", "=", "_", "0"]);

/** Safari/WKWebView 的触控板捏合缩放事件（不在 TS DOM 类型里）。 */
const GESTURE_EVENTS = ["gesturestart", "gesturechange", "gestureend"];

let installed = false;

export function installAppZoomLock(): void {
  if (installed) return;
  if (typeof window === "undefined" || typeof document === "undefined") return;
  // 网页版继续允许缩放：只在 APP 壳内锁定。
  if (!("__TAURI_INTERNALS__" in window)) return;
  installed = true;

  let viewport = document.querySelector('meta[name="viewport"]');
  if (!viewport) {
    viewport = document.createElement("meta");
    viewport.setAttribute("name", "viewport");
    document.head.prepend(viewport);
  }
  viewport.setAttribute("content", LOCKED_VIEWPORT);

  // touch-action 在 ui/styles.css 里按这个类名收窄，避免影响网页版。
  document.documentElement.classList.add("app-zoom-locked");

  // 桌面壳（WebView2/WKWebView）：Ctrl+滚轮即 WebView 的缩放。
  window.addEventListener(
    "wheel",
    (event) => {
      if (event.ctrlKey) event.preventDefault();
    },
    { passive: false },
  );

  window.addEventListener("keydown", (event) => {
    if (!(event.ctrlKey || event.metaKey)) return;
    if (ZOOM_KEYS.has(event.key)) event.preventDefault();
  });

  const blockGesture = (event: Event): void => {
    event.preventDefault();
  };
  const gestureTarget: EventTarget = window;
  for (const type of GESTURE_EVENTS) {
    gestureTarget.addEventListener(type, blockGesture, { passive: false });
  }
}
