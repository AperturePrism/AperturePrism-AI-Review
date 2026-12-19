import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORIGINAL_VIEWPORT =
  "width=device-width, initial-scale=1.0, viewport-fit=cover";

function stubAppShell(): void {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke: vi.fn(async () => undefined),
  };
}

function clearAppShell(): void {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

function viewportContent(): string {
  return (
    document.querySelector('meta[name="viewport"]')?.getAttribute("content") ??
    ""
  );
}

/** 每个用例都用全新模块，避免 installAppZoomLock 的幂等标记互相影响。 */
async function loadZoomLock(): Promise<typeof import("../lib/app-zoom-lock")> {
  vi.resetModules();
  return import("../lib/app-zoom-lock");
}

describe("APP 内锁定页面缩放", () => {
  beforeEach(() => {
    document.head.innerHTML = `<meta name="viewport" content="${ORIGINAL_VIEWPORT}" />`;
    document.documentElement.className = "";
    clearAppShell();
  });
  afterEach(() => {
    clearAppShell();
  });

  it("网页版不动视口，保留浏览器缩放", async () => {
    const { installAppZoomLock } = await loadZoomLock();
    installAppZoomLock();

    expect(viewportContent()).toBe(ORIGINAL_VIEWPORT);
    expect(document.documentElement.classList.contains("app-zoom-locked")).toBe(
      false,
    );
  });

  it("APP 壳内把视口固定为默认比例", async () => {
    stubAppShell();
    const { installAppZoomLock } = await loadZoomLock();
    installAppZoomLock();

    const content = viewportContent();
    expect(content).toContain("initial-scale=1.0");
    expect(content).toContain("maximum-scale=1.0");
    expect(content).toContain("user-scalable=no");
    expect(document.documentElement.classList.contains("app-zoom-locked")).toBe(
      true,
    );
  });

  it("APP 壳内拦截 Ctrl+滚轮与 Ctrl+/- 快捷键", async () => {
    stubAppShell();
    const { installAppZoomLock } = await loadZoomLock();
    installAppZoomLock();

    const ctrlWheel = new WheelEvent("wheel", {
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(ctrlWheel);
    expect(ctrlWheel.defaultPrevented).toBe(true);

    // 普通滚动不受影响。
    const plainWheel = new WheelEvent("wheel", { cancelable: true });
    window.dispatchEvent(plainWheel);
    expect(plainWheel.defaultPrevented).toBe(false);

    const zoomIn = new KeyboardEvent("keydown", {
      key: "+",
      ctrlKey: true,
      cancelable: true,
    });
    window.dispatchEvent(zoomIn);
    expect(zoomIn.defaultPrevented).toBe(true);

    // 不带动效键的按键不拦截。
    const plainKey = new KeyboardEvent("keydown", {
      key: "+",
      cancelable: true,
    });
    window.dispatchEvent(plainKey);
    expect(plainKey.defaultPrevented).toBe(false);
  });
});
