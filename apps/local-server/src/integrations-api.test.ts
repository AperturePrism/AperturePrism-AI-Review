/**
 * 本地认证与集成接口：/auth/me、/integrations/github、PAT 加密存取、
 * 自动生成主密钥后的 provider 保存，以及重启后仍可解密。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";
import { loadOrCreateCredentialMasterKey } from "./credential-key.js";
import { getSetting } from "./local-store.js";
import {
  GITHUB_PAT_SETTING_KEY,
  readGithubPat,
} from "./model-runtime.js";

const TOKEN = "integrations-token";

interface Harness {
  runtime: LocalRuntime;
  server: LocalServer;
  base: string;
  dir: string;
  env: NodeJS.ProcessEnv;
}

const harnesses: Harness[] = [];
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aprism-integrations-"));
  dirs.push(dir);
  return dir;
}

/** 模拟 index.ts 启动：先解析/生成主密钥写入 env，再创建 runtime。 */
async function open(dir: string, initialEnv: NodeJS.ProcessEnv): Promise<Harness> {
  const env: NodeJS.ProcessEnv = { ...initialEnv };
  if ((env.CREDENTIAL_MASTER_KEY ?? "").trim() === "") {
    env.CREDENTIAL_MASTER_KEY = loadOrCreateCredentialMasterKey(dir, env);
  }
  const runtime = createLocalRuntime({ dataDir: dir, env });
  const server = createLocalServer(
    { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
    runtime,
  );
  const { port } = await server.start();
  const harness: Harness = {
    runtime,
    server,
    base: `http://127.0.0.1:${port}`,
    dir,
    env,
  };
  harnesses.push(harness);
  return harness;
}

async function startHarness(initialEnv: NodeJS.ProcessEnv = {}): Promise<Harness> {
  return open(tempDir(), initialEnv);
}

async function closeHarness(harness: Harness): Promise<void> {
  const index = harnesses.indexOf(harness);
  if (index >= 0) harnesses.splice(index, 1);
  await harness.server.close();
  await harness.runtime.close();
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness) await closeHarness(harness);
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function authHeaders(): Record<string, string> {
  return {
    authorization: `Bearer ${TOKEN}`,
    "content-type": "application/json",
  };
}

async function request(
  harness: Harness,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await fetch(`${harness.base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as unknown) : null,
    text,
  };
}

describe("本地认证 /auth/me", () => {
  it("未带 token 返回 401，带 token 返回本地管理员身份，logout 返回 204", async () => {
    const harness = await startHarness();

    const denied = await fetch(`${harness.base}/auth/me`);
    expect(denied.status).toBe(401);

    const me = await request(harness, "/auth/me", { headers: authHeaders() });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({
      login: "local",
      displayName: "本地用户",
      isAdmin: true,
      isReadOnly: false,
      hasPassword: false,
      authMethod: "bearer",
    });

    const logout = await request(harness, "/auth/logout", {
      method: "POST",
      headers: authHeaders(),
    });
    expect(logout.status).toBe(204);
  });
});

describe("GitHub PAT 加密存储", () => {
  it("加密落库、响应不回显，且 DB 优先于 env", async () => {
    const pat = "ghp_local_secret_123";
    const harness = await startHarness({ GITHUB_PAT: "env-pat" });

    const saved = await request(harness, "/integrations/github", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ pat }),
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toEqual({ status: "ok", configured: true });
    expect(saved.text).not.toContain(pat);

    const sealed = await getSetting(harness.runtime.database().db, GITHUB_PAT_SETTING_KEY);
    expect(typeof sealed).toBe("string");
    expect(sealed).not.toBe(pat);
    expect(sealed?.includes(pat)).toBe(false);

    const status = await request(harness, "/integrations/status", {
      headers: authHeaders(),
    });
    expect(status.status).toBe(200);
    expect((status.body as { github: { configured: boolean } }).github.configured).toBe(true);
    expect(status.text).not.toContain(pat);

    expect(
      await readGithubPat(harness.runtime.database().db, harness.env),
    ).toBe(pat);
    // env 有 GITHUB_PAT 时仍以已保存的 DB 值为准。
    expect(
      await readGithubPat(harness.runtime.database().db, {
        ...harness.env,
        GITHUB_PAT: "env-pat",
      }),
    ).toBe(pat);
  });

  it("未保存时回退 env GITHUB_PAT", async () => {
    const harness = await startHarness();
    const db = harness.runtime.database().db;
    expect(await readGithubPat(db, { GITHUB_PAT: "env-only" })).toBe("env-only");
    expect(await readGithubPat(db, {})).toBeNull();
  });

  it("拒绝空 PAT 与超长 PAT", async () => {
    const harness = await startHarness();
    const empty = await request(harness, "/integrations/github", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ pat: "   " }),
    });
    expect(empty.status).toBe(400);

    const tooLong = await request(harness, "/integrations/github", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ pat: "x".repeat(513) }),
    });
    expect(tooLong.status).toBe(400);
  });

  it("重启后读取 credential.key 仍能解密已存 PAT", async () => {
    const dir = tempDir();
    const pat = "ghp_restart_secret";
    const first = await open(dir, {});
    const saved = await request(first, "/integrations/github", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ pat }),
    });
    expect(saved.status).toBe(200);
    await closeHarness(first);

    // 新进程没有 CREDENTIAL_MASTER_KEY，必须从 credential.key 读回同一密钥。
    const second = await open(dir, {});
    expect(
      await readGithubPat(second.runtime.database().db, second.env),
    ).toBe(pat);
  });
});

describe("自动生成主密钥后的 provider 保存", () => {
  it("POST /providers 带 apiKey 不再返回 master_key_missing", async () => {
    const harness = await startHarness();

    const saved = await request(harness, "/providers", {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        provider: "local",
        baseUrl: "https://model.test/v1",
        model: "test-model",
        apiKey: "sk-test-secret",
      }),
    });
    expect(saved.status).toBe(200);
    expect(saved.text).not.toContain("sk-test-secret");

    const list = await request(harness, "/providers", {
      headers: authHeaders(),
    });
    expect(list.status).toBe(200);
    const accounts = (
      list.body as { accounts: { provider: string; available: boolean }[] }
    ).accounts;
    expect(accounts.some((item) => item.provider === "local" && item.available)).toBe(true);
    expect(list.text).not.toContain("sk-test-secret");
  });
});
