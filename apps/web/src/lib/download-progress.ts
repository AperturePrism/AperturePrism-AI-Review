import type { DownloadProgress } from "./api/app-update";

const mb = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1);

/** 进度文案：知道总大小时显示「已下载 / 总大小」，否则只提示在准备或下载。 */
export function formatProgress(progress: DownloadProgress | null): string {
  if (!progress || !progress.active) return "正在准备下载…";
  if (!progress.total) return `已下载 ${mb(progress.received)} MB`;
  const pct = Math.min(100, Math.round((progress.received / progress.total) * 100));
  return `已下载 ${mb(progress.received)} / ${mb(progress.total)} MB（${pct}%）`;
}
