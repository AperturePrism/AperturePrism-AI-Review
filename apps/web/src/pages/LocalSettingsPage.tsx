import { SlidersIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/local-settings", label: "本地设置", group: "system", order: 50, icon: PageIcon, render: () => <LocalSettingsPage /> }];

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
import { RefreshCw } from "lucide-react";
import { GitHubIcon } from "../components/icons";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";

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
      <div className="flex flex-col gap-5">
        <PageHeader
          title="本地设置"
          description="配置本地单机模式的 GitHub 访问令牌；全部数据保存在本机 SQLite。"
        />
        <Card>
          <CardBody>
            <p className="text-[13px] text-faint">本地设置仅在 APP 内嵌本地服务模式可用。</p>
          </CardBody>
        </Card>
      </div>
    );
  }

  const githubConfigured = status?.github.configured === true;
  const model = status?.model;

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="本地设置"
        description="配置本地单机模式的 GitHub 访问令牌；全部数据保存在本机 SQLite。"
        actions={
          <Button onClick={load}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新状态
          </Button>
        }
      />

      <Card>
        <CardHeader className="justify-between gap-3">
          <CardTitle className="flex items-center gap-2">
            <GitHubIcon size={15} />
            GitHub 访问令牌（PAT）
          </CardTitle>
          <Badge tone={githubConfigured ? "ok" : "neutral"} dot>
            {status === null ? "读取中…" : githubConfigured ? "已配置" : "未配置"}
          </Badge>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          <p className="text-xs leading-relaxed text-muted">
            令牌使用 AES-GCM 加密后写入本机数据库，接口不会回显明文或密文。
          </p>
          <form className="flex max-w-md flex-col gap-3" onSubmit={submit}>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="github-pat" className="text-xs font-medium text-muted">GitHub PAT</label>
              <Input
                id="github-pat"
                type="password"
                value={pat}
                onChange={(event) => setPat(event.target.value)}
                placeholder="ghp_... / github_pat_..."
                autoComplete="off"
                spellCheck={false}
                maxLength={PAT_MAX_LENGTH}
              />
            </div>
            {error ? (
              <p role="alert" className="rounded-lg border border-err/25 bg-err/8 px-3 py-2 text-xs text-err">
                {error}
              </p>
            ) : null}
            <div>
              <Button variant="primary" type="submit" disabled={saving}>
                {saving ? "保存中…" : "保存 PAT"}
              </Button>
            </div>
          </form>
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>运行状态</CardTitle></CardHeader>
        <CardBody>
          <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-4 gap-y-3">
            <dt className="text-xs text-faint">本地服务地址</dt>
            <dd className="font-mono text-[13px] text-text">{getApiBase()}</dd>
            <dt className="text-xs text-faint">模型</dt>
            <dd className="text-[13px] text-text">
              {model === undefined
                ? "读取中…"
                : model.configured
                  ? `${model.provider ?? "model"} / ${model.model ?? ""}`
                  : `未配置（${model.missing.join(", ") || "unknown"}）`}
            </dd>
            <dt className="text-xs text-faint">向量嵌入</dt>
            <dd className="text-[13px] text-text">
              {status?.embedding.configured ? status.embedding.model ?? "已配置" : "未配置（关键词回退）"}
            </dd>
          </dl>
        </CardBody>
      </Card>

      {isAndroidApp() ? <AppUpdatePanel /> : null}
      {isAndroidApp() ? <AppBundleRollback /> : null}
    </div>
  );
}
