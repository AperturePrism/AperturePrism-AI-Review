import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { drizzle } from "drizzle-orm/pg-proxy";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "../../../packages/database/src/schema.js";
import { SHARED_CASES } from "../../../scripts/lib/rollback-plan.cases.mjs";
import { buildRollbackPlan as buildJsRollbackPlan } from "../../../scripts/lib/rollback-plan.mjs";
import type { UpdateHistoryEntry } from "./update-history.js";
import { loadSchemaManifest } from "./schema-manifest.js";
import { currentVersion } from "./update.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const NOW = new Date("2026-12-12T08:00:00.000Z");
const spawnMock = vi.mocked(spawn);
const manifest = loadSchemaManifest();
if (!manifest) throw new Error("schema manifest fixture missing");
const MIGRATIONS = manifest.migrations;
const OLDER = MIGRATIONS.slice(0, -1);
const NEWEST = MIGRATIONS.at(-1)!;

let api: typeof import("./rollback.js");

function attempt(overrides: Partial<UpdateHistoryEntry> = {}): UpdateHistoryEntry {
  return {
    id: "attempt-1",
    at: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    from: "v1.3.0-beta.10",
    to: "v1.3.0-beta.11",
    status: "success",
    ok: true,
    ...overrides,
  };
}

/** Real Drizzle SQL mapping with an in-memory transaction transport (no live DB). */
function historyDatabase(initial: UpdateHistoryEntry[] = []) {
  let stored: string | undefined = JSON.stringify(initial);
  const calls: string[] = [];
  const database = {
    transaction: async <T>(operation: (tx: ReturnType<typeof drizzle>) => Promise<T>): Promise<T> => {
      let staged = stored;
      const tx = drizzle(async (query, params, method) => {
        calls.push(query);
        if (
          query.startsWith("set local ") ||
          query.startsWith("select pg_advisory_xact_lock")
        ) {
          return { rows: [] };
        }
        if (query.startsWith('select "value" from "system_settings"')) {
          return {
            rows: staged === undefined ? [] : method === "all" ? [[staged]] : [{ value: staged }],
          };
        }
        if (query.startsWith('insert into "system_settings"')) {
          staged = String(params[1]);
          return { rows: [] };
        }
        throw new Error(`Unexpected SQL: ${query}`);
      });
      const result = await operation(tx);
      stored = staged;
      return result;
    },
  };
  return {
    db: database as unknown as PostgresJsDatabase<typeof schema>,
    calls,
    items: () => (stored === undefined ? [] : (JSON.parse(stored) as UpdateHistoryEntry[])),
  };
}

function makeResponse() {
  const events = new EventEmitter();
  let body = "";
  let status = 0;
  const write = vi.fn((chunk: string) => {
    body += chunk;
    return true;
  });
  const writeHead = vi.fn((code: number) => {
    status = code;
  });
  const end = vi.fn((chunk?: string) => {
    body += chunk ?? "";
  });
  const response = Object.assign(events, { write, writeHead, end, destroy: vi.fn() });
  return {
    response: response as unknown as ServerResponse,
    body: () => body,
    status: () => status,
    json: () => JSON.parse(body) as Record<string, unknown>,
    sse: () =>
      body
        .split("\n\n")
        .flatMap((part) => {
          const type = part.match(/^event: (.+)$/m)?.[1];
          const data = part.match(/^data: (.+)$/m)?.[1];
          return type && data
            ? [{ type, data: JSON.parse(data) as Record<string, unknown> }]
            : [];
        }),
  };
}

function makeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: vi.fn(),
  });
  spawnMock.mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return child;
}

function request(body: unknown, query = ""): IncomingMessage {
  const stream = Readable.from([JSON.stringify(body)]) as unknown as IncomingMessage;
  (stream as unknown as { url: string }).url = `/update/rollback${query}`;
  return stream;
}

const APPLIED = MIGRATIONS.map((item) => ({ tag: item.tag, when: item.when }));

function deps(overrides: Partial<Parameters<typeof api.handleUpdateRollback>[6]> = {}) {
  return {
    readAppliedMigrations: vi.fn(async () => APPLIED),
    readImageManifest: vi.fn(async () => ({ schemaVersion: "old", migrations: MIGRATIONS })),
    ...overrides,
  };
}

