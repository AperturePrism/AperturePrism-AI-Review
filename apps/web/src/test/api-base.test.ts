import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeServerBase } from "../lib/api-base";

function stubTauriInternals(
  invoke: (command: string, args?: unknown) => Promise<unknown>,
): void {
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke,
  };
}

function clearTauriInternals(): void {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
}

describe("api-base 运行时服务器地址", () => {
  beforeEach(() => {
    localStorage.clear();
    clearTauriInternals();
    vi.resetModules();
  });
  afterEach(() => {
    localStorage.clear();
    clearTauriInternals();
  });

  it("normalizeServerBase 补协议、去末尾斜杠、拒绝非 http(s)", () => {
    expect(normalizeServerBase("review.example.com")).toBe(
      "https://review.example.com",
    );
    expect(normalizeServerBase("http://192.168.1.10:30001/")).toBe(
      "http://192.168.1.10:30001",
    );
    expect(normalizeServerBase("  https://a.example.com/api/  ")).toBe(
      "https://a.example.com/api",
    );
    expect(normalizeServerBase("ftp://x.com")).toBe("");
    expect(normalizeServerBase("")).toBe("");
  });

  it("默认无地址；设置后 apiUrl 拼出绝对地址，清除后回到相对路径", async () => {
    const base = await import("../lib/api-base");
    expect(base.getApiBase()).toBe("");
    expect(base.hasApiBase()).toBe(false);
    expect(base.apiUrl("/tasks")).toBe("/tasks");

    expect(base.setServerBase("https://review.example.com")).toBe(true);
    expect(base.getApiBase()).toBe("https://review.example.com");
    expect(base.apiUrl("/tasks")).toBe("https://review.example.com/tasks");
    // 已经是绝对地址的保持原样。
    expect(base.apiUrl("https://other/x")).toBe("https://other/x");

    expect(base.setServerBase("")).toBe(false);
    expect(base.getApiBase()).toBe("");
    expect(base.apiUrl("/tasks")).toBe("/tasks");
  });

  it("initLocalApiBase 用 Tauri invoke 的本地地址作为后端基地址", async () => {
    const invoke = vi.fn(async () => "http://127.0.0.1:39001");
    stubTauriInternals(invoke);

    const base = await import("../lib/api-base");
    await expect(base.initLocalApiBase()).resolves.toBe(
      "http://127.0.0.1:39001",
    );
    expect(invoke).toHaveBeenCalledWith("local_api_base");
    expect(base.getApiBase()).toBe("http://127.0.0.1:39001");
    expect(base.apiUrl("/tasks")).toBe("http://127.0.0.1:39001/tasks");
  });

  it("localStorage 显式设置的地址优先于本地服务地址", async () => {
    stubTauriInternals(async () => "http://127.0.0.1:39001");

    const base = await import("../lib/api-base");
    await base.initLocalApiBase();
    base.setServerBase("https://review.example.com");

    expect(base.getApiBase()).toBe("https://review.example.com");
    expect(base.apiUrl("/tasks")).toBe("https://review.example.com/tasks");
  });

  it("invoke 抛错或返回非字符串时回退为空，不抛错", async () => {
    stubTauriInternals(async () => {
      throw new Error("invoke failed");
    });
    const throwing = await import("../lib/api-base");
    await expect(throwing.initLocalApiBase()).resolves.toBe("");
    expect(throwing.getApiBase()).toBe("");

    vi.resetModules();
    stubTauriInternals(async () => 123);
    const nonString = await import("../lib/api-base");
    await expect(nonString.initLocalApiBase()).resolves.toBe("");
    expect(nonString.getApiBase()).toBe("");
  });

  it("非 Tauri 环境不调用 invoke，且不设置本地地址", async () => {
    const base = await import("../lib/api-base");
    expect(base.isTauri()).toBe(false);
    await expect(base.initLocalApiBase()).resolves.toBe("");
    expect(base.getApiBase()).toBe("");
  });

  it("installApiBaseFetch 无地址时不改写，配置后把相对路径改写到后端", async () => {
    const base = await import("../lib/api-base");
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        calls.push(typeof input === "string" ? input : String(input));
        return new Response("{}", { status: 200 });
      }),
    );
    base.installApiBaseFetch();

    await window.fetch("/tasks");
    expect(calls.at(-1)).toBe("/tasks"); // 未配置：原样
    base.setServerBase("https://review.example.com");
    await window.fetch("/tasks");
    expect(calls.at(-1)).toBe("https://review.example.com/tasks"); // 配置后改写
  });
});
