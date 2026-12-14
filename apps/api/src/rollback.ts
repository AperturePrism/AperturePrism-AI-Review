/**
 * 回滚入口：先给出「兼容回滚（保留数据）」与「恢复备份（会丢新数据）」两个计划，
 * 未通过 schema 兼容检查时拒绝兼容回滚；只有显式确认 + 明确备份才执行破坏性恢复。
 *
 * 调用示例：
 *   GET  /update/rollback/plan?target=v1.2.15
 *   POST /update/rollback {"mode":"compatible","confirm":"ROLLBACK","target":"v1.2.15"}
 */
import { spawn } from "node:child_process";
import { resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import * as schema from "../../../packages/database/src/schema.js";
import { serializeSseEvent } from "../../../packages/event-stream/src/index.js";
import {
  buildRollbackPlan,
  COMPATIBLE_MODE,
  isRollbackMode,
  RESTORE_MODE,
  type RollbackMode,
  type RollbackPlan,
} from "./rollback-plan.js";
import {
  loadSchemaManifest,
  type SchemaManifest,
  type SchemaMigration,
} from "./schema-manifest.js";
import {
  finishUpdate,
  patchUpdateEntry,
  readUpdateHistory,
  reserveRollback,
  type UpdateHistoryEntry,
} from "./update-history.js";
import {
  claimUpdateRunning,
  createLineReader,
  currentVersion,
  isUpdateRunning,
  isValidUpdateTarget,
  releaseUpdateRunning,
  updateScriptPath,
} from "./update.js";

type UpdateDatabase = PostgresJsDatabase<typeof schema>;

const API_IMAGE_REPOSITORY =
  process.env.API_IMAGE_REPOSITORY ?? "ghcr.io/apertureprism/apertureprism-ai-review/api";
const CONFIRM_PHRASE = "ROLLBACK";
const BACKUP_DIR = resolve(process.env.BACKUP_DIR ?? "/app/backups");

function isBackupPath(value: string): boolean {
  const path = resolve(value);
  const prefix = process.platform === "win32" ? BACKUP_DIR.toLowerCase() : BACKUP_DIR;
  const candidate = process.platform === "win32" ? path.toLowerCase() : path;
  return candidate.startsWith(`${prefix}${sep}`) && candidate.endsWith(".sql");
}

export interface RollbackDependencies {
  /** 已应用迁移（when + tag）；默认查 drizzle.__drizzle_migrations。 */
  readAppliedMigrations?: (db: UpdateDatabase) => Promise<SchemaMigration[]>;
  /** 目标镜像声明的迁移清单；默认 `docker run … cat /app/schema-manifest.json`。 */
  readImageManifest?: (imageRef: string) => Promise<SchemaManifest | null>;
}

/** 备份恢复必须先停写：停 api 与全部 worker 后才允许覆盖数据库。 */
const QUERY_TIMEOUT_MS = 20_000;

async function readAppliedMigrations(db: UpdateDatabase): Promise<SchemaMigration[]> {
  const rows = (await db.execute(
    sql`select created_at from drizzle.__drizzle_migrations order by created_at`,
  )) as unknown as { created_at?: unknown }[];
  const manifest = loadSchemaManifest();
  const known = new Map((manifest?.migrations ?? []).map((item) => [item.when, item]));
  const migrations: SchemaMigration[] = [];
  for (const row of rows) {
    const when = Number(row.created_at);
    if (!Number.isFinite(when)) continue;
    // 数据库里只有 created_at（= journal 的 when）；映射不到本镜像清单的迁移
    // 说明是别的版本写入的，用 unknown-<when> 保留下来，让兼容检查能发现它。
    const entry = known.get(when);
    migrations.push({
      when,
      tag: entry?.tag ?? `unknown-${when}`,
      ...(entry?.compatibility ? { compatibility: entry.compatibility } : {}),
    });
  }
  return migrations;
}

/** 旧镜像不一定会运行，只能从镜像内读取构建时写入的清单。 */
async function readImageManifest(imageRef: string): Promise<SchemaManifest | null> {
  return new Promise<SchemaManifest | null>((resolve) => {
    let settled = false;
    const done = (value: SchemaManifest | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child;
    try {
      child = spawn(
        "docker",
        ["run", "--rm", "--entrypoint", "cat", imageRef, "/app/schema-manifest.json"],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
    } catch {
      done(null);
      return;
    }
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 进程可能已退出。
      }
      done(null);
    }, QUERY_TIMEOUT_MS);
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    child.on("error", () => {
      clearTimeout(timer);
      done(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        done(null);
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          schemaVersion?: unknown;
          migrations?: unknown;
        };
        if (typeof parsed.schemaVersion !== "string" || !Array.isArray(parsed.migrations)) {
          done(null);
          return;
        }
        const migrations: SchemaMigration[] = [];
        for (const item of parsed.migrations) {
          if (!item || typeof item !== "object") return done(null);
          const entry = item as { tag?: unknown; when?: unknown };
          if (typeof entry.tag !== "string" || typeof entry.when !== "number") return done(null);
          migrations.push({ tag: entry.tag, when: entry.when });
        }
        done({ schemaVersion: parsed.schemaVersion, migrations });
      } catch {
        done(null);
      }
    });
  });
}

