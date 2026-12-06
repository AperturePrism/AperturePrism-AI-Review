import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { loadConfig } from "./index.js";

const validEnvironment = {
  DATABASE_URL: "postgresql://prism:secret@localhost:5432/prism",
  REDIS_URL: "redis://localhost:6379",
};

describe("loadConfig", () => {
  it("loads defaults and freezes the result", () => {
    const config = loadConfig(validEnvironment);
    expect(config).toMatchObject({
      environment: "development",
      port: 30001,
      logLevel: "info",
      // 必须与 compose 的 API PORT 一致，否则 QQ 机器人开箱即用连不上 API。
      qqBotApiBaseUrl: "http://api:30001",
      authRateLimit: 20,
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it("rejects missing and invalid connection URLs", () => {
    expect(() => loadConfig({})).toThrow(ZodError);
    expect(() =>
      loadConfig({ ...validEnvironment, DATABASE_URL: "https://localhost/db" }),
    ).toThrow("DATABASE_URL must use postgres:// or postgresql://");
  });

  it("defaults AP_RUNTIME to server", () => {
    expect(loadConfig(validEnvironment).runtime).toBe("server");
  });

  it("allows REDIS_URL to be omitted in local mode", () => {
    const config = loadConfig({
      DATABASE_URL: validEnvironment.DATABASE_URL,
      AP_RUNTIME: "local",
    });
    expect(config.runtime).toBe("local");
    expect(config.redisUrl.length).toBeGreaterThan(0);
  });

  it("requires REDIS_URL in server mode", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: validEnvironment.DATABASE_URL,
        AP_RUNTIME: "server",
      }),
    ).toThrow(/REDIS_URL/);
  });

  it("still validates an explicitly provided REDIS_URL in local mode", () => {
    expect(() =>
      loadConfig({
        DATABASE_URL: validEnvironment.DATABASE_URL,
        AP_RUNTIME: "local",
        REDIS_URL: "https://localhost/redis",
      }),
    ).toThrow("REDIS_URL must use redis:// or rediss://");
  });

  it("parses GITHUB_PAT and defaults it to undefined", () => {
    expect(loadConfig(validEnvironment).githubPat).toBeUndefined();
    expect(
      loadConfig({ ...validEnvironment, GITHUB_PAT: "ghp_example" }).githubPat,
    ).toBe("ghp_example");
  });

  it("keeps server behavior unchanged when GITHUB_PAT is set", () => {
    const config = loadConfig({ ...validEnvironment, GITHUB_PAT: "ghp_example" });
    expect(config.runtime).toBe("server");
    expect(config.redisUrl).toBe(validEnvironment.REDIS_URL);
    expect(config.githubPat).toBe("ghp_example");
  });

  it("defaults local LLM gateway settings to undefined", () => {
    const config = loadConfig(validEnvironment);
    expect(config.localLlmBaseUrl).toBeUndefined();
    expect(config.localLlmApiKey).toBeUndefined();
    expect(config.localLlmModel).toBeUndefined();
  });

  it("parses local LLM gateway settings in local mode", () => {
    const config = loadConfig({
      DATABASE_URL: validEnvironment.DATABASE_URL,
      AP_RUNTIME: "local",
      LOCAL_LLM_BASE_URL: "http://127.0.0.1:11434/v1",
      LOCAL_LLM_API_KEY: "local-key",
      LOCAL_LLM_MODEL: "qwen2.5-14b-instruct",
    });
    expect(config.localLlmBaseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(config.localLlmApiKey).toBe("local-key");
    expect(config.localLlmModel).toBe("qwen2.5-14b-instruct");
  });

  it("rejects a malformed local LLM base URL", () => {
    expect(() =>
      loadConfig({
        ...validEnvironment,
        LOCAL_LLM_BASE_URL: "not a url",
      }),
    ).toThrow(ZodError);
  });

  it("rejects ports outside the TCP range", () => {
    expect(() => loadConfig({ ...validEnvironment, PORT: "70000" })).toThrow(
      ZodError,
    );
  });

  it("parses QQ bot protocol config and drops invalid entries", () => {
    const config = loadConfig({
      ...validEnvironment,
      QQ_BOT_PROTOCOLS: JSON.stringify({
        onebot11: {
          baseUrl: "http://127.0.0.1:3000",
          accessToken: "t",
          gatewayUrl: "ws://x",
        },
        satori: { baseUrl: "http://127.0.0.1:3100" },
        broken: { baseUrl: "" },
      }),
    });
    expect(config.qqBotProtocols).toEqual({
      onebot11: {
        baseUrl: "http://127.0.0.1:3000",
        accessToken: "t",
        gatewayUrl: "ws://x",
      },
      satori: { baseUrl: "http://127.0.0.1:3100" },
    });
  });

  it("rejects malformed QQ_BOT_PROTOCOLS JSON", () => {
    expect(() =>
      loadConfig({ ...validEnvironment, QQ_BOT_PROTOCOLS: "not json" }),
    ).toThrow("QQ_BOT_PROTOCOLS must be a JSON object");
  });
});
