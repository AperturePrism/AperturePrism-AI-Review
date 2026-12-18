import { GitHubIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/github-access", label: "GitHub 接入", group: "identity", order: 30, icon: PageIcon, render: () => <GitHubAccessPage /> }];

import { useCallback, useEffect, useState } from "react";
import {
  bumpCache,
  fetchConfig,
  runWebhookSelfTest,
  saveGithubApp,
  type RuntimeConfig,
  type WebhookSelfTestResult,
} from "../lib/api";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input, Textarea } from "../ui/input";
import { NoticeBanner } from "../ui/notice-banner";
import { ErrorPanel, LoadingRows } from "../ui/states";
import { ExternalLink, RefreshCw, Settings2 } from "lucide-react";
import { explainUnknown } from "../lib/errors";
import { SettingsSection } from "../components/SettingsSection";
import { useToast } from "../components/Toast";

function BoolBadge({ ok, yes = "已配置", no = "未配置" }: { ok: boolean; yes?: string; no?: string }) {
  return <Badge tone={ok ? "ok" : "neutral"} dot>{ok ? yes : no}</Badge>;
}

function StatusRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 border-t border-line py-3 first:border-t-0 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:gap-3">
      <span className="w-[132px] shrink-0 text-xs text-faint">{label}</span>
      <span className="flex flex-wrap items-center gap-2">{children}</span>
    </div>
  );
}

/**
 * GitHub App 配置表单（唯一入口）。保存前先用候选凭据实调 GitHub /app 验证，
 * 凭据不对当场报错；私钥 AES-GCM 加密入库、界面不回显；保存后热重载无需重启。
 */
function GithubAppForm({ configured, onSaved }: { configured: boolean; onSaved: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [appId, setAppId] = useState("");
  const [privateKeyPem, setPrivateKeyPem] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    if (!appId.trim() || !privateKeyPem.trim()) {
      toast.error("App ID 与私钥均为必填");
      return;
    }
    setSaving(true);
    try {
      const result = await saveGithubApp({
        appId: appId.trim(),
        privateKeyPem: privateKeyPem.trim(),
      });
      toast.success(`已保存并验证通过：${result.appSlug || result.appId}，无需重启即可生效`);
      setAppId("");
      setPrivateKeyPem("");
      setOpen(false);
      bumpCache();
      onSaved();
    } catch (err) {
      toast.error(explainUnknown(err));
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <Button onClick={() => setOpen(true)}>
        <Settings2 className="size-3.5" aria-hidden="true" />
        {configured ? "更换 GitHub App" : "配置 GitHub App"}
      </Button>
    );
  }

  return (
    <Card>
      <CardHeader className="justify-between gap-3">
        <CardTitle>配置 GitHub App</CardTitle>
        <span className="text-xs text-faint">保存前会实际调用 GitHub 验证</span>
      </CardHeader>
      <CardBody className="flex flex-col gap-2.5">
        <Input
          placeholder="App ID（一串数字，在 App 设置页顶部；不是 Client ID）"
          value={appId}
          onChange={(e) => setAppId(e.target.value)}
        />
        <Textarea
          className="min-h-[120px] resize-y font-mono text-xs"
          placeholder={"粘贴 GitHub 下载的 .pem 私钥全文，包含：\n-----BEGIN RSA PRIVATE KEY-----\n…\n-----END RSA PRIVATE KEY-----"}
          value={privateKeyPem}
          onChange={(e) => setPrivateKeyPem(e.target.value)}
          data-lpignore="true"
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" onClick={submit} disabled={saving}>
            {saving ? "验证并保存中…" : "验证并保存"}
          </Button>
          <Button
            onClick={() => {
              setAppId("");
              setPrivateKeyPem("");
              setOpen(false);
            }}
            disabled={saving}
          >
            取消
          </Button>
        </div>
        <p className="text-[11px] leading-relaxed text-faint">
          GitHub App 用于访问仓库、同步与分析，与「GitHub OAuth」不同 —— 后者只用于登录
          WebUI，配置它无法修复同步仓库失败。私钥以 AES-GCM 加密存储，仅在进程内解密。
        </p>
      </CardBody>
    </Card>
  );
}

