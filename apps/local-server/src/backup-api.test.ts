/**
 * 本地备份：快照创建、列表、下载校验、路径穿越防护与恢复流程。
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";

const TOKEN = "backup-token";
const SQLITE_HEADER = "SQLite format 3\0";

type BackupMeta = { name: string; size: number; createdAt: string };

interface Harness {
  base: string;
  port: number;
  runtime: LocalRuntime;
  server: LocalServer;
  dir: string;
}

const harnesses: Harness[] = [];

async function start(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "aprism-local-backup-"));
  const runtime = createLocalRuntime({ dataDir: dir, env: {} });
  const server = createLocalServer(
    { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
    runtime,
  );
  const { port } = await server.start();
  const harness = { base: `http://127.0.0.1:${port}`, port, runtime, server, dir };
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

const headers = { authorization: `Bearer ${TOKEN}` };

async function createBackup(base: string): Promise<BackupMeta> {
  const response = await fetch(`${base}/backup`, {
    method: "POST",
    headers,
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    status: string;
    file: string;
    size: number;
    createdAt: string;
    backup: BackupMeta;
  };
  expect(body.status).toBe("ok");
  // 平铺字段与 backup 对象保持一致，脚本可直接消费 file/size/createdAt。
  expect(body.file).toBe(body.backup.name);
  expect(body.size).toBe(body.backup.size);
  expect(body.createdAt).toBe(body.backup.createdAt);
  return body.backup;
}

async function listBackups(base: string): Promise<BackupMeta[]> {
  const response = await fetch(`${base}/backup`, { headers });
  expect(response.status).toBe(200);
  return ((await response.json()) as { items: BackupMeta[] }).items;
}

function importRequest(
  base: string,
  body: Buffer,
  contentType = "application/octet-stream",
): Promise<Response> {
  return fetch(`${base}/backup/import`, {
    method: "POST",
    headers: { ...headers, "content-type": contentType },
    body: new Uint8Array(body),
  });
}

describe("local backup API", () => {
  it("creates a snapshot, lists it newest first and downloads a valid SQLite file", async () => {
    const { base, dir } = await start();
    const backup = await createBackup(base);

    expect(backup.name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*\.db$/);
    expect(backup.size).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(backup.createdAt))).toBe(false);
    const path = join(dir, "backups", backup.name);
    expect(existsSync(path)).toBe(true);
    expect(statSync(path).size).toBe(backup.size);

    const second = await createBackup(base);
    const items = await listBackups(base);
    expect(items.map((item) => item.name)).toEqual(
      expect.arrayContaining([backup.name, second.name]),
    );
    // 最新在前。
    const [newest, secondNewest] = items;
    expect(
      (newest?.createdAt ?? "").localeCompare(secondNewest?.createdAt ?? ""),
    ).toBeGreaterThanOrEqual(0);

    const download = await fetch(
      `${base}/backup/${encodeURIComponent(backup.name)}/download`,
      { headers },
    );
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(download.headers.get("content-disposition")).toBe(
      `attachment; filename="${backup.name}"`,
    );
    const bytes = Buffer.from(await download.arrayBuffer());
    expect(bytes.subarray(0, 16).toString("latin1")).toBe(SQLITE_HEADER);
    expect(bytes.length).toBe(backup.size);
  });

  it("rejects path traversal and unknown names", async () => {
    const { base } = await start();
    for (const name of [
      "..%2Fapp.db",
      "sub%2Fbackup.db",
      "..%5Capp.db",
      "%2E%2E%2Fapp.db",
    ]) {
      const response = await fetch(`${base}/backup/${name}/download`, {
        headers,
      });
      expect(response.status, name).toBe(400);
    }

    const missing = await fetch(`${base}/backup/missing-2026.db/download`, {
      headers,
    });
    expect(missing.status).toBe(404);
    // 非 .db 名称一律拒绝。
    const wrongSuffix = await fetch(`${base}/backup/config/download`, {
      headers,
    });
    expect(wrongSuffix.status).toBe(400);
  });

  it("rejects invalid uploads before touching app.db", async () => {
    const { base, dir } = await start();
    const before = readFileSync(join(dir, "app.db"));

    const notSqlite = await importRequest(base, Buffer.from("not a database"));
    expect(notSqlite.status).toBe(400);
    expect(await notSqlite.json()).toMatchObject({ reason: "invalid_backup" });

    const badJson = await importRequest(
      base,
      Buffer.from(JSON.stringify({ content: "%%%notbase64%%%" })),
      "application/json",
    );
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({
      reason: "invalid_backup_encoding",
    });

    const wrongType = await importRequest(
      base,
      Buffer.from("{}"),
      "text/plain",
    );
    expect(wrongType.status).toBe(415);

    const emptyContent = await importRequest(
      base,
      Buffer.from(JSON.stringify({})),
      "application/json",
    );
    expect(emptyContent.status).toBe(400);
    expect(await emptyContent.json()).toMatchObject({
      reason: "backup_content_required",
    });

    // app.db 未被破坏，也没有留下临时文件。
    expect(readFileSync(join(dir, "app.db")).equals(before)).toBe(true);
    const backups = await listBackups(base);
    expect(backups).toHaveLength(0);
  });

  it("refuses declared bodies larger than the 64MB limit", async () => {
    const { port } = await start();
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path: "/backup/import",
          method: "POST",
          headers: {
            authorization: `Bearer ${TOKEN}`,
            "content-type": "application/octet-stream",
            "content-length": String(64 * 1024 * 1024 + 1),
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(413);
  });

  it("restores a valid snapshot, keeps a pre-restore copy and asks for a restart", async () => {
    const { base, dir } = await start();
    const backup = await createBackup(base);
    const bytes = readFileSync(join(dir, "backups", backup.name));

    const response = await importRequest(base, bytes);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      needRestart: boolean;
      size: number;
      previousBackup: BackupMeta;
    };
    expect(body.status).toBe("restart_required");
    expect(body.needRestart).toBe(true);
    expect(body.size).toBe(bytes.length);
    expect(body.previousBackup.name).toMatch(/^pre-restore-.*\.db$/);

    // 替换后的 app.db 是合法 SQLite，且包含本应用的表。
    const restored = readFileSync(join(dir, "app.db"));
    expect(restored.subarray(0, 16).toString("latin1")).toBe(SQLITE_HEADER);
    const probe = new DatabaseSync(join(dir, "app.db"));
    try {
      const names = (
        probe.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name);
      expect(names).toEqual(expect.arrayContaining(["subject_results", "audit_logs"]));
    } finally {
      probe.close();
    }

    const items = await listBackups(base);
    expect(items.map((item) => item.name)).toContain(body.previousBackup.name);

    // 恢复审计写在恢复后的库里（旧库已被替换，运行中的连接可能已释放）。
    const restoredProbe = new DatabaseSync(join(dir, "app.db"));
    try {
      const actions = (
        restoredProbe
          .prepare("SELECT action FROM audit_logs ORDER BY created_at")
          .all() as { action: string }[]
      ).map((row) => row.action);
      expect(actions).toEqual(expect.arrayContaining(["backup.import"]));
    } finally {
      restoredProbe.close();
    }
  });

  it("accepts the JSON base64 upload shape", async () => {
    const { base, dir } = await start();
    const backup = await createBackup(base);
    const bytes = readFileSync(join(dir, "backups", backup.name));
    const response = await importRequest(
      base,
      Buffer.from(JSON.stringify({ content: bytes.toString("base64") })),
      "application/json",
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: "restart_required",
      needRestart: true,
    });
  });

  it("deletes a backup by name, rejects bad names and audits the deletion", async () => {
    const { base, dir } = await start();
    const backup = await createBackup(base);
    const path = join(dir, "backups", backup.name);
    expect(existsSync(path)).toBe(true);

    const removed = await fetch(`${base}/backup/${encodeURIComponent(backup.name)}`, {
      method: "DELETE",
      headers,
    });
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({
      name: backup.name,
      deleted: true,
    });
    expect(existsSync(path)).toBe(false);
    expect(await listBackups(base)).toHaveLength(0);

    // 越界文件名与不存在的文件分别 400 / 404。
    for (const name of ["..%2Fapp.db", "sub%2Fbackup.db", "config"]) {
      const rejected = await fetch(`${base}/backup/${name}`, {
        method: "DELETE",
        headers,
      });
      expect(rejected.status, name).toBe(400);
    }
    const missing = await fetch(`${base}/backup/missing-2026.db`, {
      method: "DELETE",
      headers,
    });
    expect(missing.status).toBe(404);

    // 删除留痕：审计里能查到 backup.delete。
    const audit = await fetch(`${base}/audit?action=backup.delete`, { headers });
    expect(audit.status).toBe(200);
    const items = ((await audit.json()) as { items: { action: string; target: string | null }[] })
      .items;
    expect(items.map((item) => item.action)).toEqual(["backup.delete"]);
    expect(items[0]?.target).toBe(backup.name);
  });
});
