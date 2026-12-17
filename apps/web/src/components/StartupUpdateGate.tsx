/**
 * Android 启动自更新闸门：在「服务器地址」页与登录页之前检查发布清单
 * （latest.json），发现新版本先让用户决定是否安装，再进入应用。
 *
 * 设计约束：
 * - 检查只在 APP 内、且内嵌本地服务已启动时进行（清单与下载都由本地服务代理，
 *   避免 WebView 的跨域限制；内嵌服务失败时本来也没有可用的更新通道）。
 * - 任何失败都不阻塞启动：超时、清单不可达、没有清单都按「没有更新」继续。
 * - 只认后端校验过的 stable 通道 + HTTPS + sha256 的安装包；「跳过此版本」
 *   只跳过当前这一个版本，后续发新版仍会提示。
 */
import { useEffect, useState, type ReactNode } from "react";
import { getLocalApiBase, isAndroidApp, isTauri } from "../lib/api-base";
import { checkManifestUpdate, installManifestUpdate, type AppManifest } from "../lib/api/app-update";

declare const __APP_VERSION__: string;

/** 「跳过此版本」记录的版本号；只跳过这一个版本，不关闭更新检查。 */
const SKIPPED_VERSION_KEY = "apertureprism.updateSkippedVersion";
/** 检查超时后直接进入应用：启动流程不能被网络卡住。 */
const CHECK_TIMEOUT_MS = 12_000;

type Phase = "checking" | "prompt" | "installing" | "opened" | "done";

function readSkippedVersion(): string {
  try {
    return localStorage.getItem(SKIPPED_VERSION_KEY) ?? "";
  } catch {
    return "";
  }
}

function rememberSkippedVersion(version: string): void {
  try {
    localStorage.setItem(SKIPPED_VERSION_KEY, version);
  } catch {
    // 存储不可用时下次启动仍会提示，不影响功能。
  }
}

/** CI 的 tag 形如 app-v1.3.0-beta.12；界面统一显示 1.3.0-beta.12。 */
function displayVersion(version: string): string {
  return version.replace(/^app-/, "").replace(/^v/, "");
}

/** 超时返回 null，让调用方按「没有更新」继续，而不是一直等网络。 */
async function withTimeout<T>(task: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function StartupUpdateGate(props: { children: ReactNode }) {
  const enabled = isTauri() && isAndroidApp();
  const [phase, setPhase] = useState<Phase>(enabled ? "checking" : "done");
  const [latest, setLatest] = useState<AppManifest | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!enabled) return;
    // 内嵌服务没起来时没有下载通道（也无法校验 sha256）：直接放行。
    if (!getLocalApiBase()) {
      setPhase("done");
      return;
    }
    let disposed = false;
    void (async () => {
      try {
        const result = await withTimeout(checkManifestUpdate(__APP_VERSION__), CHECK_TIMEOUT_MS);
        if (disposed) return;
        const next = result?.latest ?? null;
        if (!result?.updateAvailable || !next) {
          setPhase("done");
          return;
        }
        // 用户明确跳过的这个版本不再打扰；下一个版本仍然提示。
        if (displayVersion(next.version) === readSkippedVersion()) {
          setPhase("done");
          return;
        }
        setLatest(next);
        setPhase("prompt");
      } catch {
        if (!disposed) setPhase("done");
      }
    })();
    return () => {
      disposed = true;
    };
  }, [enabled]);

  const install = async (): Promise<void> => {
    if (!latest) return;
    setError("");
    setPhase("installing");
    try {
      await installManifestUpdate(latest.version);
      setPhase("opened");
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新失败");
      setPhase("prompt");
    }
  };

  const skipThisVersion = (): void => {
    if (latest) rememberSkippedVersion(displayVersion(latest.version));
    setPhase("done");
  };

  if (!enabled || phase === "done") return <>{props.children}</>;

  const shown = latest ? displayVersion(latest.version) : "";
  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-brand">
          <img src="/aprism-logo.png" alt="AperturePrism" className="logo-img" />
          <span>AperturePrism</span>
        </div>
        {phase === "checking" ? (
          <>
            <p className="login-desc">正在检查新版本…</p>
            <button
              type="button"
              className="btn btn-ghost btn-block"
              onClick={() => setPhase("done")}
            >
              跳过检查
            </button>
          </>
        ) : null}
        {phase === "prompt" && latest ? (
          <>
            <p className="login-desc">
              发现新版本 <strong>v{shown}</strong>（当前 v{displayVersion(__APP_VERSION__)}）。
              覆盖安装后原有设置与数据都会保留。
            </p>
            {latest.notes ? (
              <details>
                <summary style={{ cursor: "pointer", fontSize: 12 }}>查看更新内容</summary>
                <pre
                  className="jsonbox"
                  style={{ maxHeight: 180, marginTop: 8, whiteSpace: "pre-wrap" }}
                >
                  {latest.notes}
                </pre>
              </details>
            ) : null}
            {error ? (
              <p className="state state-error" role="alert">{error}</p>
            ) : null}
            <button
              type="button"
              className="btn btn-primary btn-block"
              onClick={() => void install()}
            >
              立即更新
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-block"
              onClick={skipThisVersion}
            >
              跳过此版本
            </button>
          </>
        ) : null}
        {phase === "installing" ? (
          <p className="login-desc">正在下载安装包并校验 SHA-256，请保持网络畅通…</p>
        ) : null}
        {phase === "opened" ? (
          <>
            <p className="login-desc">
              已打开系统安装界面，请按提示完成安装，安装完成后重新打开 APP 即可。
              若取消了安装，请彻底退出并重新打开 APP 以恢复本机服务。
            </p>
            <button
              type="button"
              className="btn btn-ghost btn-block"
              onClick={() => setPhase("done")}
            >
              稍后再说
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}
