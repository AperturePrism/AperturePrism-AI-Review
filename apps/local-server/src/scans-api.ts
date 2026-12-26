/**
 * 扫描配置与运行历史：镜像 `apps/api/src/commands/scans.ts`。
 *
 * - GET /scans/config → { enabled, items }（显式 scan_configs 行合并默认值）
 * - PUT /scans/config → 全局开关 {enabled} 或单个仓库配置 {repositoryId, ...}
 * - GET /scans/runs → 最近扫描记录（含 repositoryFullName）
 *
 * server 端的 POST /scans/run 依赖常驻 scan-worker 消费 scan_trigger；本地
 * worker 每轮直接扫描启用的仓库，没有等价的触发队列，因此本轮不实现该端点。
 */
import { desc, eq, inArray } from "drizzle-orm";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import {
  repositories,
  scanConfigs,
  scanRuns,
  systemSettings,
} from "@apertureprism/database/sqlite/schema";
import { parseScanDailyTime } from "../../../packages/config/src/scan-schedule.js";
import { LocalApiError } from "./api-error.js";
import { recordAudit } from "./audit-api.js";
import { getSetting } from "./local-store.js";

const SCAN_ENABLED_KEY = "scan_enabled";
const SCAN_DAILY_TIME_KEY = "scan_daily_time";

function parseBooleanSetting(raw: string | null, fallback: boolean): boolean {
  if (raw === null) return fallback;
  const value = raw.trim().toLowerCase();
  if (value === "true" || value === "1") return true;
  if (value === "false" || value === "0") return false;
  return fallback;
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw.trim() === "") return 50;
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) {
    throw new LocalApiError(400, "invalid_limit");
  }
  return Math.min(Math.max(Math.trunc(value), 1), 200);
}

function parseOffset(raw: string | null): number {
  if (raw === null || raw.trim() === "") return 0;
  const value = Number(raw.trim());
  if (!Number.isFinite(value)) {
    throw new LocalApiError(400, "invalid_offset");
  }
  return Math.max(Math.trunc(value), 0);
}

const SCAN_DEFAULTS = {
  enabled: true,
  intervalMinutes: 1440,
  maxIssues: 50,
  maxPrs: 20,
  autoAnalyzeIssues: true,
  autoAnalyzePrs: true,
  createTrackingIssues: false,
} as const;

/** GET /scans/config —— 全局开关 + 每个仓库的有效扫描配置。 */
export async function getScansConfig(db: SqliteDatabase): Promise<{
  enabled: boolean;
  dailyTime: string | null;
  items: {
    repositoryId: string;
    owner: string;
    name: string;
    fullName: string;
    installed: boolean;
    enabled: boolean;
    intervalMinutes: number;
    maxIssues: number;
    maxPrs: number;
    autoAnalyzeIssues: boolean;
    autoAnalyzePrs: boolean;
    createTrackingIssues: boolean;
    updatedAt: Date | null;
  }[];
}> {
  const [rawGlobal, rawDailyTime, repoRows, configRows] = await Promise.all([
    getSetting(db, SCAN_ENABLED_KEY),
    getSetting(db, SCAN_DAILY_TIME_KEY),
    db
      .select({
        id: repositories.id,
        owner: repositories.owner,
        name: repositories.name,
        installationId: repositories.installationId,
      })
      .from(repositories)
      .orderBy(repositories.name),
    db.select().from(scanConfigs),
  ]);
  const configById = new Map(configRows.map((row) => [row.repositoryId, row]));

  return {
    enabled: parseBooleanSetting(rawGlobal, true),
    dailyTime: parseScanDailyTime(rawDailyTime),
    items: repoRows.map((repo) => {
      const config = configById.get(repo.id);
      return {
        repositoryId: repo.id,
        owner: repo.owner,
        name: repo.name,
        fullName: `${repo.owner}/${repo.name}`,
        installed: Boolean(repo.installationId),
        enabled: config?.enabled ?? SCAN_DEFAULTS.enabled,
        intervalMinutes:
          config?.intervalMinutes ?? SCAN_DEFAULTS.intervalMinutes,
        maxIssues: config?.maxIssues ?? SCAN_DEFAULTS.maxIssues,
        maxPrs: config?.maxPrs ?? SCAN_DEFAULTS.maxPrs,
        autoAnalyzeIssues:
          config?.autoAnalyzeIssues ?? SCAN_DEFAULTS.autoAnalyzeIssues,
        autoAnalyzePrs: config?.autoAnalyzePrs ?? SCAN_DEFAULTS.autoAnalyzePrs,
        createTrackingIssues:
          config?.createTrackingIssues ?? SCAN_DEFAULTS.createTrackingIssues,
        updatedAt: config?.updatedAt ?? null,
      };
    }),
  };
}

