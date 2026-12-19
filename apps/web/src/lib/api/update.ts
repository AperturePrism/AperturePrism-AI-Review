/**
 * 在线更新：状态、进度与 SSE 应用入口。
 * 更新进度必须绕过短期 GET 缓存，避免把旧结论当成已确认。
 * @example const progress = await fetchUpdateProgress();
 */
import { authHeaders, notifyUnauthorized } from "../auth";

export type UpdateStatus = {
  current: { version: string; composeProject: string };
  latest: {
    tags: string[];
    version: string | null;
    digest: string | null;
    source?: string;
    stale?: boolean;
  };
  updateAvailable: boolean | null;
  updateChannel: string;
  inProgress?: boolean;
  degraded?: boolean;
};

export type ReleaseInfo = {
  version: string;
  prerelease: boolean;
  publishedAt: string | null;
  /** 更新日志正文；日志源不可达时为 null。 */
  notes: string | null;
  url: string | null;
};

export type ReleaseList = {
  current: string;
  notesAvailable: boolean;
  releases: ReleaseInfo[];
};

export type UpdateHistoryEntry = {
  at: string;
  from: string;
  to: string;
  ok: boolean;
  reason?: string;
  id?: string;
  status?: "running" | "pending" | "success" | "failed";
  updatedAt?: string;
  kind?: "update" | "rollback";
  mode?: RollbackMode;
  backupFile?: string;
  backupAt?: string;
  startedAt?: string;
  finishedAt?: string;
  schemaBefore?: string;
  schemaAfter?: string;
};

/** 回滚语义：兼容回滚只切镜像；恢复备份会丢备份后的新数据。 */
export type RollbackMode = "compatible" | "restore";

export type RollbackStep = {
  action: string;
  description: string;
  command?: string;
};

export type RollbackPlan = {
  mode: string;
  allowed: boolean;
  reason: string;
  steps: RollbackStep[];
  dataLoss: boolean;
  warnings: string[];
  targetTag: string | null;
  backupFile: string | null;
  blockingMigrations: string[];
  toleratedMigrations?: string[];
  currentMigrations: string[];
  targetMigrations: string[] | null;
};

export type RollbackPlanState = {
  currentVersion: string;
  schemaVersion: string | null;
  appliedMigrations: string[];
  target: string | null;
  backupFile: string | null;
  backupAt: string | null;
  plans: Record<RollbackMode, RollbackPlan>;
  inProgress?: boolean;
};

export type UpdateProgress = {
  items: UpdateHistoryEntry[];
  /** Older APIs omit these fields; missing metadata is not confirmation. */
  currentVersion?: string;
  inProgress?: boolean;
};

async function fetchJson(
  url: string,
  options: Pick<RequestInit, "cache" | "signal"> = {},
): Promise<unknown> {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { accept: "application/json", ...authHeaders() },
    ...options,
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  if (!response.ok) {
    const reason =
      response.status === 404
        ? "not found"
        : `request failed with ${response.status}`;
    throw new Error(reason);
  }
  return response.json();
}

/** Online update: current vs latest version comparison (registry check). */
export async function fetchUpdateStatus(
  signal?: AbortSignal,
  includePrerelease = false,
): Promise<UpdateStatus> {
  const response = await fetch(
    includePrerelease ? "/update/status?prerelease=true" : "/update/status",
    {
      credentials: "same-origin",
      cache: "no-store",
      signal,
      headers: { accept: "application/json", ...authHeaders() },
    },
  );
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  if (!response.ok) {
    if (response.status === 503)
      throw new Error("暂时无法连接镜像仓库（registry_unreachable）");
    if (response.status === 502 || response.status === 504)
      throw new Error("服务暂时不可达，可能正在重启，请稍后重试");
    throw new Error(`检查更新失败（HTTP ${response.status}）`);
  }
  return (await response.json()) as UpdateStatus;
}

