import { GearIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/config", label: "系统配置", group: "system", order: 50, icon: PageIcon, render: () => <ConfigPage /> }];

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, RefreshCw, Upload } from "lucide-react";
import {
  bumpCache,
  fetchBackup,
  fetchConfig,
  fetchSettingsBootstrap,
  importBackup,
  type BootstrapStatus,
  type RuntimeConfig,
} from "../lib/api";
import { ErrorPanel, LoadingRows } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { NoticeBanner } from "../ui/notice-banner";
import { explainUnknown } from "../lib/errors";
import { UpdatePanel } from "../components/UpdatePanel";
import { SettingsSection } from "../components/SettingsSection";
import { useToast } from "../components/Toast";

function BoolBadge({ ok, yes = "已启用", no = "未配置" }: { ok: boolean; yes?: string; no?: string }) {
  return <Badge tone={ok ? "ok" : "neutral"} dot>{ok ? yes : no}</Badge>;
}

/**
 * 引导层健康度：只能来自环境变量的那几项。主密钥缺失时 Provider 凭据与
 * GitHub App 私钥都保存不了，而这件事此前只在保存失败时才暴露出来。
 */
function BootstrapPanel({ status }: { status: BootstrapStatus | null }) {
  if (!status) return null;
  return (
    <Card>
      <CardHeader className="justify-between gap-3">
        <CardTitle>引导配置</CardTitle>
        <span className="text-xs text-faint">只能由环境变量提供，无法保存到数据库</span>
      </CardHeader>
      <CardBody className="flex flex-col">
        {status.items.map((item, index) => (
          <div key={item.key} className={index > 0 ? "border-t border-line py-2.5" : "pb-2.5"}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-xs text-text">{item.key}</span>
              <BoolBadge ok={item.configured} yes="已配置" no="未配置" />
              <span className="text-xs font-semibold text-text">{item.label}</span>
            </div>
            <p className="mt-1 text-[11px] text-faint">{item.hint}</p>
          </div>
        ))}
      </CardBody>
    </Card>
  );
}

/**
 * 系统配置（瘦身后）：只保留没有专属功能页的全局运维项。
 * GitHub 接入 / 机器人 / 模型路由（含 Embedding）/ 分析设置 已各自拥有页面。
 */
