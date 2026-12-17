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
    vi.restoreAllMocks();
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

  it("initLocalApiBase 取本地地址与一次性令牌", async () => {
    const invoke = vi.fn(async (command: string) =>
      command === "local_api_token" ? "secret-token" : "http://127.0.0.1:39001",
    );
    stubTauriInternals(invoke);

    const base = await import("../lib/api-base");
    await expect(base.initLocalApiBase()).resolves.toBe(
      "http://127.0.0.1:39001",
    );
    expect(invoke).toHaveBeenCalledWith("local_api_base");
    expect(invoke).toHaveBeenCalledWith("local_api_token");
    expect(base.getLocalApiToken()).toBe("secret-token");
    expect(base.getApiBase()).toBe("http://127.0.0.1:39001");
    expect(base.apiUrl("/tasks")).toBe("http://127.0.0.1:39001/tasks");
  });

  it("桌面端 local_api_base 返回 Err 时不会指向 127.0.0.1", async () => {
    stubTauriInternals(async (command: string) => {
      throw new Error(`${command} unavailable on desktop`);
    });

    const base = await import("../lib/api-base");
    await expect(base.initLocalApiBase()).resolves.toBe("");
    expect(base.getApiBase()).toBe("");
    expect(base.hasApiBase()).toBe(false);
    expect(base.getLocalApiToken()).toBe("");
  });

  it("本地模式把本地令牌写入登录态，用户自建服务器时不写", async () => {
    stubTauriInternals(async (command: string) =>
      command === "local_api_token" ? "secret-token" : "http://127.0.0.1:39001",
    );
    const base = await import("../lib/api-base");
    await base.initLocalApiBase();
    const auth = await import("../lib/auth");
    expect(auth.getToken()).toBe("secret-token");
    expect(base.isLocalRuntime()).toBe(true);

    // 显式服务器地址覆盖本地服务：不应把本地令牌写进登录态。
    vi.resetModules();
    localStorage.clear();
    localStorage.setItem("apertureprism.serverBase", "https://review.example.com");
    const remote = await import("../lib/api-base");
    await remote.initLocalApiBase();
    const remoteAuth = await import("../lib/auth");
    expect(remoteAuth.getToken()).toBe("");
    expect(remote.isLocalRuntime()).toBe(false);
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

  it("startLocalRuntime 内嵌服务已就绪时直接可用，不重启服务", async () => {
    const invoke = vi.fn(async (command: string) =>
      command === "local_api_token" ? "secret-token" : "http://127.0.0.1:39001",
    );
    stubTauriInternals(invoke);

    const base = await import("../lib/api-base");
    await expect(base.startLocalRuntime()).resolves.toBe(true);
    expect(invoke).not.toHaveBeenCalledWith("restart_local_server");
    expect(base.getLocalApiToken()).toBe("secret-token");
    expect(base.getApiBase()).toBe("http://127.0.0.1:39001");
  });

  it("startLocalRuntime 取不到地址时重启内嵌服务并重试", async () => {
    let restarted = false;
    const invoke = vi.fn(async (command: string) => {
      if (command === "restart_local_server") {
        restarted = true;
        return 39002;
      }
      if (command === "local_api_base") {
        if (!restarted) throw new Error("local backend is not running");
        return "http://127.0.0.1:39002";
      }
      if (command === "local_api_token") return "secret-token";
      throw new Error(`unexpected command: ${command}`);
    });
    stubTauriInternals(invoke);

    const base = await import("../lib/api-base");
    await expect(base.startLocalRuntime()).resolves.toBe(true);
    expect(invoke.mock.calls.map(([command]) => command)).toContain(
      "restart_local_server",
    );
    expect(base.getApiBase()).toBe("http://127.0.0.1:39002");
  });

  it("startLocalRuntime 重启失败或仍无地址时返回 false，不留下半配置", async () => {
    const invoking = vi.fn(async (command: string) => {
      if (command === "restart_local_server") return 39003;
      throw new Error(`${command} unavailable`);
    });
    stubTauriInternals(invoking);
    const base = await import("../lib/api-base");
    await expect(base.startLocalRuntime()).resolves.toBe(false);
    expect(base.getApiBase()).toBe("");
    expect(base.getLocalApiToken()).toBe("");
    expect(base.getLastLocalRuntimeError()).toContain("local_api_base");
  });

  it("startLocalRuntime 把原生壳的错误详情（含 backend.log）透传出来", async () => {
    const detail =
      "spawn /data/app/x/lib/arm64/libnode.so failed: Permission denied\n--- backend.log（末尾 4KB）---\nCANNOT LINK EXECUTABLE";
    const invoking = vi.fn(async (command: string) => {
      if (command === "restart_local_server") throw detail;
      throw new Error("local backend is not running");
    });
    stubTauriInternals(invoking);
    const base = await import("../lib/api-base");
    await expect(base.startLocalRuntime()).resolves.toBe(false);
    expect(base.getLastLocalRuntimeError()).toBe(detail);
  });

  it("非 Tauri 环境 startLocalRuntime 直接返回 false", async () => {
    const base = await import("../lib/api-base");
    await expect(base.startLocalRuntime()).resolves.toBe(false);
    expect(base.getApiBase()).toBe("");
  });

  it("isAndroidApp 以原生壳 app_platform 为准，不依赖 UA 含 Android", async () => {
    stubTauriInternals(async (command: string) =>
      command === "app_platform" ? "android" : "http://127.0.0.1:39001",
    );
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Phone; OpenHarmony 4.2) AppleWebKit/537.36 ArkWeb Mobile",
    );
    const base = await import("../lib/api-base");
    await base.initNativePlatform();
    expect(base.isAndroidApp()).toBe(true);
  });

  it("app_platform 报告 desktop 时不当作 Android APP", async () => {
    stubTauriInternals(async (command: string) =>
      command === "app_platform" ? "desktop" : "http://127.0.0.1:39001",
    );
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36",
    );
    const base = await import("../lib/api-base");
    await base.initNativePlatform();
    expect(base.isAndroidApp()).toBe(false);
  });

  it("旧壳没有 app_platform 命令时回退到 UA 判断", async () => {
    stubTauriInternals(async () => {
      throw new Error("unknown command app_platform");
    });
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Linux; Android 12; BAL-AL00) AppleWebKit/537.36",
    );
    const base = await import("../lib/api-base");
    await base.initNativePlatform();
    expect(base.isAndroidApp()).toBe(true);

    vi.resetModules();
    stubTauriInternals(async () => {
      throw new Error("unknown command app_platform");
    });
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    );
    const mac = await import("../lib/api-base");
    await mac.initNativePlatform();
    expect(mac.isAndroidApp()).toBe(false);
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

  it("本地服务请求自动带 Bearer 令牌，用户自建服务器不带", async () => {
    stubTauriInternals(async (command: string) =>
      command === "local_api_token" ? "secret-token" : "http://127.0.0.1:39001",
    );
    const base = await import("../lib/api-base");
    await base.initLocalApiBase();

    const headers: Array<HeadersInit | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        headers.push(init?.headers);
        return new Response("{}", { status: 200 });
      }),
    );
    base.installApiBaseFetch();

    await window.fetch("/events/poll");
    const localAuth = new Headers(headers.at(-1)).get("authorization");
    expect(localAuth).toBe("Bearer secret-token");

    base.setServerBase("https://review.example.com");
    await window.fetch("/tasks");
    const remoteAuth = new Headers(headers.at(-1)).get("authorization");
    expect(remoteAuth).toBeNull();
  });
});