/** PUT /scans/config —— 全局开关或单个仓库的配置更新。 */
export async function updateScansConfig(
  db: SqliteDatabase,
  body: Record<string, unknown>,
  actor = "local",
): Promise<{ status: "ok"; enabled: boolean } | { status: "ok"; repositoryId: string }> {
  const repositoryId =
    typeof body.repositoryId === "string" ? body.repositoryId.trim() : "";

  if (repositoryId.length === 0) {
    const hasEnabled = typeof body.enabled === "boolean";
    const hasDailyTime = "dailyTime" in body;
    if (!hasEnabled && !hasDailyTime) {
      throw new LocalApiError(400, "global update requires enabled or dailyTime");
    }
    const upsert = async (key: string, value: string): Promise<void> => {
      await db
        .insert(systemSettings)
        .values({ key, value })
        .onConflictDoUpdate({
          target: systemSettings.key,
          set: { value, updatedAt: new Date() },
        });
    };
    let dailyTime: string | null | undefined;
    if (hasDailyTime) {
      const raw = body.dailyTime;
      dailyTime = raw === null || raw === "" ? null : parseScanDailyTime(raw);
      if (dailyTime === null && raw !== null && raw !== "") {
        throw new LocalApiError(400, "dailyTime must be HH:MM");
      }
      await upsert(SCAN_DAILY_TIME_KEY, dailyTime ?? "");
    }
    if (hasEnabled) await upsert(SCAN_ENABLED_KEY, String(body.enabled));
    await recordAudit(db, {
      actor,
      action: "scans.config",
      target: "global",
      detail: {
        ...(hasEnabled ? { enabled: body.enabled } : {}),
        ...(hasDailyTime ? { dailyTime: dailyTime ?? null } : {}),
      },
    });
    return { status: "ok", enabled: hasEnabled ? (body.enabled as boolean) : parseBooleanSetting(await getSetting(db, SCAN_ENABLED_KEY), true) };
  }

  const [repo] = await db
    .select({ id: repositories.id })
    .from(repositories)
    .where(eq(repositories.id, repositoryId))
    .limit(1);
  if (!repo) {
    throw new LocalApiError(404, "repository not found");
  }

  const bool = (value: unknown, fallback: boolean): boolean =>
    typeof value === "boolean" ? value : fallback;
  const int = (value: unknown, fallback: number, min: number, max: number): number =>
    typeof value === "number" && Number.isFinite(value)
      ? Math.min(Math.max(Math.trunc(value), min), max)
      : fallback;

  const now = new Date();
  const values = {
    repositoryId,
    enabled: bool(body.enabled, true),
    intervalMinutes: int(body.intervalMinutes, 1440, 1, 60 * 24 * 30),
    maxIssues: int(body.maxIssues, 50, 1, 1000),
    maxPrs: int(body.maxPrs, 20, 1, 1000),
    autoAnalyzeIssues: bool(body.autoAnalyzeIssues, true),
    autoAnalyzePrs: bool(body.autoAnalyzePrs, true),
    createTrackingIssues: bool(body.createTrackingIssues, false),
    updatedAt: now,
  };
  await db
    .insert(scanConfigs)
    .values(values)
    .onConflictDoUpdate({
      target: scanConfigs.repositoryId,
      set: {
        enabled: values.enabled,
        intervalMinutes: values.intervalMinutes,
        maxIssues: values.maxIssues,
        maxPrs: values.maxPrs,
        autoAnalyzeIssues: values.autoAnalyzeIssues,
        autoAnalyzePrs: values.autoAnalyzePrs,
        createTrackingIssues: values.createTrackingIssues,
        updatedAt: now,
      },
    });
  await recordAudit(db, {
    actor,
    action: "scans.config",
    target: repositoryId,
    detail: {
      enabled: values.enabled,
      intervalMinutes: values.intervalMinutes,
      maxIssues: values.maxIssues,
      maxPrs: values.maxPrs,
    },
  });
  return { status: "ok", repositoryId };
}

/** GET /scans/runs —— 最近扫描运行记录，最新在前。 */
export async function listScanRuns(
  db: SqliteDatabase,
  searchParams: URLSearchParams,
): Promise<{
  items: (typeof scanRuns.$inferSelect & { repositoryFullName: string | null })[];
  nextOffset?: number;
}> {
  const limit = parseLimit(searchParams.get("limit"));
  const offset = parseOffset(searchParams.get("offset"));
  const runs = await db
    .select()
    .from(scanRuns)
    .orderBy(desc(scanRuns.startedAt), desc(scanRuns.id))
    .limit(limit)
    .offset(offset);

  const repoIds = [
    ...new Set(
      runs
        .map((run) => run.repositoryId)
        .filter((value): value is string => Boolean(value)),
    ),
  ];
  const repos =
    repoIds.length > 0
      ? await db
          .select({
            id: repositories.id,
            owner: repositories.owner,
            name: repositories.name,
          })
          .from(repositories)
          .where(inArray(repositories.id, repoIds))
      : [];
  const byId = new Map(
    repos.map((repo) => [repo.id, `${repo.owner}/${repo.name}`]),
  );

  const items = runs.map((run) => ({
    ...run,
    repositoryFullName: run.repositoryId
      ? (byId.get(run.repositoryId) ?? null)
      : null,
  }));
  return items.length === limit
    ? { items, nextOffset: offset + limit }
    : { items };
}