interface RollbackContext {
  target: string;
  backupFile: string | null;
  backupAt: string | null;
  applied: SchemaMigration[];
  schemaBefore: string | null;
  plans: Record<RollbackMode, RollbackPlan>;
}

async function latestBackup(
  db: UpdateDatabase,
): Promise<{ backupFile: string | null; backupAt: string | null }> {
  try {
    const state = await readUpdateHistory(db, currentVersion());
    for (const entry of state.items) {
      if (entry.backupFile) {
        return { backupFile: entry.backupFile, backupAt: entry.backupAt ?? entry.at };
      }
    }
  } catch {
    // 历史不可读不影响兼容回滚；恢复模式会因缺少备份被拒绝。
  }
  return { backupFile: null, backupAt: null };
}

/** 默认回滚目标：最近一次更新/回滚的来源版本。 */
export async function defaultRollbackTarget(
  db: UpdateDatabase,
): Promise<string | null> {
  try {
    const state = await readUpdateHistory(db, currentVersion());
    for (const entry of state.items) {
      if (typeof entry.from === "string" && isValidUpdateTarget(entry.from)) return entry.from;
    }
  } catch {
    return null;
  }
  return null;
}

async function buildContext(
  db: UpdateDatabase,
  options: { target: string | null; backupFile?: string | null },
  deps: RollbackDependencies,
): Promise<RollbackContext> {
  const target = options.target ?? (await defaultRollbackTarget(db));
  const applied = await (deps.readAppliedMigrations ?? readAppliedMigrations)(db);
  const currentManifest = loadSchemaManifest();
  const targetManifest = target
    ? await (deps.readImageManifest ?? readImageManifest)(`${API_IMAGE_REPOSITORY}:${target}`)
    : null;
  const backup = await latestBackup(db);
  const backupFile =
    options.backupFile !== undefined ? options.backupFile : backup.backupFile;
  const plans = {
    compatible: buildRollbackPlan({
      mode: COMPATIBLE_MODE,
      targetTag: target,
      currentMigrations: applied,
      targetMigrations: targetManifest === null ? null : targetManifest.migrations,
    }),
    restore: buildRollbackPlan({
      mode: RESTORE_MODE,
      targetTag: target,
      currentMigrations: applied,
      targetMigrations: targetManifest === null ? null : targetManifest.migrations,
      backupFile,
    }),
  };
  return {
    target: target ?? "",
    backupFile: backupFile ?? null,
    backupAt: options.backupFile === undefined ? backup.backupAt : null,
    applied,
    schemaBefore: currentManifest?.schemaVersion ?? null,
    plans,
  };
}

function json(response: ServerResponse, status: number, body: unknown, requestId: string): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-request-id": requestId,
  });
  response.end(JSON.stringify(body));
}

/** Handles GET /update/rollback/plan — 两个模式的检查结果与禁用原因。 */
export async function handleRollbackPlan(
  request: IncomingMessage,
  response: ServerResponse,
  requestId: string,
  isAdmin: boolean,
  db: UpdateDatabase,
  deps: RollbackDependencies = {},
): Promise<void> {
  if (!isAdmin) {
    json(response, 403, { status: "error", reason: "admin required" }, requestId);
    return;
  }
  const params = new URL(request.url ?? "/", "http://localhost").searchParams;
  const requested = params.get("target");
  if (requested !== null && !isValidUpdateTarget(requested)) {
    json(response, 400, { status: "error", reason: "invalid target" }, requestId);
    return;
  }
  const backupParam = params.get("backupFile");
  if (backupParam !== null && !isBackupPath(backupParam)) {
    json(response, 400, { status: "error", reason: "invalid backup file" }, requestId);
    return;
  }
  let context: RollbackContext;
  try {
    context = await buildContext(
      db,
      { target: requested, ...(backupParam === null ? {} : { backupFile: backupParam }) },
      deps,
    );
  } catch {
    json(response, 503, { status: "error", reason: "schema_read_failed" }, requestId);
    return;
  }
  json(
    response,
    200,
    {
      currentVersion: currentVersion(),
      schemaVersion: context.schemaBefore,
      appliedMigrations: context.applied.map((item) => item.tag),
      target: context.target || null,
      backupFile: context.backupFile,
      backupAt: context.backupAt,
      plans: context.plans,
      inProgress: isUpdateRunning(),
    },
    requestId,
  );
}

