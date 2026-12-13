import { useEffect, useState } from "react";
import { fetchMe } from "../lib/api";
import { checkAppUpdate, downloadAndInstall, type AppUpdateCheck } from "../lib/api/app-update";
import { useToast } from "./Toast";
import { RefreshIcon } from "./icons";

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
  return (
    <section className="panel">
      <div className="panel-title">
        <h2>应用更新</h2>
        <span className="count mono">v{__APP_VERSION__}</span>
      </div>
      <p className="page-desc">
        下载新版安装包后由系统完成安装，原有设置和数据都会保留。若系统提示与已安装的应用冲突，请先在本地备份中导出数据，卸载后再安装新版。
      </p>
      {result ? (
        <p className="state" style={{ margin: "0 0 8px" }}>
          {result.updateAvailable && latest
            ? `发现新版本 ${shownVersion}`
            : latest
              ? "已是最新版本"
              : "没有找到可用的安装包"}
        </p>
      ) : null}
      {latest?.notes && result?.updateAvailable ? (
        <details style={{ marginBottom: 8 }}>
          <summary className="faint" style={{ fontSize: 12, cursor: "pointer" }}>查看更新内容</summary>
          <pre className="jsonbox" style={{ maxHeight: 200, marginTop: 8, whiteSpace: "pre-wrap" }}>{latest.notes}</pre>
        </details>
      ) : null}
      {result?.updateAvailable && !isAdmin ? <p className="state">安装新版需要管理员权限。</p> : null}
      {error ? <p className="state state-error" role="alert">{error}</p> : null}
      <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 13, margin: "0 0 10px" }}>
        <input
          type="checkbox"
          checked={prerelease}
          onChange={(event) => { setPrerelease(event.target.checked); setResult(null); }}
          disabled={busy !== null}
        />
        同时检查测试版
      </label>
      <div className="filters">
        <button className="btn" onClick={() => void check()} disabled={busy !== null}>
          <RefreshIcon size={14} />
          {busy === "check" ? "检查中…" : "检查更新"}
        </button>
        {result?.updateAvailable && latest && isAdmin ? (
          <button className="btn btn-primary" onClick={() => void install()} disabled={busy !== null}>
            {busy === "install" ? "下载中…" : "下载并安装"}
          </button>
        ) : null}
      </div>
    </section>
  );
}
