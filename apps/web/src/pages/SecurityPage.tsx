import { ShieldIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/security", label: "安全管理", group: "system", order: 51, icon: PageIcon, render: () => <SecurityPage /> }];

import { useCallback, useEffect, useState } from "react";
import {
  bumpCache,
  fetchAuditLog,
  fetchConfig,
  fetchSettings,
  fetchUsers,
  type AuditEntry,
  type RuntimeConfig,
  type SettingItem,
  type UserRow,
} from "../lib/api";
import { isLocalRuntime } from "../lib/api-base";
import { Gauge, RefreshCw, ShieldCheck } from "lucide-react";
import { ErrorPanel, LoadingRows } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";

const ACTION_TEXT: Record<string, string> = {
  "user.set_admin": "修改管理员角色",
  "users.update_role": "修改用户角色",
  "users.delete": "删除用户",
  "auth.login": "登录",
  "auth.logout": "退出登录",
  "capabilities.toggle": "切换专家团队",
  "backup.import": "导入配置备份",
  "setup.init": "一键初始化",
  "settings.update": "更新运行时设置",
  "label_rule.upsert": "保存标签规则",
  "label_rule.delete": "删除标签规则",
  "index.run": "触发索引",
  "index.rebuild": "重建索引",
};

function fmtTime(value: string): string {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
}

export function SecurityPage() {
  const local = isLocalRuntime();
  const [cfg, setCfg] = useState<RuntimeConfig | null>(null);
  const [settings, setSettings] = useState<SettingItem[]>([]);
  const [users, setUsers] = useState<UserRow[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    // 本地服务没有 /config（Webhook、限流等服务器配置），其余接口同名可用。
    const configRequest = local ? Promise.resolve(null) : fetchConfig();
    Promise.all([configRequest, fetchSettings(), fetchUsers(), fetchAuditLog()])
      .then(([c, s, u, a]) => {
        setCfg(c);
        setSettings(s.items);
        setUsers(u);
        setAudit(a);
      })
      .catch((err: unknown) => {
        const messageText = err instanceof Error ? err.message : "failed to load security";
        setError(
          messageText.includes("403")
            ? "需要管理员权限（403）。当前账号未授予管理员角色。"
            : messageText,
        );
        setAudit([]);
      })
      .finally(() => setLoading(false));
  }, [local]);

  useEffect(() => load(), [load]);

  const webhookSetting = settings.find((s) => s.key === "github_webhook_enabled");
  const webhookOn = local
    ? false
    : webhookSetting
      ? webhookSetting.value.trim() === "true"
      : Boolean(cfg?.githubWebhookConfigured);
  // 本地模式没有 /config，OAuth 是否可用直接看 oauth_client_id 设置（库内或 env）。
  const oauthSetting = settings.find((s) => s.key === "oauth_client_id");
  const oauthOn = local
    ? Boolean(oauthSetting && (oauthSetting.hasValue || oauthSetting.envConfigured))
    : Boolean(cfg?.oauthConfigured);

  const admins = users.filter((u) => u.isAdmin);

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="安全管理"
        description="访问控制、速率限制与操作审计"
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
          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <ShieldCheck className="size-3.5 text-accent" aria-hidden="true" />
                  访问控制
                </CardTitle>
              </CardHeader>
              <CardBody>
                {local ? (
                  <dl className="grid grid-cols-[150px_minmax(0,1fr)] gap-x-4 gap-y-3 items-center">
                    <dt className="text-xs text-faint">监听地址</dt>
                    <dd><Badge tone="ok" dot>仅 127.0.0.1</Badge></dd>
                    <dt className="text-xs text-faint">Host 校验</dt>
                    <dd><Badge tone="ok" dot>强制回环 Host</Badge></dd>
                    <dt className="text-xs text-faint">WebUI 认证</dt>
                    <dd><Badge tone="ok" dot>Bearer 令牌已启用</Badge></dd>
                    <dt className="text-xs text-faint">GitHub Webhook 入口</dt>
                    <dd><Badge tone="neutral" dot>本地模式不接收</Badge></dd>
                    <dt className="text-xs text-faint">GitHub OAuth 登录</dt>
                    <dd>
                      <Badge tone={oauthOn ? "ok" : "neutral"} dot>
                        {oauthOn ? "已配置" : "未配置"}
                      </Badge>
                    </dd>
                    <dt className="text-xs text-faint">管理员</dt>
                    <dd>
                      {admins.length === 0 ? (
                        <span className="text-xs text-faint">无</span>
                      ) : (
                        <span className="flex flex-wrap gap-1.5">
                          {admins.map((u) => (
                            <Badge key={u.login} tone="info">{u.login}</Badge>
                          ))}
                        </span>
                      )}
                    </dd>
                  </dl>
                ) : cfg && (
                  <dl className="grid grid-cols-[150px_minmax(0,1fr)] gap-x-4 gap-y-3 items-center">
                    <dt className="text-xs text-faint">WebUI 认证</dt>
                    <dd>
                      <Badge tone={cfg.webuiAuthEnabled ? "ok" : "neutral"} dot>
                        {cfg.webuiAuthEnabled ? "Bearer 令牌已启用" : "开放模式（未设令牌）"}
                      </Badge>
                    </dd>
                    <dt className="text-xs text-faint">GitHub Webhook 入口</dt>
                    <dd>
                      <Badge tone={webhookOn ? "ok" : "neutral"} dot>
                        {webhookOn ? "启用" : "停用"}
                      </Badge>
                    </dd>
                    <dt className="text-xs text-faint">GitHub OAuth 登录</dt>
                    <dd>
                      <Badge tone={cfg.oauthConfigured ? "ok" : "neutral"} dot>
                        {cfg.oauthConfigured ? "已配置" : "未配置"}
                      </Badge>
                    </dd>
                    <dt className="text-xs text-faint">管理员</dt>
                    <dd>
                      {admins.length === 0 ? (
                        <span className="text-xs text-faint">无</span>
                      ) : (
                        <span className="flex flex-wrap gap-1.5">
                          {admins.map((u) => (
                            <Badge key={u.login} tone="info">{u.login}</Badge>
                          ))}
                        </span>
                      )}
                    </dd>
                  </dl>
                )}
              </CardBody>
            </Card>

            <Card>
              <CardHeader className="justify-between">
                <CardTitle className="flex items-center gap-2">
                  <Gauge className="size-3.5 text-faint" aria-hidden="true" />
                  速率限制
                </CardTitle>
                <span className="text-xs text-faint">
                  {local ? "仅回环访问" : "每 IP / 每分钟"}
                </span>
              </CardHeader>
              <CardBody className="flex flex-col gap-3">
                {local ? (
                  <p className="text-xs leading-relaxed text-faint">
                    本地服务只绑定 127.0.0.1 并校验 Host，不启用按 IP 的速率限制；
                    所有请求仍需要 APP 内置的 Bearer 令牌。
                  </p>
                ) : (
                  <>
                    {cfg && (
                      <dl className="grid grid-cols-[150px_minmax(0,1fr)] gap-x-4 gap-y-3">
                        <dt className="text-xs text-faint">WebUI API</dt>
                        <dd className="font-mono text-[13px] text-text">{cfg.apiRateLimit} 次/分</dd>
                        <dt className="text-xs text-faint">GitHub Webhook</dt>
                        <dd className="font-mono text-[13px] text-text">{cfg.webhookRateLimit} 次/分</dd>
                      </dl>
                    )}
                    <p className="text-xs leading-relaxed text-faint">
                      基于滑动令牌桶的内存限流；超限返回 429。修改需改环境变量并重启。
                    </p>
                  </>
                )}
              </CardBody>
            </Card>
          </div>

          <Card>
            <CardHeader className="justify-between">
              <CardTitle className="flex items-center gap-2">
                <ShieldCheck className="size-3.5 text-faint" aria-hidden="true" />
                操作审计日志
              </CardTitle>
              <MonoTag>{audit.length}</MonoTag>
            </CardHeader>
            <CardBody>
              {audit.length === 0 ? (
                <p className="text-xs text-faint">
                  暂无审计记录。敏感操作（改管理员、导入备份、初始化、改设置、索引重建等）会自动记录。
                </p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full min-w-[640px] text-[13px]">
                    <thead className="bg-surface-2 text-[11px] tracking-wide text-faint">
                      <tr>
                        {["时间", "操作者", "操作", "对象", "来源 IP"].map((h) => (
                          <th key={h} className="px-3 py-2.5 text-left font-semibold">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {audit.map((entry) => (
                        <tr key={entry.id} className="border-t border-line">
                          <td className="px-3 py-2.5 font-mono text-xs text-muted">{fmtTime(entry.createdAt)}</td>
                          <td className="px-3 py-2.5 font-mono text-xs text-text">{entry.actor}</td>
                          <td className="px-3 py-2.5"><Badge tone="info" className="rounded-md">{ACTION_TEXT[entry.action] ?? entry.action}</Badge></td>
                          <td className="px-3 py-2.5 font-mono text-xs text-muted">{entry.target ?? "—"}</td>
                          <td className="px-3 py-2.5 font-mono text-xs text-muted">{entry.ip ?? "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardBody>
          </Card>
        </div>
      )}
    </div>
  );
}
