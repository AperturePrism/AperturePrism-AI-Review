import { useEffect, useState } from "react";
import { fetchMe } from "../lib/api";
import {
  checkAppUpdate,
  downloadAndInstall,
  type AppUpdateCheck,
  type DownloadProgress,
} from "../lib/api/app-update";
import { Progress } from "../ui/progress";
import { formatProgress } from "../lib/download-progress";
import { useToast } from "./Toast";
import { RefreshCw } from "lucide-react";
import { Button } from "../ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { NoticeBanner } from "../ui/notice-banner";

declare const __APP_VERSION__: string;

/** 更新说明来自发布页的 Markdown，这里去掉标记符号，按普通文字显示。 */
export function plainNotes(raw: string): string {
  return raw
    .replace(/```[a-z]*\n?/g, "")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Android APP 内更新：检查新版本，下载后由系统安装器覆盖安装，数据会保留。 */
export function AppUpdatePanel() {
  const toast = useToast();
  const [result, setResult] = useState<AppUpdateCheck | null>(null);
  // 目前发布的版本都带测试后缀；正在用测试版的用户默认也检查测试版。
  const [prerelease, setPrerelease] = useState(() => __APP_VERSION__.includes("-"));
  const [busy, setBusy] = useState<"check" | "install" | null>(null);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);

  useEffect(() => {
    fetchMe()
      .then((me) => setIsAdmin(me ? me.isAdmin || me.authMethod === "bearer" : false))
      .catch(() => setIsAdmin(false));
  }, []);

  const check = async () => {
    setBusy("check");
    setError("");
    try {
      setResult(await checkAppUpdate(__APP_VERSION__, prerelease));
    } catch (err) {
      setError(err instanceof Error ? err.message : "检查失败");
    } finally {
      setBusy(null);
    }
  };

  const install = async () => {
    const latest = result?.latest;
    if (!latest) return;
    setBusy("install");
    setError("");
    setProgress(null);
    try {
      await downloadAndInstall(latest.version, prerelease, setProgress);
      toast.info("已打开系统安装界面，请确认安装");
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新失败");
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const latest = result?.latest ?? null;
  const shownVersion = latest ? latest.version.replace(/^app-/, "").replace(/^v/, "") : "";
  return (
    <Card>
      <CardHeader className="justify-between gap-3">
        <CardTitle>应用更新</CardTitle>
        <span className="font-mono text-xs tabular-nums text-faint">v{__APP_VERSION__}</span>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <p className="text-[13px] leading-relaxed text-muted">
          下载新版安装包后由系统完成安装，原有设置和数据都会保留。若系统提示与已安装的应用冲突，请先在本地备份中导出数据，卸载后再安装新版。
        </p>
        {result ? (
          <p className="text-[13px] text-text">
            {result.updateAvailable && latest
              ? `发现新版本 ${shownVersion}`
              : latest
                ? "已是最新版本"
                : prerelease
                  ? "没有找到可用的安装包"
                  : "正式版暂未提供安装包，可勾选「同时检查测试版」"}
          </p>
        ) : null}
        {latest?.notes && result?.updateAvailable ? (
          <details>
            <summary className="cursor-pointer text-xs text-faint">查看更新内容</summary>
            <p className="mt-2 max-h-[200px] overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-3 text-xs leading-relaxed text-muted">
              {plainNotes(latest.notes)}
            </p>
          </details>
        ) : null}
        {result?.updateAvailable && !isAdmin ? (
          <p className="text-[13px] text-muted">安装新版需要管理员权限。</p>
        ) : null}
        {busy === "install" ? (
          <div className="flex flex-col gap-1.5">
            <Progress
              label="安装包下载进度"
              value={progress?.active && progress.total ? progress.received / progress.total : null}
            />
            <p className="text-xs text-faint">{formatProgress(progress)}</p>
          </div>
        ) : null}
        {error ? <NoticeBanner tone="err">{error}</NoticeBanner> : null}
        <label className="flex items-center gap-2 text-[13px] text-text">
          <input
            type="checkbox"
            className="size-4 accent-[var(--rd-accent)]"
            checked={prerelease}
            onChange={(event) => {
              setPrerelease(event.target.checked);
              setResult(null);
            }}
            disabled={busy !== null}
          />
          同时检查测试版
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => void check()} disabled={busy !== null}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            {busy === "check" ? "检查中…" : "检查更新"}
          </Button>
          {result?.updateAvailable && latest && isAdmin ? (
            <Button variant="primary" onClick={() => void install()} disabled={busy !== null}>
              {busy === "install" ? "下载中…" : "下载并安装"}
            </Button>
          ) : null}
        </div>
      </CardBody>
    </Card>
  );
}
