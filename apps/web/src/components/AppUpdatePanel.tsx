import { useEffect, useState } from "react";
import { fetchMe } from "../lib/api";
import { checkAppUpdate, downloadAndInstall, type AppUpdateCheck } from "../lib/api/app-update";
import { useToast } from "./Toast";
import { RefreshIcon } from "./icons";
import { Badge, MonoTag } from "../ui/badge";
import { Button } from "../ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { NoticeBanner } from "../ui/notice-banner";

declare const __APP_VERSION__: string;

/** Android APP 内更新：检查新版本，下载后由系统安装器覆盖安装，数据会保留。 */
export function AppUpdatePanel() {
  const toast = useToast();
  const [result, setResult] = useState<AppUpdateCheck | null>(null);
  // 目前发布的版本都带测试后缀；正在用测试版的用户默认也检查测试版。
  const [prerelease, setPrerelease] = useState(() => __APP_VERSION__.includes("-"));
  const [busy, setBusy] = useState<"check" | "install" | null>(null);
  const [error, setError] = useState("");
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
    try {
      await downloadAndInstall(latest.version, prerelease);
      toast.info("已打开系统安装界面，请确认安装");
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新失败");
    } finally {
      setBusy(null);
    }
  };

  const latest = result?.latest ?? null;
  const shownVersion = latest ? latest.version.replace(/^app-/, "").replace(/^v/, "") : "";
  const statusTone = result?.updateAvailable && latest ? "warn" : latest ? "ok" : "neutral";
  const statusText =
    result?.updateAvailable && latest
      ? `发现新版本 ${shownVersion}`
      : latest
        ? "已是最新版本"
        : "没有找到可用的安装包";

  return (
    <Card>
      <CardHeader>
        <CardTitle>应用更新</CardTitle>
        <MonoTag className="ml-auto">v{__APP_VERSION__}</MonoTag>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <p className="text-[13px] leading-relaxed text-muted">
          下载新版安装包后由系统完成安装，原有设置和数据都会保留。若系统提示与已安装的应用冲突，请先在本地备份中导出数据，卸载后再安装新版。
        </p>

        {result ? (
          <div>
            <Badge tone={statusTone} dot>
              {statusText}
            </Badge>
          </div>
        ) : null}

        {latest?.notes && result?.updateAvailable ? (
          <details className="rounded-lg border border-line bg-surface-2/60 px-3 py-2">
            <summary className="cursor-pointer text-xs font-medium select-none">
              查看更新内容
            </summary>
            <pre className="rd-scroll mt-2 max-h-[200px] overflow-auto rounded-md bg-surface p-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-muted">
              {latest.notes}
            </pre>
          </details>
        ) : null}

        {result?.updateAvailable && !isAdmin ? (
          <p className="text-xs text-warn">安装新版需要管理员权限。</p>
        ) : null}

        {error ? (
          <NoticeBanner tone="err" title="更新失败">
            {error}
          </NoticeBanner>
        ) : null}

        <label className="flex items-center gap-2 text-[13px] text-muted">
          <input
            type="checkbox"
            className="size-3.5 accent-accent"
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
            <RefreshIcon size={14} />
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
