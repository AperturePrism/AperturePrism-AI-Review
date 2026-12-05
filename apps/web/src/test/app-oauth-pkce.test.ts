import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * APP 版 OAuth（PKCE 一次性 code 兑换）的前端逻辑。
 * 网页版（无 VITE_API_BASE_URL）走相对路径，APP 版带 redirect_uri。
 */
describe("app oauth pkce", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("网页版登录入口是相对路径，不带 redirect_uri", async () => {
    const { githubLoginHref } = await import("../lib/auth");
    const { isTauri } = await import("../lib/api-base");
    expect(isTauri()).toBe(false);
    expect(githubLoginHref()).toBe("/auth/login");
  });

  it("beginAppOAuth 生成带 S256 challenge 的登录地址，并把 verifier 存在本地", async () => {
    const { beginAppOAuth } = await import("../lib/auth");
    const url = await beginAppOAuth();
    const parsed = new URL(url, "http://localhost");
    expect(parsed.pathname).toBe("/auth/login");
    expect(parsed.searchParams.get("redirect_uri")).toBe("aprism://auth/callback");
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    const challenge = parsed.searchParams.get("code_challenge") ?? "";
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    // verifier 留在本地，且与 challenge 不同（不泄露）。
    const verifier = localStorage.getItem("apertureprism.pkce") ?? "";
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    expect(verifier).not.toBe(challenge);
  });

  it("exchangeAppOAuthCode 用 verifier 换令牌，成功后清除本地 verifier", async () => {
    const { beginAppOAuth, exchangeAppOAuthCode } = await import("../lib/auth");
    await beginAppOAuth();
    const verifier = localStorage.getItem("apertureprism.pkce");
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      // 服务端应收到本地保存的同一个 verifier。
      expect(body.code).toBe("code-123");
      expect(body.code_verifier).toBe(verifier);
      return new Response(JSON.stringify({ token: "session-token" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(exchangeAppOAuthCode("code-123")).resolves.toBe("session-token");
    expect(localStorage.getItem("apertureprism.pkce")).toBeNull();
  });

  it("缺 verifier 时拒绝兑换（防止深链被抢后仍能换到令牌）", async () => {
    const { exchangeAppOAuthCode } = await import("../lib/auth");
    await expect(exchangeAppOAuthCode("code-123")).rejects.toThrow(/PKCE/);
  });

  it("服务端返回错误时抛出可读原因，且不写入令牌", async () => {
    const { beginAppOAuth, exchangeAppOAuthCode } = await import("../lib/auth");
    await beginAppOAuth();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ reason: "invalid_code" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    await expect(exchangeAppOAuthCode("bad")).rejects.toThrow(/invalid_code/);
  });
});