beforeEach(async () => {
  vi.resetModules();
  spawnMock.mockReset();
  vi.setSystemTime(NOW);
  api = await import("./rollback.js");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("POST /update/rollback access control and confirmation", () => {
  it("requires admin before reading anything", async () => {
    const history = historyDatabase();
    const res = makeResponse();
    const readApplied = vi.fn();
    await api.handleUpdateRollback(
      request({ mode: "compatible", confirm: "ROLLBACK" }),
      res.response,
      "request-1",
      false,
      history.db,
      undefined,
      { readAppliedMigrations: readApplied },
    );
    expect(res.status()).toBe(403);
    expect(readApplied).not.toHaveBeenCalled();
    expect(history.calls).toEqual([]);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    [{ mode: "compatible" }, "confirmation_required"],
    [{ mode: "compatible", confirm: "rollback" }, "confirmation_required"],
    [{ mode: "destroy", confirm: "ROLLBACK" }, "invalid mode"],
    [{ confirm: "ROLLBACK" }, "invalid mode"],
    [{ mode: "compatible", confirm: "ROLLBACK", target: "v1.2.3\n" }, "invalid target"],
  ])("rejects %j with %s before side effects", async (body, reason) => {
    const history = historyDatabase([attempt()]);
    const res = makeResponse();
    const audit = vi.fn();
    const readImageManifest = vi.fn();
    await api.handleUpdateRollback(
      request(body),
      res.response,
      "request-1",
      true,
      history.db,
      audit,
      { readImageManifest },
    );
    expect(res.status()).toBe(400);
    expect(res.json()).toMatchObject({ reason });
    expect(audit).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
    expect(readImageManifest).not.toHaveBeenCalled();
  });

  it("refuses a rollback while an update is still in progress", async () => {
    const history = historyDatabase([attempt({ status: "running" })]);
    const res = makeResponse();
    await api.handleUpdateRollback(
      request({ mode: "compatible", confirm: "ROLLBACK", target: "v1.3.0-beta.10" }),
      res.response,
      "request-1",
      true,
      history.db,
      undefined,
      deps(),
    );
    expect(res.status()).toBe(409);
    expect(res.json()).toMatchObject({ reason: "update_in_progress" });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("compatible rollback keeps the database", () => {
  it("switches the image only, records history and audit, and never restores", async () => {
    const history = historyDatabase([attempt()]);
    const child = makeChild();
    const res = makeResponse();
    const audit = vi.fn();
    const completion = api.handleUpdateRollback(
      request({ mode: "compatible", confirm: "ROLLBACK", target: "v1.3.0-beta.10" }),
      res.response,
      "request-1",
      true,
      history.db,
      audit,
      deps(),
    );
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
    const args = spawnMock.mock.calls[0]?.[1] as string[];
    expect(args).toEqual(expect.arrayContaining(["--rollback", "--mode", "compatible"]));
    expect(args).toEqual(expect.arrayContaining(["--target", "v1.3.0-beta.10"]));
    // 兼容回滚绝不执行恢复：既不传恢复模式，也不带备份文件。
    expect(args).not.toContain("--backup-file");
    expect(args).not.toContain("restore");

    expect(res.sse()[0]).toMatchObject({
      type: "plan",
      data: { allowed: true, reason: "schema_compatible", dataLoss: false },
    });
    expect(history.items()[0]).toMatchObject({
      kind: "rollback",
      mode: "compatible",
      // 回滚发起时的版本取自运行时 package.json，不要在断言里写死版本号，否则每次发版 CI 都会红。
      from: currentVersion(),
      to: "v1.3.0-beta.10",
      status: "running",
      schemaBefore: manifest.schemaVersion,
      reason: "schema_compatible",
    });
    expect(history.items()[0]?.startedAt).toEqual(NOW.toISOString());
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "compatible",
        target: "v1.3.0-beta.10",
        dataLoss: false,
        appliedMigrations: MIGRATIONS.map((item) => item.tag),
      }),
    );
    expect(args.join(" ")).not.toMatch(/psql|ON_ERROR_STOP/);

    child.emit("close", 0);
    await completion;
    expect(history.items()[0]).toMatchObject({ status: "pending", kind: "rollback" });
    expect(history.items()[0]?.finishedAt).toEqual(NOW.toISOString());
    expect(res.sse().at(-1)).toMatchObject({
      type: "done",
      data: { ok: true, applied: "v1.3.0-beta.10", mode: "compatible", dataLoss: false },
    });
  });

  it("rejects an incompatible rollback with the reason and touches nothing", async () => {
    const history = historyDatabase([attempt()]);
    const res = makeResponse();
    const audit = vi.fn();
    const readImageManifest = vi.fn(async () => ({
      schemaVersion: "older",
      migrations: OLDER,
    }));
    await api.handleUpdateRollback(
      request({ mode: "compatible", confirm: "ROLLBACK", target: "v1.3.0-beta.10" }),
      res.response,
      "request-1",
      true,
      history.db,
      audit,
      { readAppliedMigrations: async () => APPLIED, readImageManifest },
    );
    expect(res.status()).toBe(409);
    expect(res.json()).toMatchObject({
      reason: "schema_incompatible",
      plan: { allowed: false, blockingMigrations: [NEWEST.tag], dataLoss: false, steps: [] },
    });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(history.calls.some((query) => query.startsWith("insert"))).toBe(false);
    expect(history.items()).toEqual([attempt()]);
  });

  it("rejects when the old image declares no schema manifest", async () => {
    const res = makeResponse();
    await api.handleUpdateRollback(
      request({ mode: "compatible", confirm: "ROLLBACK", target: "v1.3.0-beta.14" }),
      res.response,
      "request-1",
      true,
      historyDatabase([attempt()]).db,
      undefined,
      { readAppliedMigrations: async () => APPLIED, readImageManifest: async () => null },
    );
    expect(res.status()).toBe(409);
    expect(res.json()).toMatchObject({ reason: "target_schema_unknown", plan: { allowed: false } });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

describe("restore rollback is explicit and destructive", () => {
  it("runs the restore path with the backup file and flags data loss", async () => {
    const history = historyDatabase([attempt()]);
    const child = makeChild();
    const res = makeResponse();
    const completion = api.handleUpdateRollback(
      request({
        mode: "restore",
        confirm: "ROLLBACK",
        target: "v1.3.0-beta.10",
        backupFile: "/app/backups/2026-12-12T07-00-00-000Z.sql",
      }),
      res.response,
      "request-1",
      true,
      history.db,
      vi.fn(),
      { readAppliedMigrations: async () => APPLIED, readImageManifest: async () => ({ schemaVersion: "older", migrations: OLDER }) },
    );
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
    const args = spawnMock.mock.calls[0]?.[1] as string[];
    expect(args).toEqual(expect.arrayContaining(["--mode", "restore"]));
    expect(args).toEqual(
      expect.arrayContaining([
        "--backup-file",
        "/app/backups/2026-12-12T07-00-00-000Z.sql",
      ]),
    );
    expect(history.items()[0]).toMatchObject({
      kind: "rollback",
      mode: "restore",
      backupFile: "/app/backups/2026-12-12T07-00-00-000Z.sql",
    });
    expect(res.sse()[0]).toMatchObject({
      type: "plan",
      data: { allowed: true, dataLoss: true, reason: "backup_restore" },
    });
    child.emit("close", 0);
    await completion;
    expect(res.sse().at(-1)).toMatchObject({
      type: "done",
      data: { ok: true, mode: "restore", dataLoss: true },
    });
  });

  it.each(["/etc/passwd.sql", "/app/backups/../secrets.sql", "relative.sql"])(
    "rejects backup paths outside /app/backups (%s)",
    async (backupFile) => {
      const res = makeResponse();
      const history = historyDatabase([attempt()]);
      await api.handleUpdateRollback(
        request({ mode: "restore", confirm: "ROLLBACK", target: "v1.3.0-beta.10", backupFile }),
        res.response,
        "request-1",
        true,
        history.db,
        undefined,
        deps(),
      );
      expect(res.status()).toBe(400);
      expect(res.json()).toMatchObject({ reason: "invalid backup file" });
      expect(spawnMock).not.toHaveBeenCalled();
      expect(history.items()).toEqual([attempt()]);
    },
  );

  it("refuses to restore without a backup file", async () => {
    const history = historyDatabase([attempt()]);
    const res = makeResponse();
    await api.handleUpdateRollback(
      request({ mode: "restore", confirm: "ROLLBACK", target: "v1.3.0-beta.10" }),
      res.response,
      "request-1",
      true,
      history.db,
      undefined,
      deps(),
    );
    expect(res.status()).toBe(409);
    expect(res.json()).toMatchObject({ reason: "backup_missing", plan: { steps: [] } });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(history.items()).toEqual([attempt()]);
  });

  it("reuses the backup recorded by the last update", async () => {
    const child = makeChild();
    const history = historyDatabase([
      attempt({ backupFile: "/app/backups/last.sql", backupAt: "2026-12-12T07:00:00.000Z" }),
    ]);
    const res = makeResponse();
    const completion = api.handleUpdateRollback(
      request({ mode: "restore", confirm: "ROLLBACK", target: "v1.3.0-beta.10" }),
      res.response,
      "request-1",
      true,
      history.db,
      undefined,
      deps(),
    );
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["--backup-file", "/app/backups/last.sql"]),
    );
    expect(history.items()[0]).toMatchObject({
      backupFile: "/app/backups/last.sql",
      backupAt: "2026-12-12T07:00:00.000Z",
    });
    child.emit("close", 0);
    await completion;
  });
});

describe("GET /update/rollback/plan", () => {
  it("returns both plans, applied migrations and the default target from history", async () => {
    const history = historyDatabase([attempt()]);
    const res = makeResponse();
    const readApplied = vi.fn(async () => APPLIED);
    await api.handleRollbackPlan(
      request({}, "?target=v1.3.0-beta.10"),
      res.response,
      "request-1",
      true,
      history.db,
      { readAppliedMigrations: readApplied, readImageManifest: async () => ({ schemaVersion: "older", migrations: OLDER }) },
    );
    expect(res.status()).toBe(200);
    expect(res.json()).toMatchObject({
      target: "v1.3.0-beta.10",
      schemaVersion: manifest.schemaVersion,
      appliedMigrations: MIGRATIONS.map((item) => item.tag),
      plans: {
        compatible: { allowed: false, reason: "schema_incompatible" },
        restore: { allowed: false, reason: "backup_missing" },
      },
    });
  });

  it("falls back to the previous version recorded in history", async () => {
    const res = makeResponse();
    await api.handleRollbackPlan(
      request({}, ""),
      res.response,
      "request-1",
      true,
      historyDatabase([attempt()]).db,
      deps({ readImageManifest: async () => ({ schemaVersion: "old", migrations: MIGRATIONS }) }),
    );
    expect(res.json()).toMatchObject({
      target: "v1.3.0-beta.10",
      plans: { compatible: { allowed: true } },
    });
  });

  it("requires admin", async () => {
    const res = makeResponse();
    await api.handleRollbackPlan(
      request({}, ""),
      res.response,
      "request-1",
      false,
      historyDatabase().db,
      deps(),
    );
    expect(res.status()).toBe(403);
  });
});

describe("TS and shell planners agree", () => {
  it.each([
    ["compatible", APPLIED, MIGRATIONS, null],
    ["compatible", APPLIED, OLDER, null],
    ["compatible", OLDER, MIGRATIONS, null],
    ["compatible", APPLIED, null, null],
    ["compatible", APPLIED, MIGRATIONS, "/app/backups/a.sql"],
    ["restore", APPLIED, OLDER, "/app/backups/a.sql"],
    ["restore", APPLIED, OLDER, null],
    ["restore", APPLIED, null, null],
    ["downgrade", APPLIED, MIGRATIONS, null],
  ])("mode=%s current=%# target=%# backup=%s", async (mode, current, target, backup) => {
    const input = {
      mode: mode as string,
      targetTag: "v1.3.0-beta.10",
      currentMigrations: current as { tag: string; when: number }[],
      targetMigrations: target as { tag: string; when: number }[] | null,
      backupFile: backup as string | null,
    };
    const { buildRollbackPlan } = await import("./rollback-plan.js");
    expect(buildRollbackPlan(input)).toEqual(buildJsRollbackPlan(input));
  });
});

describe("shared compatibility cases (same list as the shell planner)", () => {
  it.each(SHARED_CASES.map((item) => [item.name, item] as const))("%s", async (_name, item) => {
    const { buildRollbackPlan } = await import("./rollback-plan.js");
    expect(buildRollbackPlan(item.input)).toMatchObject(item.expected);
    expect(buildRollbackPlan(item.input)).toEqual(buildJsRollbackPlan(item.input));
  });
});
