/**
 * APP 壳安全区桥：把原生侧读到的 WindowInsets 写进 `--safe-*` CSS 变量。
 *
 * - 网页版 / 桌面版：不做事，CSS 变量回退到 `env(safe-area-inset-*)`。
 * - Android APP：WebView 边到边绘制，但多数 WebView 的 `env()` 恒为 0，
 *   这里在首屏渲染前向 Rust 壳要一次真实值（同时也是避开系统栏的唯一可靠来源），
 *   并在旋转屏幕 / 键盘开合 / 回到前台时刷新。
 */
import { invokeNative, isTauri } from "./api-base";

/** 四边安全区，单位 CSS px（Android 上 1dp = 1 CSS px）。 */
export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

const CSS_VARS: Record<keyof SafeAreaInsets, string> = {
  top: "--safe-top",
  right: "--safe-right",
  bottom: "--safe-bottom",
  left: "--safe-left",
};

function normalize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 10) / 10;
}

/**
 * 解析 Rust `window_insets` 返回的 `[top, right, bottom, left]`。
 * 非法输入返回 `null`（保留 CSS 里的 env() 回退值，而不是当成 0 覆盖掉）。
 */
export function parseWindowInsets(raw: unknown): SafeAreaInsets | null {
  if (!Array.isArray(raw) || raw.length < 4) return null;
  return {
    top: normalize(raw[0]),
    right: normalize(raw[1]),
    bottom: normalize(raw[2]),
    left: normalize(raw[3]),
  };
}

/** 把安全区写到根元素的内联样式上（优先级高于样式表里的 env() 默认值）。 */
export function applySafeAreaInsets(
  insets: SafeAreaInsets,
  root: HTMLElement = document.documentElement,
): void {
  for (const edge of Object.keys(CSS_VARS) as (keyof SafeAreaInsets)[]) {
    root.style.setProperty(CSS_VARS[edge], `${insets[edge]}px`);
  }
  root.dataset.safeInsets = "native";
}

/** 启动时调用一次：拉取真实安全区并监听尺寸变化刷新。非 APP 环境直接返回。 */
export async function initSafeAreaInsets(): Promise<void> {
  if (!isTauri()) return;

  const sync = async (): Promise<void> => {
    try {
      const insets = parseWindowInsets(await invokeNative("window_insets"));
      if (insets) applySafeAreaInsets(insets);
    } catch {
      // 旧版原生壳没有该命令：保留样式表里的 env() 回退值。
    }
  };

  await sync();

  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    // 旋转屏幕 / 键盘弹出时 resize 会连续触发多次，合并成一次查询。
    timer = setTimeout(() => {
      timer = undefined;
      void sync();
    }, 120);
  };

  window.addEventListener("resize", schedule);
  window.addEventListener("orientationchange", schedule);
  window.addEventListener("focus", schedule);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) schedule();
  });
}