import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createSqliteDatabase,
  type SqliteClient,
} from "@apertureprism/database/sqlite/client";
import { applySqliteMigrations } from "@apertureprism/database/sqlite/migrate";
import { sqliteMigrations } from "./migrations.generated.js";
import { createAccountService, type LocalAccount } from "./accounts.js";
import { createLocalServer, type LocalServer } from "./server.js";

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("local accounts", () => {
  let dir: string;
  let client: SqliteClient;
  let clock: number;
  let githubAnswers: Record<string, unknown>[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aprism-local-accounts-"));
    client = createSqliteDatabase(join(dir, "app.db"));
    applySqliteMigrations(client.raw, sqliteMigrations);
    clock = 1_000_000;
    githubAnswers = [];
  });

  afterEach(() => {
    client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function service(env: NodeJS.ProcessEnv = { GITHUB_OAUTH_CLIENT_ID: "cid" }) {
    const fetchImpl: typeof fetch = async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.endsWith("/login/device/code")) {
        return json({
          device_code: "dev",
          user_code: "ABCD-1234",
          verification_uri: "https://github.com/login/device",
          interval: 5,
          expires_in: 900,
        });
      }
      if (url.endsWith("/login/oauth/access_token")) {
        return json(githubAnswers.shift() ?? { error: "authorization_pending" });
      }
      if (url.endsWith("/user")) return json({ login: "Octo", name: "Octo Cat" });
      return json({}, 404);
    };
    return createAccountService({
      db: client.db,
      env,
      fetchImpl,
      now: () => clock,
    });
  }

  async function signIn(accounts: ReturnType<typeof service>): Promise<string> {
    const { loginId } = await accounts.startLogin();
    githubAnswers.push({ access_token: "gho_stub" });
    clock += 5_000;
    const done = await accounts.pollLogin({ loginId });
    return String(done.token);
  }

  it("requires an OAuth client id", async () => {
    await expect(service({}).startLogin()).rejects.toMatchObject({
      reason: "oauth_not_configured",
    });
  });

  it("logs in through the device flow with a read-only session", async () => {
    const accounts = service();
    const started = await accounts.startLogin();
    const loginId = String(started.loginId);
    expect(started.userCode).toBe("ABCD-1234");

    // 未到轮询间隔不会打扰 GitHub。
    await expect(accounts.pollLogin({ loginId })).resolves.toMatchObject({
      status: "pending",
    });
    clock += 5_000;
    await expect(accounts.pollLogin({ loginId })).resolves.toMatchObject({
      status: "pending",
    });

    githubAnswers.push({ access_token: "gho_stub" });
    clock += 5_000;
    const done = await accounts.pollLogin({ loginId });
    expect(done.status).toBe("ok");
    expect(done.account).toMatchObject({
      login: "octo",
      isAdmin: false,
      isReadOnly: true,
    });

    const session = String(done.token);
    await expect(accounts.authenticate(session)).resolves.toMatchObject({
      login: "octo",
    });
    // 登录完成后 loginId 立即失效。
    await expect(accounts.pollLogin({ loginId })).rejects.toMatchObject({
      reason: "login_expired",
    });

    await accounts.logout(session);
    await expect(accounts.authenticate(session)).resolves.toBeNull();
  });

  it("applies role changes and expires sessions", async () => {
    const accounts = service();
    const session = await signIn(accounts);

    await accounts.updateUser({ login: "Octo", role: "admin" });
    await expect(accounts.authenticate(session)).resolves.toMatchObject({
      isAdmin: true,
      isReadOnly: false,
    });
    await expect(
      accounts.updateUser({ login: "octo", role: "root" }),
    ).rejects.toMatchObject({ reason: "invalid_role" });
    await expect(
      accounts.updateUser({ login: "nobody", role: "member" }),
    ).rejects.toMatchObject({ reason: "user_not_found" });

    clock += 31 * 24 * 60 * 60 * 1000;
    await expect(accounts.authenticate(session)).resolves.toBeNull();

    await accounts.deleteUser({ login: "octo" });
    await expect(accounts.listUsers()).resolves.toEqual({ items: [] });
  });
});

describe("role enforcement", () => {
  let server: LocalServer;
  let port: number;
  const member: LocalAccount = {
    login: "m",
    displayName: "m",
    isAdmin: false,
    isReadOnly: false,
    hasPassword: false,
    authMethod: "github",
  };
  const viewer: LocalAccount = { ...member, login: "v", isReadOnly: true };
  const sessions: Record<string, LocalAccount> = {
    "member-session": member,
    "viewer-session": viewer,
  };

  beforeEach(async () => {
    server = createLocalServer(
      { host: "127.0.0.1", port: 0, dataDir: tmpdir(), token: "owner-secret" },
      {
        status: () => ({ workers: {} }) as never,
        listEvents: async () => ({ items: [] }) as never,
        authenticateSession: async (value) => sessions[value] ?? null,
        listUsers: async () => ({ items: [] }),
        saveSetting: async () => ({ status: "ok" }),
      },
    );
    ({ port } = await server.start());
  });

  afterEach(async () => {
    await server.close();
  });

  async function call(
    method: string,
    path: string,
    bearer: string | null,
    body?: unknown,
  ): Promise<number> {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return response.status;
  }

  it("lets the owner do everything and rejects unknown credentials", async () => {
    await expect(call("GET", "/users", "owner-secret")).resolves.toBe(200);
    await expect(
      call("PUT", "/settings", "owner-secret", { key: "x", value: "y" }),
    ).resolves.toBe(200);
    await expect(call("GET", "/users", "bogus")).resolves.toBe(401);
    await expect(call("GET", "/users", null)).resolves.toBe(401);
  });

  it("limits members to reading and manual tasks", async () => {
    await expect(call("GET", "/auth/me", "member-session")).resolves.toBe(200);
    await expect(call("GET", "/users", "member-session")).resolves.toBe(403);
    await expect(call("GET", "/repo-rules/global", "member-session")).resolves.toBe(403);
    await expect(call("GET", "/repo-rules/abc/file?path=a.md", "member-session")).resolves.toBe(403);
    await expect(call("PUT", "/repo-rules/global", "member-session", {})).resolves.toBe(403);
    await expect(
      call("PUT", "/settings", "member-session", { key: "x", value: "y" }),
    ).resolves.toBe(403);
    await expect(
      call("POST", "/tasks/manual", "member-session", {}),
    ).resolves.not.toBe(403);
  });

  it("keeps read-only users from writing", async () => {
    await expect(call("GET", "/health/live", null)).resolves.toBe(200);
    await expect(
      call("POST", "/tasks/manual", "viewer-session", {}),
    ).resolves.toBe(403);
    await expect(call("GET", "/auth/me", "viewer-session")).resolves.toBe(200);
  });
});
