import { GearIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/local-settings", label: "本地设置", group: "home", order: 1, icon: PageIcon, render: () => <LocalSettingsPage /> }];

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { getApiBase, isAndroidApp, isLocalRuntime } from "../lib/api-base";
import {
  fetchIntegrationStatus,
  saveGithubPat,
  type IntegrationStatus,
} from "../lib/api/integrations";
import { AppBundleRollback } from "../components/AppBundleRollback";
import { AppUpdatePanel } from "../components/AppUpdatePanel";
import { useToast } from "../components/Toast";
import { GitHubIcon, RefreshIcon } from "../components/icons";

/** PAT 与上面服务端校验保持一致。 */
const PAT_MAX_LENGTH = 512;

/**
 * 本地单机设置：配置 GitHub PAT（加密落库），并展示模型/嵌入是否已配置。
 * 服务器模式不提供该页面（导航不展示；直接访问时给出提示），避免误暴露入口。
 */
export function LocalSettingsPage() {
  const local = isLocalRuntime();
  const toast = useToast();
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pat, setPat] = useState("");
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    if (!local) return;
    setError(null);
    fetchIntegrationStatus()
      .then(setStatus)
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : "读取集成状态失败"),
      );
  }, [local]);

  useEffect(() => load(), [load]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = pat.trim();
    if (!value) {
      setError("请输入 GitHub PAT");
      return;
    }
    if (value.length > PAT_MAX_LENGTH) {
      setError(`PAT 长度不能超过 ${PAT_MAX_LENGTH}`);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await saveGithubPat(value);
      setPat("");
      toast.success("GitHub PAT 已保存");
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  if (!local) {
    return (
      <div className="stack">
        <section className="panel">
          <div className="panel-title">
            <h2>本地设置</h2>
          </div>
          <p className="state state-empty">本地设置仅在 APP 内嵌本地服务模式可用。</p>
        </section>
      </div>
    );
  }

  const githubConfigured = status?.github.configured === true;
  const model = status?.model;

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">本地设置</h1>
          <p className="page-desc">
            配置本地单机模式的 GitHub 访问令牌；全部数据保存在本机 SQLite。
          </p>
        </div>
        <div className="actions">
          <button className="btn" onClick={load}>
            <RefreshIcon size={16} />
            刷新状态
          </button>
        </div>
      </div>

      <section className="panel">
        <div className="panel-title">
          <h2>
            <GitHubIcon size={16} /> GitHub 访问令牌（PAT）
          </h2>
          <span className={`state ${githubConfigured ? "state-ok" : "state-empty"}`}>
            {status === null ? "读取中…" : githubConfigured ? "已配置" : "未配置"}
          </span>
        </div>
        <p className="page-desc">
          令牌使用 AES-GCM 加密后写入本机数据库，接口不会回显明文或密文。
        </p>
        <form className="login" onSubmit={submit}>
          <div className="field">
            <label htmlFor="github-pat">GitHub PAT</label>
            <input
              id="github-pat"
              className="input"
              type="password"
              value={pat}
              onChange={(event) => setPat(event.target.value)}
              placeholder="ghp_... / github_pat_..."
              autoComplete="off"
              spellCheck={false}
              maxLength={PAT_MAX_LENGTH}
            />
          </div>
          {error ? <p className="state state-error">{error}</p> : null}
          <button className="btn btn-primary" type="submit" disabled={saving}>
            {saving ? "保存中…" : "保存 PAT"}
          </button>
        </form>
      </section>

      <section className="panel">
        <div className="panel-title">
          <h2>运行状态</h2>
        </div>
        <div className="dist">
          <div className="dist-row">
            <span className="dist-label">本地服务地址</span>
            <span className="mono">{getApiBase()}</span>
          </div>
          <div className="dist-row">
            <span className="dist-label">模型</span>
            <span>
              {model === undefined
                ? "读取中…"
                : model.configured
                  ? `${model.provider ?? "model"} / ${model.model ?? ""}`
                  : `未配置（${model.missing.join(", ") || "unknown"}）`}
            </span>
          </div>
          <div className="dist-row">
            <span className="dist-label">向量嵌入</span>
            <span>{status?.embedding.configured ? status.embedding.model ?? "已配置" : "未配置（关键词回退）"}</span>
          </div>
        </div>
      </section>

      {isAndroidApp() ? <AppUpdatePanel /> : null}
      {isAndroidApp() ? <AppBundleRollback /> : null}
    </div>
  );
}
