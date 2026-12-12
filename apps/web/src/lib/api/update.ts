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
    throw new Error(`update status ${response.status}`);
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
      response.status === 503 ? "暂时无法连接镜像仓库，无法获取版本列表" : `releases ${response.status}`,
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
  if (!response.ok) throw new Error(`update apply ${response.status}`);
  return response.body;
}