/** 可切换的版本列表与各版本更新日志。 */
export async function fetchReleases(
  includePrerelease: boolean,
  signal?: AbortSignal,
): Promise<ReleaseList> {
  const response = await fetch(
    includePrerelease ? "/update/releases?prerelease=true" : "/update/releases",
    {
      credentials: "same-origin",
      cache: "no-store",
      signal,
      headers: { accept: "application/json", ...authHeaders() },
    },
  );
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  if (!response.ok) {
    throw new Error(
      response.status === 503
        ? "暂时无法连接镜像仓库，无法获取版本列表"
        : response.status === 502 || response.status === 504
          ? "服务暂时不可达，可能正在重启，请稍后重试"
          : `获取版本列表失败（HTTP ${response.status}）`,
    );
  }
  return (await response.json()) as ReleaseList;
}

/** Fresh runtime/attempt reconciliation; never use the short-lived GET cache. */
export async function fetchUpdateProgress(
  signal?: AbortSignal,
): Promise<UpdateProgress> {
  return (await fetchJson("/update/history", {
    cache: "no-store",
    signal,
  })) as UpdateProgress;
}

/** Online update: recent update history (admin), kept for existing callers. */
export async function fetchUpdateHistory(): Promise<UpdateHistoryEntry[]> {
  return (await fetchUpdateProgress()).items;
}

/**
 * Online update: triggers an update, returning the SSE body stream of log
 * lines (`started` / `log` / `stage` / `done` events). Admin only.
 */
export async function applyUpdate(
  target: string,
  backupBefore: boolean,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array> | null> {
  const response = await fetch("/update/apply", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", ...authHeaders() },
    body: JSON.stringify({ target, backupBefore }),
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  if (response.status === 403) throw new Error("需要管理员权限（403）");
  if (response.status === 409) throw new Error("已有更新任务在运行（409）");
  if (!response.ok) {
    if (response.status === 502 || response.status === 503 || response.status === 504)
      throw new Error("服务暂时不可达，可能正在重启，请稍后重试");
    throw new Error(`更新请求失败（HTTP ${response.status}）`);
  }
  return response.body;
}

/**
 * 回滚前的检查结果：兼容回滚是否被允许（数据库能否保留）、是否有可用备份。
 * 未通过检查时按钮必须禁用并展示原因，而不是让用户点了才失败。
 */
export async function fetchRollbackPlan(
  target?: string | null,
  signal?: AbortSignal,
): Promise<RollbackPlanState> {
  const query = target ? `?target=${encodeURIComponent(target)}` : "";
  const response = await fetch(`/update/rollback/plan${query}`, {
    credentials: "same-origin",
    cache: "no-store",
    signal,
    headers: { accept: "application/json", ...authHeaders() },
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  if (response.status === 403) throw new Error("需要管理员权限（403）");
  if (!response.ok) {
    if (response.status === 502 || response.status === 503 || response.status === 504)
      throw new Error("服务暂时不可达，可能正在重启，请稍后重试");
    throw new Error(`回滚检查失败（HTTP ${response.status}）`);
  }
  return (await response.json()) as RollbackPlanState;
}

/**
 * 回滚（admin）。compatible 只切旧镜像并保留数据库；restore 会用备份覆盖数据库。
 * 服务端要求 confirm=ROLLBACK，并以 409 + reason 拒绝不安全的请求。
 */
export async function rollbackUpdate(
  mode: RollbackMode,
  target?: string | null,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array> | null> {
  const response = await fetch("/update/rollback", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", ...authHeaders() },
    body: JSON.stringify({
      mode,
      confirm: "ROLLBACK",
      ...(target ? { target } : {}),
    }),
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  if (response.status === 403) throw new Error("需要管理员权限（403）");
  if (response.status === 409) {
    let reason = "rollback_refused";
    try {
      const body = (await response.json()) as { reason?: string };
      if (typeof body.reason === "string" && body.reason) reason = body.reason;
    } catch {
      // 保留默认原因。
    }
    throw new Error(`回滚被拒绝：${reason}`);
  }
  if (!response.ok) {
    if (response.status === 502 || response.status === 503 || response.status === 504)
      throw new Error("服务暂时不可达，可能正在重启，请稍后重试");
    throw new Error(`回滚请求失败（HTTP ${response.status}）`);
  }
  return response.body;
}