/** Handles POST /update/rollback — admin only, SSE log stream. */
export async function handleUpdateRollback(
  request: IncomingMessage,
  response: ServerResponse,
  requestId: string,
  isAdmin: boolean,
  db: UpdateDatabase,
  onAudit?: (detail: Record<string, unknown>) => void,
  deps: RollbackDependencies = {},
): Promise<void> {
  if (!isAdmin) {
    json(response, 403, { status: "error", reason: "admin required" }, requestId);
    return;
  }
  let parsed: {
    mode?: unknown;
    confirm?: unknown;
    target?: unknown;
    backupFile?: unknown;
  };
  try {
    const body: unknown = JSON.parse((await readBody(request)).toString("utf8") || "{}");
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid body");
    parsed = body;
  } catch {
    json(response, 400, { status: "error", reason: "invalid JSON" }, requestId);
    return;
  }
  if (!isRollbackMode(parsed.mode)) {
    json(response, 400, { status: "error", reason: "invalid mode" }, requestId);
    return;
  }
  const mode = parsed.mode;
  // 破坏性与非破坏性回滚都要求显式二次确认，避免误点把服务切走。
  if (parsed.confirm !== CONFIRM_PHRASE) {
    json(response, 400, { status: "error", reason: "confirmation_required" }, requestId);
    return;
  }
  const requested = parsed.target === undefined ? null : parsed.target;
  if (requested !== null && (typeof requested !== "string" || !isValidUpdateTarget(requested))) {
    json(response, 400, { status: "error", reason: "invalid target" }, requestId);
    return;
  }
  const backupParam = parsed.backupFile === undefined ? undefined : parsed.backupFile;
  if (
    backupParam !== undefined &&
    (typeof backupParam !== "string" || !isBackupPath(backupParam))
  ) {
    json(response, 400, { status: "error", reason: "invalid backup file" }, requestId);
    return;
  }
  if (isUpdateRunning()) {
    json(response, 409, { status: "error", reason: "update_in_progress" }, requestId);
    return;
  }
  try {
    if ((await readUpdateHistory(db, currentVersion())).inProgress) {
      json(response, 409, { status: "error", reason: "update_in_progress" }, requestId);
      return;
    }
  } catch {
    json(response, 503, { status: "error", reason: "history_read_failed" }, requestId);
    return;
  }
  let context: RollbackContext;
  try {
    context = await buildContext(
      db,
      { target: requested, ...(backupParam === undefined ? {} : { backupFile: backupParam }) },
      deps,
    );
  } catch {
    json(response, 503, { status: "error", reason: "schema_read_failed" }, requestId);
    return;
  }
  const plan = context.plans[mode];
  if (!plan.allowed) {
    // 拒绝时不动服务、不动数据库：把计划与原因返回给 WebUI/运维。
    json(
      response,
      409,
      { status: "error", reason: plan.reason, plan, plans: context.plans },
      requestId,
    );
    return;
  }
  if (!claimUpdateRunning()) {
    json(response, 409, { status: "error", reason: "update_in_progress" }, requestId);
    return;
  }
  try {
    let entry: (UpdateHistoryEntry & { id: string }) | null;
    try {
      entry = await reserveRollback(db, {
        previous: currentVersion(),
        target: context.target,
        mode,
        bakedVersion: currentVersion(),
        backupFile: mode === RESTORE_MODE ? context.backupFile ?? undefined : undefined,
        backupAt: mode === RESTORE_MODE ? context.backupAt ?? undefined : undefined,
        schemaBefore: context.schemaBefore ?? undefined,
        planReason: plan.reason,
      });
    } catch {
      json(response, 503, { status: "error", reason: "history_write_failed" }, requestId);
      return;
    }
    if (!entry) {
      json(response, 409, { status: "error", reason: "update_in_progress" }, requestId);
      return;
    }
    try {
      onAudit?.({
        id: entry.id,
        mode,
        target: context.target,
        reason: plan.reason,
        dataLoss: plan.dataLoss,
        backupFile: context.backupFile,
        appliedMigrations: context.applied.map((item) => item.tag),
      });
    } catch {
      console.error("Failed to set up rollback audit");
      try {
        await finishUpdate(db, entry.id, false, "rollback_setup_failed");
      } catch {
        console.error("Failed to persist rollback setup failure");
      }
      json(response, 503, { status: "error", reason: "rollback_setup_failed" }, requestId);
      return;
    }
    await runRollback(response, requestId, entry, context, mode, db);
  } finally {
    releaseUpdateRunning();
  }
}

/* ---------- 执行 ---------- */

const STAGE_LABELS: Record<string, string> = {
  stop: "停止写入（api 与 worker）",
  restore: "恢复数据库备份",
  pull: "拉取旧版本镜像",
  up: "重建容器",
  health: "健康检查",
};

