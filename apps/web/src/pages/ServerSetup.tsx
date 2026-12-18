import { useState, type FormEvent } from "react";
import { Loader2, Server, SkipForward } from "lucide-react";
import {
  getLastLocalRuntimeError,
  hasApiBase,
  isAndroidApp,
  normalizeServerBase,
  setServerBase,
  startLocalRuntime,
} from "../lib/api-base";
import { Button } from "../ui/button";
import { Field, Input } from "../ui/input";

/**
 * APP 版首次启动/未配置后端时的「服务器地址」设置页。
 * 自托管形态下每个用户连接自己的部署，所以后端地址在运行时填写而非构建期写死。
 * 保存后会写入 localStorage，并 reload 让所有请求按新地址生效。
 *
 * Android 端打包了内嵌 Node：没有服务器时点「跳过」直接用本机内嵌服务，
 * 不需要填写任何地址（内嵌服务启动失败时会再让原生壳重启一次）。
 */
export function ServerSetup(props: { onSaved?: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState("");
  const [localizing, setLocalizing] = useState(false);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const normalized = normalizeServerBase(value);
    if (!normalized) {
      setError("请输入有效的服务器地址，例如 https://review.example.com");
      return;
    }
    if (!setServerBase(normalized)) {
      setError("保存失败（浏览器存储不可用），请检查后重试");
      return;
    }
    setError(null);
    if (props.onSaved) props.onSaved();
    else window.location.reload();
  };

  // 不连服务器：启用 APP 内置的本地服务（Android）。内嵌 Node 首次启动
  // 失败时由原生壳重启后再取一次地址；桌面端没有内嵌服务，会提示填写地址。
  const skip = async () => {
    if (localizing) return;
    setLocalizing(true);
    setError(null);
    setDiagnostics("");
    try {
      if (!(await startLocalRuntime())) {
        setError(
          isAndroidApp()
            ? "本机内置服务未启动，暂时无法跳过。请填写服务器地址，或彻底退出 APP 后重试。"
            : "当前平台没有内置本地服务，无法跳过；请填写服务器地址。",
        );
        // 原生壳会带回 backend.log 尾部与启动阶段信息，展开即可复制排查。
        setDiagnostics(getLastLocalRuntimeError());
        return;
      }
      if (props.onSaved) props.onSaved();
      else window.location.reload();
    } finally {
      setLocalizing(false);
    }
  };

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-hidden bg-bg px-4 pt-[calc(2.5rem+env(safe-area-inset-top,0px))] pb-[calc(2.5rem+env(safe-area-inset-bottom,0px))] pl-[calc(1rem+env(safe-area-inset-left,0px))] pr-[calc(1rem+env(safe-area-inset-right,0px))] font-sans text-text antialiased">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          backgroundImage:
            "linear-gradient(to right, var(--rd-line) 1px, transparent 1px), linear-gradient(to bottom, var(--rd-line) 1px, transparent 1px)",
          backgroundSize: "44px 44px",
          maskImage:
            "radial-gradient(ellipse 70% 60% at 50% 38%, black, transparent)",
          WebkitMaskImage:
            "radial-gradient(ellipse 70% 60% at 50% 38%, black, transparent)",
          opacity: 0.45,
        }}
      />

      <div className="relative w-full max-w-[420px]">
        <div className="mb-6 flex items-center justify-center gap-3">
          <img
            src="/aprism-logo.png"
            alt="AperturePrism"
            className="size-11 rounded-xl ring-1 ring-line"
          />
          <div>
            <div className="text-[17px] font-semibold tracking-tight text-text">
              AperturePrism
            </div>
            <div className="text-[10px] font-medium tracking-[0.18em] text-faint uppercase">
              AI Code Review
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-line bg-surface/95 p-6 shadow-[var(--rd-elev)] backdrop-blur">
          <div className="mb-4 flex items-start gap-3">
            <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent/10 text-accent">
              <Server className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h1 className="text-[15px] font-semibold tracking-tight text-text">
                连接服务器
              </h1>
              <p className="mt-0.5 text-xs leading-relaxed text-muted">
                请输入你的 AperturePrism 服务器地址。APP 需要连接到后端才能登录与工作；
                若使用官方托管实例，请填写对应域名。
              </p>
            </div>
          </div>

          <form className="flex flex-col gap-3" onSubmit={submit}>
            <Field label="服务器地址" htmlFor="server-base">
              <Input
                id="server-base"
                type="url"
                inputMode="url"
                autoComplete="url"
                placeholder="https://review.example.com"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                required
                className="h-9"
              />
            </Field>
            {error ? (
              <p
                role="alert"
                className="rounded-lg border border-err/25 bg-err/8 px-3 py-2 text-xs text-err"
              >
                {error}
              </p>
            ) : null}
            {diagnostics ? (
              <details className="rounded-lg border border-line bg-surface-2/60 px-3 py-2 text-xs text-muted">
                <summary className="cursor-pointer select-none font-medium text-text">
                  查看诊断信息
                </summary>
                <pre className="rd-scroll mt-2 max-h-[180px] overflow-auto rounded-md bg-surface p-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-muted">
                  {diagnostics}
                </pre>
              </details>
            ) : null}
            <Button type="submit" variant="primary" size="lg" className="w-full">
              保存并继续
            </Button>
            {/* 「跳过」始终显示：Android 版直接启用内置本地服务；其它平台点击后会提示填写地址。 */}
            <Button
              type="button"
              variant="ghost"
              className="w-full"
              onClick={() => void skip()}
              disabled={localizing}
            >
              {localizing ? (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <SkipForward className="size-3.5" aria-hidden="true" />
              )}
              {localizing ? "正在启用本机服务…" : "跳过（无需服务器，使用本机服务）"}
            </Button>
          </form>

          <p className="mt-4 text-xs leading-relaxed text-faint">
            建议使用 HTTPS 地址；保存后可在登录页「服务器地址」处修改。
            没有服务器时可点「跳过」，Android 版会直接使用 APP 内置的本地服务。
            {hasApiBase() ? " 当前已配置。" : ""}
          </p>
        </div>
      </div>
    </div>
  );
}