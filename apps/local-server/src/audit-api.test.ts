/**
 * 本地审计：写操作留痕、分页与过滤、管理员限制、密钥不外泄。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";
import type { LocalAccount } from "./accounts.js";

const TOKEN = "audit-owner-token";
const MEMBER_TOKEN = "audit-member-token";
const MASTER_KEY = Buffer.alloc(32, 7).toString("base64");
const SECRET = "sk-live-secret-0123456789";
const PAT = "ghp_auditPATvalue0123456789";

type AuditItem = {
  id: string;
  actor: string;
  action: string;
  target: string | null;
  detail: Record<string, unknown>;
  ip: string | null;
  createdAt: string;
};

interface Harness {
  base: string;
  runtime: LocalRuntime;
  server: LocalServer;
  dir: string;
}

const harnesses: Harness[] = [];

async function start(
  runtimeOverride?: (runtime: LocalRuntime) => LocalRuntime,
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "aprism-local-audit-"));
  const runtime = createLocalRuntime({
    dataDir: dir,
    env: { CREDENTIAL_MASTER_KEY: MASTER_KEY },
  });
  const server = createLocalServer(
    { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
    runtimeOverride ? runtimeOverride(runtime) : runtime,
  );
  const { port } = await server.start();
  const harness = { base: `http://127.0.0.1:${port}`, runtime, server, dir };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (!harness) continue;
    await harness.server.close();
    await harness.runtime.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

const jsonHeaders = {
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
};

async function audit(
  base: string,
  query = "",
  token = TOKEN,
): Promise<{ items: AuditItem[]; total?: number; nextOffset?: number }> {
  const response = await fetch(`${base}/audit${query}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as {
    items: AuditItem[];
    total?: number;
    nextOffset?: number;
  };
}

describe("local audit log", () => {
  it("records local write operations without leaking secrets", async () => {
    const { base } = await start();

    const setting = await fetch(`${base}/settings`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ key: "pr_auto_review", value: "false" }),
    });
    expect(setting.status).toBe(200);

    const provider = await fetch(`${base}/providers`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        provider: "openai",
        baseUrl: "https://api.example.com/v1",
        model: "gpt-4o-mini",
        apiKey: SECRET,
      }),
    });
    expect(provider.status).toBe(200);

    const repository = await fetch(`${base}/repositories`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ fullName: "octo/demo" }),
    });
    expect(repository.status).toBe(200);

    const scans = await fetch(`${base}/scans/config`, {
      method: "PUT",
      headers: jsonHeaders,
      body: JSON.stringify({ enabled: false }),
    });
    expect(scans.status).toBe(200);

    const pat = await fetch(`${base}/integrations/github`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ pat: PAT }),
    });
    expect(pat.status).toBe(200);

    const backup = await fetch(`${base}/backup`, {
      method: "POST",
      headers: jsonHeaders,
    });
    expect(backup.status).toBe(200);

    const { items } = await audit(base);
    const actions = items.map((item) => item.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "settings.update",
        "provider.save",
        "repository.add",
        "scans.config",
        "github.pat.save",
        "backup.create",
      ]),
    );
    for (const item of items) {
      expect(item.actor).toBe("local");
      expect(item.ip).toBeNull();
      expect(typeof item.createdAt).toBe("string");
      expect(Number.isNaN(Date.parse(item.createdAt))).toBe(false);
    }
    // 审计 payload 里不能出现 Provider 密钥或 GitHub PAT。
    const serialized = JSON.stringify(items);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(PAT);
  });

  it("paginates and filters by action", async () => {
    const { base } = await start();
    for (const value of ["true", "false", "true"]) {
      const response = await fetch(`${base}/settings`, {
        method: "PUT",
        headers: jsonHeaders,
        body: JSON.stringify({ key: "pr_auto_review", value }),
      });
      expect(response.status).toBe(200);
    }
    await fetch(`${base}/repositories`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ fullName: "octo/demo" }),
    });

    const first = await audit(base, "?limit=2");
    expect(first.items).toHaveLength(2);
    expect(first.nextOffset).toBe(2);

    const second = await audit(base, "?limit=2&offset=2");
    const firstIds = new Set(first.items.map((item) => item.id));
    for (const item of second.items) expect(firstIds.has(item.id)).toBe(false);

    const filtered = await audit(base, "?action=repository.add");
    expect(filtered.items).not.toHaveLength(0);
    for (const item of filtered.items) expect(item.action).toBe("repository.add");

    const byActor = await audit(base, "?actor=local");
    expect(byActor.items.length).toBeGreaterThanOrEqual(3);

    const badLimit = await fetch(`${base}/audit?limit=0`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(badLimit.status).toBe(400);
    const tooLarge = await fetch(`${base}/audit?limit=201`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(tooLarge.status).toBe(400);
    const badOffset = await fetch(`${base}/audit?offset=-1`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(badOffset.status).toBe(400);
  });

  it("reports the total, filters by time window and audits manual tasks", async () => {
    const { base } = await start();
    const queued = await fetch(`${base}/tasks/manual`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        repositoryFullName: "octo/demo",
        number: 7,
        taskType: "issue_analysis",
      }),
    });
    expect(queued.status).toBe(200);

    const page = await audit(base);
    expect(page.total).toBeGreaterThanOrEqual(1);
    const taskEntry = page.items.find((item) => item.action === "task.create");
    expect(taskEntry).toMatchObject({
      actor: "local",
      target: "octo/demo#7",
      ip: null,
    });
    expect(taskEntry?.detail).toMatchObject({
      taskType: "issue_analysis",
      outcome: "created",
    });

    // 时间窗过滤：未来区间的记录数为 0，过去区间包含已有记录。
    const future = await audit(base, "?since=2999-01-01T00:00:00.000Z");
    expect(future.items).toEqual([]);
    expect(future.total).toBe(0);
    const past = await audit(base, "?until=2999-01-01T00:00:00.000Z");
    expect(past.total).toBe(page.total);

    for (const query of ["?since=not-a-date", "?until=nope"]) {
      const bad = await fetch(`${base}/audit${query}`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      expect(bad.status, query).toBe(400);
    }
  });

  it("rejects non-admin readers with 403", async () => {
    const member: LocalAccount = {
      login: "member",
      displayName: "成员",
      isAdmin: false,
      isReadOnly: false,
      hasPassword: false,
      authMethod: "github",
    };
    const { base } = await start((runtime) => ({
      ...runtime,
      authenticateSession: async (token: string) =>
        token === MEMBER_TOKEN ? member : null,
    }));

    const denied = await fetch(`${base}/audit`, {
      headers: { authorization: `Bearer ${MEMBER_TOKEN}` },
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({
      status: "error",
      reason: "forbidden",
    });

    // 备份含账号凭据哈希与审计数据，列表与下载都只对管理员开放。
    for (const path of ["/backup", "/backup/anything.sqlite/download"]) {
      const backup = await fetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${MEMBER_TOKEN}` },
      });
      expect(backup.status, path).toBe(403);
    }

    // 同一身份仍可读取非管理员的只读接口。
    const settings = await fetch(`${base}/settings`, {
      headers: { authorization: `Bearer ${MEMBER_TOKEN}` },
    });
    expect(settings.status).toBe(200);

    // 写操作对成员关闭。
    const write = await fetch(`${base}/settings`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${MEMBER_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ key: "pr_auto_review", value: "true" }),
    });
    expect(write.status).toBe(403);
  });
});