async function runRollback(
  response: ServerResponse,
  requestId: string,
  entry: UpdateHistoryEntry & { id: string },
  context: RollbackContext,
  mode: RollbackMode,
  db: UpdateDatabase,
): Promise<void> {
  const plan = context.plans[mode];
  const { id, from: previous, to: target } = entry;
  let seq = 0;
  let streaming = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stopStreaming = (): void => {
    streaming = false;
    if (heartbeat) clearInterval(heartbeat);
  };
  const write = (chunk: string): void => {
    if (!streaming) return;
    try {
      response.write(chunk);
    } catch {
      stopStreaming();
    }
  };
  const send = (type: string, data: unknown): void => {
    write(serializeSseEvent({ seq: ++seq, type, data }));
  };
  const push = (level: string, message: string): void => send("log", { level, message });

  response.on("close", stopStreaming);
  response.on("error", stopStreaming);
  try {
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      "x-request-id": requestId,
    });
    response.write(": rollback stream\n\n");
  } catch {
    stopStreaming();
    try {
      await finishUpdate(db, id, false, "stream_setup_failed");
    } catch {
      console.error("Failed to persist rollback stream setup failure");
    }
    try {
      response.destroy();
    } catch {
      // 客户端可能已经断开。
    }
    return;
  }
  send("plan", { ...plan, mode });
  send("started", { id, previous, target, mode, dataLoss: plan.dataLoss });
  if (streaming) heartbeat = setInterval(() => write(": keepalive\n\n"), 30_000);

  const args = [
    "--rollback",
    "--mode", mode,
    "--target", target,
    "--project", process.env.COMPOSE_PROJECT_NAME ?? "apertureprism-ai-review",
    "--api", `http://127.0.0.1:${process.env.PORT ?? "30001"}`,
    "--token", process.env.WEBUI_API_TOKEN ?? "",
    ...(mode === RESTORE_MODE && context.backupFile ? ["--backup-file", context.backupFile] : []),
  ];

  await new Promise<void>((resolveDone) => {
    let finishing = false;
    const complete = async (scriptOk: boolean, reason?: string): Promise<void> => {
      if (finishing) return;
      finishing = true;
      if (heartbeat) clearInterval(heartbeat);
      let ok = false;
      try {
        const saved = await finishUpdate(db, id, scriptOk, reason);
        ok = scriptOk && saved.status === "pending";
        if (!ok) reason = saved.reason ?? reason ?? "rollback_no_longer_running";
      } catch {
        reason = "history_write_failed";
        console.error("Failed to persist rollback completion");
        try {
          await finishUpdate(db, id, false, reason);
        } catch {
          console.error("Failed to persist rollback failure");
        }
      }
      push(ok ? "info" : "error", ok ? `已切换镜像，等待运行版本确认（${target}）` : (reason ?? "rollback_failed"));
      send("done", {
        ok,
        previous,
        applied: target,
        mode,
        dataLoss: ok ? plan.dataLoss : false,
        restartPending: ok,
        ...(!ok && reason ? { reason } : {}),
      });
      if (streaming) {
        try {
          response.end();
        } catch {
          stopStreaming();
        }
      }
      stopStreaming();
      resolveDone();
    };

    try {
      const child = spawn("/bin/sh", [updateScriptPath(), ...args], {
        env: { ...process.env, FORCE_COLOR: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdout = createLineReader((line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const parsed = JSON.parse(trimmed) as {
            level?: string;
            stage?: string;
            message?: string;
            meta?: Record<string, unknown>;
          };
          if (parsed.level === "stage") {
            const stage = parsed.stage ?? "unknown";
            send("stage", {
              stage,
              message: parsed.message ?? STAGE_LABELS[stage] ?? "",
            });
          } else if (parsed.level === "meta" && parsed.meta) {
            void patchUpdateEntry(db, id, parsed.meta as never).catch(() =>
              console.error("Failed to persist rollback metadata"),
            );
          } else {
            push(parsed.level ?? "info", parsed.message ?? trimmed);
          }
        } catch {
          push("info", trimmed);
        }
      });
      const stderr = createLineReader((line) => {
        const trimmed = line.trim();
        if (trimmed) push("warn", trimmed);
      });
      child.stdout?.on("data", (chunk: Buffer) => stdout.write(chunk));
      child.stderr?.on("data", (chunk: Buffer) => stderr.write(chunk));
      child.on("error", () => void complete(false, "script_start_failed"));
      child.on("close", (code) => {
        stdout.end();
        stderr.end();
        void complete(code === 0, code === 0 ? undefined : `script_exit_${code}`);
      });
    } catch {
      void complete(false, "script_start_failed");
    }
  });
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export { CONFIRM_PHRASE };
