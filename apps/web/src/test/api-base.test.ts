import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeServerBase } from "../lib/api-base";

describe("api-base 运行时服务器地址", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });
  afterEach(() => {
    localStorage.clear();
  });

  it("normalizeServerBase 补协议、去末尾斜杠、拒绝非 http(s)", () => {
    expect(normalizeServerBase("review.example.com")).toBe("https://review.example.com");
    expect(normalizeServerBase("http://192.168.1.10:30001/")).toBe("http://192.168.1.10:30001");
    expect(normalizeServerBase("  https://a.example.com/api/  ")).toBe("https://a.example.com/api");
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
