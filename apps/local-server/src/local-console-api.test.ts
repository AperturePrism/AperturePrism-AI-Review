import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { users } from "@apertureprism/database/sqlite/schema";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";

const TOKEN = "console-api-token";

type Harness = {
  base: string;
  runtime: LocalRuntime;
  server: LocalServer;
  dir: string;
};

const harnesses: Harness[] = [];

async function start(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "aprism-local-console-"));
  const runtime = createLocalRuntime({ dataDir: dir, env: {} });
  const server = createLocalServer(
    { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
    runtime,
  );
  const { port } = await server.start();
  const harness = {
    base: `http://127.0.0.1:${port}`,
    runtime,
    server,
    dir,
  };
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

const headers = {
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
};

describe("local console APIs", () => {
  it("lists capabilities and toggles the expert team", async () => {
    const { base } = await start();
    const before = await fetch(`${base}/capabilities`, { headers });
    expect(before.status).toBe(200);
    const initial = (await before.json()) as {
      enabled: boolean;
      skills: unknown[];
      experts: unknown[];
    };
    expect(initial.enabled).toBe(false);
    expect(initial.skills.length).toBeGreaterThan(0);
    expect(initial.experts.length).toBeGreaterThan(0);

    const toggle = await fetch(`${base}/capabilities`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ enabled: true }),
    });
    expect(toggle.status).toBe(200);

    const after = (await (
      await fetch(`${base}/capabilities`, { headers })
    ).json()) as { enabled: boolean };
    expect(after.enabled).toBe(true);
  });

  it("serves runtime metrics and alert records", async () => {
    const { base } = await start();
    const response = await fetch(`${base}/metrics`, { headers });
    expect(response.status).toBe(200);
    const snapshot = (await response.json()) as {
      counters: Record<string, number>;
      gauges: Record<string, number>;
      since: string;
    };
    expect(typeof snapshot.since).toBe("string");
    expect(snapshot.gauges["repositories.count"]).toBe(0);
    expect(snapshot.gauges["queue.depth"]).toBe(0);

    const alerts = await fetch(`${base}/alerts`, { headers });
    expect(alerts.status).toBe(200);
    const body = (await alerts.json()) as { items: unknown[] };
    expect(Array.isArray(body.items)).toBe(true);
  });

  it("exposes user roles and updates them through PUT /users/:login", async () => {
    const { base, runtime } = await start();
    const db = runtime.database().db;
    await db.insert(users).values({
      id: "user-1",
      login: "octo",
      displayName: "Octo Cat",
      isAdmin: false,
      isReadOnly: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const listed = (await (await fetch(`${base}/users`, { headers })).json()) as {
      items: {
        login: string;
        isAdmin: boolean;
        isReadOnly: boolean;
      }[];
    };
    expect(listed.items).toEqual([
      expect.objectContaining({
        login: "octo",
        isAdmin: false,
        isReadOnly: true,
      }),
    ]);

    const update = await fetch(`${base}/users/octo`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ isAdmin: true, isReadOnly: false }),
    });
    expect(update.status).toBe(200);

    const after = (await (await fetch(`${base}/users`, { headers })).json()) as {
      items: { login: string; isAdmin: boolean; isReadOnly: boolean }[];
    };
    expect(after.items[0]).toMatchObject({
      login: "octo",
      isAdmin: true,
      isReadOnly: false,
    });
  });
});
