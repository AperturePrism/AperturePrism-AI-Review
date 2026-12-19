import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applySafeAreaInsets,
  initSafeAreaInsets,
  parseWindowInsets,
} from "../lib/safe-area";

function stubTauriInvoke(
  invoke: (command: string, args?: unknown) => Promise<unknown>,
): void {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke,
  };
}

function clearTauriInternals(): void {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

function resetRoot(): void {
  const root = document.documentElement;
  for (const name of ["--safe-top", "--safe-right", "--safe-bottom", "--safe-left"]) {
    root.style.removeProperty(name);
  }
  delete root.dataset.safeInsets;
}

describe("safe-area 原生安全区桥", () => {
  beforeEach(() => {
    clearTauriInternals();
    resetRoot();
  });

  afterEach(() => {
    clearTauriInternals();
    resetRoot();
    vi.restoreAllMocks();
  });

  it("parseWindowInsets 解析 [top, right, bottom, left]，非法值归零", () => {
    expect(parseWindowInsets([24, 0, 48, 12])).toEqual({
      top: 24,
      right: 0,
      bottom: 48,
      left: 12,
    });
    expect(parseWindowInsets([24.26, -5, Number.NaN, "8"])).toEqual({
      top: 24.3,
      right: 0,
      bottom: 0,
      left: 0,
    });
    expect(parseWindowInsets(null)).toBeNull();
    expect(parseWindowInsets([1, 2, 3])).toBeNull();
    expect(parseWindowInsets("24px")).toBeNull();
  });

  it("applySafeAreaInsets 写入 CSS 变量并标记 data-safe-insets", () => {
    applySafeAreaInsets({ top: 28, right: 0, bottom: 48, left: 0 });
    const root = document.documentElement;
    expect(root.style.getPropertyValue("--safe-top")).toBe("28px");
    expect(root.style.getPropertyValue("--safe-right")).toBe("0px");
    expect(root.style.getPropertyValue("--safe-bottom")).toBe("48px");
    expect(root.style.getPropertyValue("--safe-left")).toBe("0px");
    expect(root.dataset.safeInsets).toBe("native");
  });

  it("APP 环境：启动时调用 window_insets 并把真实值写进 --safe-*", async () => {
    const invoke = vi.fn(async (command: string) => {
      if (command === "window_insets") return [28, 0, 48, 0];
      throw new Error(`unexpected command: ${command}`);
    });
    stubTauriInvoke(invoke);

    await initSafeAreaInsets();

    expect(invoke).toHaveBeenCalledWith("window_insets", undefined);
    const root = document.documentElement;
    expect(root.style.getPropertyValue("--safe-bottom")).toBe("48px");
    expect(root.style.getPropertyValue("--safe-top")).toBe("28px");
    expect(root.dataset.safeInsets).toBe("native");
  });

  it("旧壳没有 window_insets 命令时不写变量，保留 env() 回退", async () => {
    stubTauriInvoke(vi.fn(async () => {
      throw new Error("command window_insets not found");
    }));

    await initSafeAreaInsets();

    const root = document.documentElement;
    expect(root.style.getPropertyValue("--safe-top")).toBe("");
    expect(root.style.getPropertyValue("--safe-bottom")).toBe("");
    expect(root.dataset.safeInsets).toBeUndefined();
  });

  it("网页版（非 Tauri）不调用原生命令", async () => {
    const invoke = vi.fn(async () => [1, 1, 1, 1]);
    stubTauriInvoke(invoke);
    clearTauriInternals();

    await initSafeAreaInsets();

    expect(invoke).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.safeInsets).toBeUndefined();
  });
});