/** GitHub 接入：GitHub App / OAuth / Webhook 的单一配置归属。 */
export function GitHubAccessPage() {
  const [cfg, setCfg] = useState<RuntimeConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // Webhook 自检（v1.0.64）：路径配错 / 签名不一致 / 入口不通一次闭环验证。
  const [selfTesting, setSelfTesting] = useState(false);
  const [selfTestResult, setSelfTestResult] =
    useState<WebhookSelfTestResult | null>(null);
  const [selfTestError, setSelfTestError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchConfig()
      .then(setCfg)
      .catch((err: unknown) => setError(explainUnknown(err)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  const runSelfTest = useCallback(async () => {
    setSelfTesting(true);
    setSelfTestError(null);
    setSelfTestResult(null);
    try {
      const result = await runWebhookSelfTest();
      setSelfTestResult(result);
    } catch (err: unknown) {
      setSelfTestError(explainUnknown(err));
    } finally {
      setSelfTesting(false);
    }
  }, []);

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="GitHub 接入"
        description="GitHub App 用于访问仓库 / 同步 / 分析；OAuth 仅用于 WebUI 登录 —— 两者是不同的事"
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
        <Card><LoadingRows /></Card>
      ) : (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader><CardTitle>接入状态</CardTitle></CardHeader>
            <CardBody className="flex flex-col">
              <StatusRow label="GitHub App">
                <BoolBadge ok={Boolean(cfg?.githubAppConfigured)} yes="已配置" no="未配置" />
                <span className="text-xs text-faint">仓库访问 / 同步 / 分析</span>
                {cfg?.githubAppConfigured && cfg.githubAppSlug ? (
                  <a
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-surface-2 px-2.5 text-xs font-medium text-text transition-colors hover:bg-raised"
                    href={`https://github.com/apps/${cfg.githubAppSlug}/installations/new`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    安装 GitHub Apps
                    <ExternalLink className="size-3" aria-hidden="true" />
                  </a>
                ) : null}
              </StatusRow>
              <StatusRow label="GitHub OAuth">
                <BoolBadge ok={Boolean(cfg?.oauthConfigured)} yes="已配置" no="未配置" />
                <span className="text-xs text-faint">仅用于 WebUI 登录</span>
              </StatusRow>
              <StatusRow label="Webhook">
                <BoolBadge ok={Boolean(cfg?.githubWebhookConfigured)} yes="已配置" no="未配置" />
                <span className="font-mono text-xs text-faint">
                  {window.location.origin}/github/webhook
                </span>
                <Button
                  size="sm"
                  onClick={() => void runSelfTest()}
                  disabled={selfTesting || !cfg?.githubAppConfigured}
                  title={!cfg?.githubAppConfigured ? "先配置 GitHub App 才能自检" : "读取 GitHub 侧配置并回查最近投递成功率"}
                >
                  {selfTesting ? "自检中…" : "Webhook 自检"}
                </Button>
              </StatusRow>

              {selfTestError ? (
                <p className="mt-2 text-xs text-err">自检失败：{selfTestError}</p>
              ) : null}
              {selfTestResult ? (
                (() => {
                  const healthy =
                    selfTestResult.urlLooksRight &&
                    selfTestResult.recentDeliveries.length > 0 &&
                    selfTestResult.recentDeliveries.every(
                      (d) => d.statusCode !== null && d.statusCode < 400,
                    );
                  return (
                    <div
                      className={`mt-3 rounded-xl border px-4 py-3 ${healthy ? "border-ok/25 bg-ok/8" : "border-warn/25 bg-warn/8"}`}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={healthy ? "ok" : "warn"} dot>
                          {healthy ? "链路正常" : "需检查"}
                        </Badge>
                        <span className="font-mono text-xs text-faint">
                          GitHub 侧 URL：{selfTestResult.webhookUrl || "（未配置）"}
                        </span>
                      </div>
                      <p className="mt-2 text-[12.5px] leading-relaxed text-muted">
                        {selfTestResult.diagnosis}
                      </p>
                    </div>
                  );
                })()
              ) : null}
            </CardBody>
          </Card>

          {!cfg?.githubWebhookConfigured ? (
            <NoticeBanner tone="warn" title="Webhook 未配置">
              <div className="flex flex-col gap-2 text-[13px] leading-relaxed">
                <p>
                  未配置 Webhook 时，GitHub 的新 Issue / PR{" "}
                  <strong className="text-text">不会实时通知本系统</strong>，只能依赖定期扫描与手动触发，存在以下风险：
                </p>
                <ul className="list-disc space-y-1 pl-5">
                  <li>
                    新 Issue / PR 可能很久才被分析：定期扫描默认<strong className="text-text">每个仓库每 24 小时</strong>才跑一次。
                  </li>
                  <li>
                    已经分析过且内容未变化的 Issue / PR{" "}
                    <strong className="text-text">不会被重新分析</strong>（按更新时间去重）；改了 Prompt 版本 / 模式后想刷新
                    旧分析，只能手动触发。
                  </li>
                  <li>
                    Issue / PR 的编辑、关闭、评论等实时事件全部丢失，bot 也无法响应仓库评论命令。
                  </li>
                </ul>
                <p>
                  建议在下方「Webhook 事件入口」配置。若使用 GitHub App，请在 GitHub App 设置页面
                  （<MonoTag>Settings → Developer settings → GitHub Apps → 你的 App → Webhooks</MonoTag>）
                  填入 Webhook URL 与 Secret —— App 级 Webhook 覆盖所有已安装仓库，无需逐个仓库配置。
                </p>
              </div>
            </NoticeBanner>
          ) : null}

          <GithubAppForm
            configured={Boolean(cfg?.githubAppConfigured)}
            onSaved={load}
          />

          {cfg?.githubAppConfigured && cfg.githubAppSlug ? (
            <Card>
              <CardHeader className="justify-between gap-3">
                <CardTitle>安装 / 授权仓库</CardTitle>
                <Badge tone="neutral" className="font-mono">{cfg.githubAppSlug}</Badge>
              </CardHeader>
              <CardBody className="flex flex-col gap-3">
                <p className="text-xs leading-relaxed text-faint">
                  已配置 GitHub App <MonoTag>{cfg.githubAppSlug}</MonoTag>。系统只能看到
                  <strong className="text-text">该 App 被安装到的账号 + 已勾选的仓库</strong> —— 若「已安装仓库」页为空或缺少仓库，
                  请到 GitHub 完成安装并勾选仓库：
                </p>
                <div className="flex flex-col">
                  <StatusRow label="首次安装">
                    <a
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-surface-2 px-2.5 text-xs font-medium text-text transition-colors hover:bg-raised"
                      href={`https://github.com/apps/${cfg.githubAppSlug}/installations/new`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      安装 GitHub Apps 并选择仓库
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                  </StatusRow>
                  <StatusRow label="添加仓库">
                    <a
                      className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-surface-2 px-2.5 text-xs font-medium text-text transition-colors hover:bg-raised"
                      href={`https://github.com/apps/${cfg.githubAppSlug}/installations`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      管理已安装的仓库授权
                      <ExternalLink className="size-3" aria-hidden="true" />
                    </a>
                    <span className="text-xs text-faint">在安装详情里勾选更多仓库即可</span>
                  </StatusRow>
                </div>
                <p className="text-xs text-faint">
                  授权后点击「已安装仓库」页的「同步仓库」即可拉取；系统每小时也会自动同步一次。
                </p>
              </CardBody>
            </Card>
          ) : null}

          <SettingsSection
            keys={["oauth_client_id", "oauth_client_secret"]}
            title="GitHub OAuth（WebUI 登录）"
            desc="仅用于本界面登录；与仓库访问用的 GitHub App 无关"
            onSaved={load}
          />

          <SettingsSection
            keys={["github_webhook_enabled", "github_webhook_secret"]}
            title="Webhook 事件入口"
            desc="GitHub App 请在其 App 设置里配置 Webhook URL 与 Secret（覆盖所有已安装仓库）；仓库级 Webhook 需逐个仓库指向下方地址。未配置时新 Issue / PR 不会实时触发分析，只能依赖定期扫描（默认每仓库每 24h）与手动触发。"
            onSaved={load}
          />
        </div>
      )}
    </div>
  );
}