export function ConfigPage() {
  const toast = useToast();
  const [cfg, setCfg] = useState<RuntimeConfig | null>(null);
  const [bootstrap, setBootstrap] = useState<BootstrapStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([fetchConfig(), fetchSettingsBootstrap()])
      .then(([c, b]) => {
        setCfg(c);
        setBootstrap(b);
      })
      .catch((err: unknown) => {
        setError(explainUnknown(err));
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  const [backupBusy, setBackupBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const doExport = async () => {
    setBackupBusy(true);
    try {
      const snapshot = await fetchBackup();
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `apertureprism-backup-${snapshot.exportedAt.slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      toast.success(
        `已导出：设置 ${snapshot.settings.length} 项（密钥值已脱敏）、策略 ${snapshot.policies.length} 条、Provider ${snapshot.providers.length} 个。`,
      );
    } catch (err) {
      toast.error(`导出失败：${explainUnknown(err)}`);
    } finally {
      setBackupBusy(false);
    }
  };

  const onFilePicked = async (file: File | undefined) => {
    if (!file) return;
    setBackupBusy(true);
    try {
      const text = await file.text();
      const snapshot = JSON.parse(text);
      const result = await importBackup(snapshot);
      toast.success(
        `导入完成：设置 ${result.settings} 项、策略 ${result.policies} 条；跳过密钥 ${result.skippedSecrets.join("/") || "无"}，Provider 账户需手工确认 ${result.skippedProviders.join("/") || "无"}。`,
      );
      bumpCache();
      load();
    } catch (err) {
      toast.error(`导入失败：${explainUnknown(err)}`);
    } finally {
      setBackupBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="系统配置"
        description="全局运维项；GitHub 接入 / 机器人 / 模型路由 / 分析设置在各自页面维护"
        actions={
          <Button onClick={() => { bumpCache(); load(); }} disabled={loading}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        }
      />

      {error ? (
        <ErrorPanel error={error} onRetry={load} />
      ) : loading ? (
        <Card><CardBody><LoadingRows /></CardBody></Card>
      ) : (
        <div className="flex flex-col gap-4">
          <UpdatePanel />

          {bootstrap && !bootstrap.healthy ? (
            <NoticeBanner tone="err" title="引导配置不完整">
              <p className="text-[13px] leading-relaxed text-muted">
                凭据主密钥（<span className="font-mono text-text">CREDENTIAL_MASTER_KEY</span>）未配置：
                模型 Provider 凭据与 GitHub App 私钥都无法保存。请在部署的环境变量里提供一个 32 字节的 base64 密钥并重启。
              </p>
            </NoticeBanner>
          ) : null}

          <SettingsSection
            keys={[
              "webui_api_token",
              "log_level",
              "scan_enabled",
              "agent_team_enabled",
              "alert_webhook_url",
              "alert_queue_backlog_threshold",
              "alert_failed_tasks_threshold",
              "alert_stale_tasks_threshold",
            ]}
            title="全局运维"
            desc="访问令牌、日志级别、总开关与告警通知；其余配置请在各自功能页维护"
          />

          <BootstrapPanel status={bootstrap} />

          <Card>
            <CardHeader><CardTitle>服务</CardTitle></CardHeader>
            <CardBody>
              {cfg && (
                <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-[150px_minmax(0,1fr)] sm:items-baseline">
                  <dt className="text-xs text-faint">监听地址</dt>
                  <dd className="font-mono text-[13px] text-text">{cfg.host}:{cfg.port}</dd>
                  <dt className="text-xs text-faint">日志级别</dt>
                  <dd><Badge tone="neutral" className="rounded-md font-mono">{cfg.logLevel}</Badge></dd>
                  <dt className="text-xs text-faint">WebUI 认证</dt>
                  <dd><BoolBadge ok={cfg.webuiAuthEnabled} /></dd>
                  <dt className="text-xs text-faint">模型 Provider</dt>
                  <dd>
                    {cfg.modelProviders.length > 0 ? (
                      <span className="flex flex-wrap gap-1.5">
                        {cfg.modelProviders.map((p) => (
                          <Badge key={p} tone="info">{p}</Badge>
                        ))}
                      </span>
                    ) : (
                      <span className="text-xs text-faint">未配置（前往「模型路由」）</span>
                    )}
                  </dd>
                  <dt className="text-xs text-faint">GitHub App</dt>
                  <dd className="flex flex-wrap items-center gap-2">
                    <BoolBadge ok={Boolean(cfg.githubAppConfigured)} yes="已配置" no="未配置" />
                    <span className="text-[11px] text-faint">前往「GitHub 接入」</span>
                  </dd>
                  <dt className="text-xs text-faint">Embedding</dt>
                  <dd className="flex flex-wrap items-center gap-2">
                    <BoolBadge ok={cfg.embeddingConfigured} yes="已配置" no="未配置" />
                    <span className="text-[11px] text-faint">前往「模型路由」</span>
                  </dd>
                </dl>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader className="justify-between gap-3">
              <CardTitle className="flex items-center gap-2">
                <Download className="size-3.5 text-faint" aria-hidden="true" />
                配置备份
              </CardTitle>
              <span className="text-xs text-faint">导出 / 导入设置与策略</span>
            </CardHeader>
            <CardBody className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" onClick={doExport} disabled={backupBusy}>
                  <Download className="size-3.5" aria-hidden="true" />
                  {backupBusy ? "处理中…" : "导出配置"}
                </Button>
                <Button onClick={() => fileRef.current?.click()} disabled={backupBusy}>
                  <Upload className="size-3.5" aria-hidden="true" />
                  导入配置
                </Button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(event) => onFilePicked(event.target.files?.[0])}
                />
              </div>
              <p className="text-xs leading-relaxed text-faint">
                导出包含热更新设置、模型角色策略与 Provider 名称；密钥与未登记的键只导出「是否已配置」，不含值。导入仅恢复非密钥设置与策略。
              </p>
            </CardBody>
          </Card>
        </div>
      )}
    </div>
  );
}
