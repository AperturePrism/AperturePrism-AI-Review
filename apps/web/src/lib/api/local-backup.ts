/**
 * 本地单机模式的数据库备份：列表、创建、下载、删除与恢复。
 * 与服务器端云备份不同，这里操作的是 <AP_DATA_DIR>/backups 下的 SQLite 快照。
 * @example import { fetchLocalBackups } from './api/local-backup';
 */
import { authHeaders, notifyUnauthorized } from "../auth";
import { attachmentFileName, saveBlob } from "./download";
import { getJson } from "./http";

export type LocalBackupMeta = {
  name: string;
  size: number;
  createdAt: string;
};

export type LocalBackupImportResult = {
  status: string;
  needRestart: boolean;
  size: number;
  previousBackup: LocalBackupMeta;
};

async function toError(response: Response, fallback: string): Promise<Error> {
  if (response.status === 401) {
    notifyUnauthorized();
    return new Error("unauthorized");
  }
  if (response.status === 403) return new Error("需要管理员权限（403）");
  if (response.status === 413) return new Error("备份文件超过 64MB 上限");
  const text = await response.text().catch(() => "");
  try {
    const parsed = JSON.parse(text) as { reason?: string };
    if (parsed.reason) return new Error(parsed.reason);
  } catch {
    // 非 JSON 错误体：沿用状态码提示。
  }
  return new Error(`${fallback} ${response.status}`);
}

/** 列出本机备份，最新在前。 */
export async function fetchLocalBackups(): Promise<LocalBackupMeta[]> {
  const data = (await getJson("/backup")) as { items?: LocalBackupMeta[] };
  return data.items ?? [];
}

/** 立即生成一份一致性快照。 */
export async function createLocalBackup(): Promise<LocalBackupMeta> {
  const response = await fetch("/backup", {
    method: "POST",
    headers: { accept: "application/json", ...authHeaders() },
  });
  if (!response.ok) throw await toError(response, "create backup");
  const data = (await response.json()) as { backup?: LocalBackupMeta };
  if (!data.backup) throw new Error("create backup: 响应缺少 backup");
  return data.backup;
}

/** 下载指定备份文件。 */
export async function downloadLocalBackup(name: string): Promise<void> {
  const response = await fetch(
    `/backup/${encodeURIComponent(name)}/download`,
    { headers: { ...authHeaders() } },
  );
  if (!response.ok) throw await toError(response, "download backup");
  saveBlob(
    await response.blob(),
    attachmentFileName(response.headers.get("content-disposition"), name),
  );
}

/** 用上传的备份替换本机数据库（需要重启后生效）。 */
export async function restoreLocalBackup(
  file: File,
): Promise<LocalBackupImportResult> {
  const response = await fetch("/backup/import", {
    method: "POST",
    headers: { "content-type": "application/octet-stream", ...authHeaders() },
    body: file,
  });
  if (!response.ok) throw await toError(response, "restore backup");
  return (await response.json()) as LocalBackupImportResult;
}

/** 删除一份本机备份（管理员）。 */
export async function deleteLocalBackup(name: string): Promise<void> {
  const response = await fetch(`/backup/${encodeURIComponent(name)}`, {
    method: "DELETE",
    headers: { accept: "application/json", ...authHeaders() },
  });
  if (!response.ok) throw await toError(response, "delete backup");
}
