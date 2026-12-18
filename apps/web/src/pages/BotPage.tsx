import { BotIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/bot", label: "机器人", group: "identity", order: 31, icon: PageIcon, render: () => <BotPage /> }];

import { useCallback, useEffect, useState } from "react";
import {
  bumpCache,
  fetchBotStatus,
  fetchConfig,
  fetchSettings,
  saveSetting,
  startBot,
  stopBot,
  type BotStatus,
  type RuntimeConfig,
} from "../lib/api";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { ErrorPanel, LoadingRows } from "../ui/states";
import { Bot as BotGlyph, CheckCircle2, Info, RefreshCw, XCircle } from "lucide-react";
import { useToast } from "../components/Toast";
import { isLocalRuntime } from "../lib/api-base";
import { LocalBotPanel } from "./LocalBotPage";

/** 支持的第三方协议及其说明（与后端 channel-adapters 一致）。 */
const PROTOCOL_META: Record<string, { label: string; desc: string }> = {
  onebot11: {
    label: "OneBot 11",
    desc: "通用 OneBot 11 正向 WebSocket（NapCat / LLOneBot / Lagrange 等）",
  },
  satori: {
    label: "Satori",
    desc: "Satori 协议（Chronocat / Koishi 等）",
  },
  milky: {
    label: "Milky",
    desc: "Milky 协议（MilkyChat 等社区客户端）",
  },
};
const PROTOCOL_KEYS = ["onebot11", "satori", "milky"] as const;

type ProtocolDraft = {
  enabled: boolean;
  baseUrl: string;
  accessToken: string;
  gatewayUrl: string;
};

type OfficialDraft = {
  appId: string;
  appSecret: string;
  gateway: string;
  intents: string;
};

const DEFAULT_GATEWAY = "wss://api.sgroup.qq.com/websocket";
const DEFAULT_INTENTS = String(1 << 25);

const BOT_COMMANDS = [
  { cmd: "/analyze <Issue 链接>", desc: "分析一个 GitHub Issue（创建分析任务）" },
  { cmd: "/review <PR 链接>", desc: "审查一个 GitHub Pull Request（创建审查任务）" },
  { cmd: "/status <任务ID>", desc: "查看任务执行状态与结果" },
  { cmd: "/retry <任务ID>", desc: "重跑失败 / 已取消的任务" },
  { cmd: "/prism help", desc: "显示命令帮助" },
];

function emptyDrafts(): Record<string, ProtocolDraft> {
  const out: Record<string, ProtocolDraft> = {};
  for (const key of PROTOCOL_KEYS) {
    out[key] = { enabled: false, baseUrl: "", accessToken: "", gatewayUrl: "" };
  }
  return out;
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-muted">{label}</span>
      {children}
      {hint ? <span className="text-xs text-faint">{hint}</span> : null}
    </label>
  );
}

/** 本地单机模式改为进程内网关配置，服务器模式保持容器启停页面。 */
export function BotPage() {
  if (isLocalRuntime()) return <LocalBotPanel />;
  return <ServerBotPage />;
}

function ServerBotPage() {
  const toast = useToast();
  const [cfg, setCfg] = useState<RuntimeConfig | null>(null);
  const [official, setOfficial] = useState<OfficialDraft>({
    appId: "",
    appSecret: "",
    gateway: DEFAULT_GATEWAY,
    intents: DEFAULT_INTENTS,
  });
  const [protocols, setProtocols] = useState<Record<string, ProtocolDraft>>(emptyDrafts);
  const [saving, setSaving] = useState<string | null>(null);
  const [secretConfigured, setSecretConfigured] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [bot, setBot] = useState<BotStatus | null>(null);
  const [botBusy, setBotBusy] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([fetchConfig(), fetchSettings(), fetchBotStatus()])
      .then(([c, s, b]) => {
        setCfg(c);
        const map = new Map(s.items.map((it) => [it.key, it.value]));
        const secretHasValue = Boolean(map.get("qq_official_app_secret"));
        setOfficial({
          appId: map.get("qq_official_app_id") ?? "",
          appSecret: "",
          gateway: map.get("qq_official_gateway_url") ?? DEFAULT_GATEWAY,
          intents: map.get("qq_official_intents") ?? DEFAULT_INTENTS,
        });
        setProtocols(parseProtocols(map.get("qq_bot_protocols")));
        // 记录是否有已设置的密钥，用于提示「留空保留」
        setSecretConfigured(secretHasValue);
        setBot(b);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "failed to load bot config");
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  // qq-bot 容器启动 / 停止（管理员）。
  const toggleBot = async (action: "start" | "stop") => {
    setBotBusy(true);
    try {
      if (action === "start") {
        await startBot();
        toast.success("qq-bot 已启动，正在连接官方网关…");
      } else {
        await stopBot();
        toast.success("qq-bot 已停止");
      }
      bumpCache();
      const fresh = await fetchBotStatus();
      setBot(fresh);
    } catch (err) {
      toast.error(`操作失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBotBusy(false);
    }
  };

  // 每 15s 自动刷新容器状态（启停后状态变化可自动更新）。
  useEffect(() => {
    const timer = setInterval(() => {
      fetchBotStatus()
        .then(setBot)
        .catch(() => undefined);
    }, 15_000);
    return () => clearInterval(timer);
  }, []);

  const saveOfficial = async () => {
    setSaving("official");
    try {
      const updates: Array<[string, string]> = [
        ["qq_official_app_id", official.appId.trim()],
        ["qq_official_gateway_url", official.gateway.trim()],
        ["qq_official_intents", official.intents.trim()],
      ];
      // 密钥只在新输入时才覆盖，避免误清已保存的 AppSecret
      if (official.appSecret.trim()) {
        updates.push(["qq_official_app_secret", official.appSecret.trim()]);
      }
      for (const [key, value] of updates) {
        await saveSetting(key, value);
      }
      toast.success("官方 QQ 配置已保存；重启 qq-bot 容器后生效");
      const fresh = await fetchSettings();
      setOfficial((prev) => ({ ...prev, appSecret: "" }));
      setSecretConfigured(fresh.items.some((it) => it.key === "qq_official_app_secret" && it.hasValue));
      bumpCache();
    } catch (err) {
      toast.error(`保存失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setSaving(null);
    }
  };

  const saveProtocols = async () => {
    const enabled = PROTOCOL_KEYS.filter((key) => protocols[key]?.enabled);
    for (const key of enabled) {
      const d = protocols[key]!;
      if (!d.gatewayUrl.trim() || !d.baseUrl.trim()) {
        toast.error(`${PROTOCOL_META[key]!.label} 已启用但缺少 baseUrl / gatewayUrl`);
        return;
      }
    }
    setSaving("protocols");
    try {
      const payload: Record<string, unknown> = {};
      for (const key of enabled) {
        const d = protocols[key]!;
        const entry: Record<string, string> = {
          baseUrl: d.baseUrl.trim(),
          gatewayUrl: d.gatewayUrl.trim(),
        };
        if (d.accessToken.trim()) entry.accessToken = d.accessToken.trim();
        payload[key] = entry;
      }
      await saveSetting("qq_bot_protocols", JSON.stringify(payload));
      toast.success("第三方协议配置已保存；重启 qq-bot 容器后生效");
      bumpCache();
    } catch (err) {
      toast.error(`保存失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="机器人"
        description="配置官方 QQ 开放平台机器人与第三方协议网关，直接收发群 / 私聊命令"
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
          {/* 接入状态 */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <BotGlyph className="size-3.5 text-faint" aria-hidden="true" />
                接入状态
              </CardTitle>
            </CardHeader>
            <CardBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-2.5">
                <div className="flex flex-col gap-1.5 border-b border-line pb-2.5 sm:flex-row sm:items-center sm:gap-3">
                  <span className="w-[132px] shrink-0 text-xs text-faint">官方 QQ 开放平台</span>
                  <span className="flex flex-wrap items-center gap-2">
                    {cfg?.qqOfficialConfigured ? (
                      <Badge tone="ok" dot><CheckCircle2 className="size-3" aria-hidden="true" /> 已配置</Badge>
                    ) : (
                      <Badge tone="neutral" dot><XCircle className="size-3" aria-hidden="true" /> 未配置</Badge>
                    )}
                    <span className="text-xs text-faint">api-v2（AppID + AppSecret）</span>
                  </span>
                </div>
                <div className="flex flex-col gap-1.5 border-b border-line pb-2.5 sm:flex-row sm:items-center sm:gap-3">
                  <span className="w-[132px] shrink-0 text-xs text-faint">第三方协议</span>
                  <span className="flex flex-wrap items-center gap-2">
                    {cfg && cfg.qqBotProtocols.length > 0 ? (
                      cfg.qqBotProtocols.map((p) => (
                        <Badge key={p} tone="info">{PROTOCOL_META[p]?.label ?? p}</Badge>
                      ))
                    ) : (
                      <span className="text-xs text-faint">未配置（OneBot 11 / Satori / Milky）</span>
                    )}
                  </span>
                </div>
                <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                  <span className="w-[132px] shrink-0 text-xs text-faint">qq-bot 容器</span>
                  <span className="flex flex-wrap items-center gap-2">
                    {bot ? (
                      bot.status === "running" ? (
                        <Badge tone="ok" dot><CheckCircle2 className="size-3" aria-hidden="true" /> 运行中</Badge>
                      ) : bot.status === "absent" ? (
                        <Badge tone="neutral" dot><XCircle className="size-3" aria-hidden="true" /> 未创建</Badge>
                      ) : (
                        <Badge tone="warn" dot><XCircle className="size-3" aria-hidden="true" /> 已停止（{bot.status}）</Badge>
                      )
                    ) : (
                      <Badge tone="neutral" dot>未知</Badge>
                    )}
                    <span className="text-xs text-faint">
                      {cfg?.qqOfficialConfigured ? "已配置凭据" : "未配置凭据"}
                    </span>
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  disabled={botBusy || bot?.status === "running"}
                  onClick={() => toggleBot("start")}
                >
                  {botBusy ? "处理中…" : "启动机器人"}
                </Button>
                <Button
                  disabled={botBusy || bot?.status !== "running"}
                  onClick={() => toggleBot("stop")}
                >
                  {botBusy ? "处理中…" : "停止机器人"}
                </Button>
              </div>
              <p className="text-[11px] leading-relaxed text-faint">
                配置保存在数据库（覆盖环境变量）。启动/停止会操作 qq-bot 容器（compose --profile qq），
                配置变更后建议「停止 → 启动」一次以加载最新配置。
              </p>
            </CardBody>
          </Card>

          {/* 官方 QQ */}
          <Card>
            <CardHeader className="justify-between gap-3">
              <CardTitle>官方 QQ 开放平台</CardTitle>
              <span className="text-xs text-faint">api-v2 机器人</span>
            </CardHeader>
            <CardBody className="flex flex-col gap-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="AppID" hint="开放平台机器人 AppID；留空则回退到环境变量 QQ_OFFICIAL_APP_ID">
                  <Input
                    value={official.appId}
                    onChange={(e) => setOfficial((p) => ({ ...p, appId: e.target.value }))}
                    placeholder="QQ_OFFICIAL_APP_ID"
                    data-lpignore="true"
                  />
                </Field>
                <Field label="AppSecret" hint={secretConfigured ? "已设置密钥；留空保留当前值" : "开放平台机器人 AppSecret，用于换取访问令牌"}>
                  <Input
                    type="password"
                    value={official.appSecret}
                    onChange={(e) => setOfficial((p) => ({ ...p, appSecret: e.target.value }))}
                    placeholder={secretConfigured ? "••••••••（已设置）" : "QQ_OFFICIAL_APP_SECRET"}
                    data-lpignore="true"
                  />
                </Field>
                <Field label="网关地址" hint="默认官方 WebSocket 网关；沙箱 / 企业环境可覆盖">
                  <Input
                    value={official.gateway}
                    onChange={(e) => setOfficial((p) => ({ ...p, gateway: e.target.value }))}
                    placeholder={DEFAULT_GATEWAY}
                  />
                </Field>
                <Field label="订阅 Intents" hint={`事件位掩码，默认 ${DEFAULT_INTENTS}（C2C 私聊 + 群 @）`}>
                  <Input
                    value={official.intents}
                    onChange={(e) => setOfficial((p) => ({ ...p, intents: e.target.value }))}
                    placeholder={DEFAULT_INTENTS}
                  />
                </Field>
              </div>
              <div>
                <Button variant="primary" onClick={saveOfficial} disabled={saving === "official"}>
                  {saving === "official" ? "保存中…" : "保存官方配置"}
                </Button>
              </div>
            </CardBody>
          </Card>

          {/* 第三方协议 */}
          <Card>
            <CardHeader className="justify-between gap-3">
              <CardTitle>第三方协议</CardTitle>
              <span className="text-xs text-faint">OneBot 11 / Satori / Milky</span>
            </CardHeader>
            <CardBody className="flex flex-col gap-3">
              <p className="text-xs leading-relaxed text-faint">
                开启后请填写网关地址与基础地址；无需手写 JSON，保存时自动生成 <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11px] text-muted">qq_bot_protocols</code>。
              </p>
              <div className="flex flex-col gap-3">
                {PROTOCOL_KEYS.map((key) => {
                  const meta = PROTOCOL_META[key]!;
                  const d = protocols[key]!;
                  return (
                    <div
                      key={key}
                      className={`rounded-xl border p-3 ${d.enabled ? "border-accent/30 bg-surface-2/40" : "border-dashed border-line bg-surface-2/20"}`}
                    >
                      <div className="flex flex-wrap items-center gap-2.5">
                        <label className="flex cursor-pointer items-center gap-2 text-[13px] font-semibold text-text">
                          <input
                            type="checkbox"
                            className="accent-accent"
                            checked={d.enabled}
                            onChange={(e) =>
                              setProtocols((prev) => ({ ...prev, [key]: { ...prev[key]!, enabled: e.target.checked } }))
                            }
                          />
                          {meta.label}
                        </label>
                        {d.enabled ? <Badge tone="info" dot>已启用</Badge> : <Badge tone="neutral" dot>未启用</Badge>}
                      </div>
                      <p className="mt-1.5 mb-2.5 text-xs text-faint">{meta.desc}</p>
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <Field label="网关地址（WebSocket）" hint="bot 连接该网关接收消息，必填">
                          <Input
                            value={d.gatewayUrl}
                            disabled={!d.enabled}
                            onChange={(e) =>
                              setProtocols((prev) => ({ ...prev, [key]: { ...prev[key]!, gatewayUrl: e.target.value } }))
                            }
                            placeholder="ws://127.0.0.1:3001"
                          />
                        </Field>
                        <Field label="基础地址（API）" hint="发送消息用的 HTTP 地址，必填">
                          <Input
                            value={d.baseUrl}
                            disabled={!d.enabled}
                            onChange={(e) =>
                              setProtocols((prev) => ({ ...prev, [key]: { ...prev[key]!, baseUrl: e.target.value } }))
                            }
                            placeholder="http://127.0.0.1:3000"
                          />
                        </Field>
                        <Field label="访问令牌" hint="网关要求的 accessToken，无则留空">
                          <Input
                            value={d.accessToken}
                            disabled={!d.enabled}
                            onChange={(e) =>
                              setProtocols((prev) => ({ ...prev, [key]: { ...prev[key]!, accessToken: e.target.value } }))
                            }
                            placeholder="accessToken"
                            data-lpignore="true"
                          />
                        </Field>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div>
                <Button variant="primary" onClick={saveProtocols} disabled={saving === "protocols"}>
                  {saving === "protocols" ? "保存中…" : "保存第三方协议"}
                </Button>
              </div>
            </CardBody>
          </Card>

          {/* 机器人命令 */}
          <Card>
            <CardHeader className="justify-between gap-3">
              <CardTitle className="flex items-center gap-2">
                <Info className="size-3.5 text-faint" aria-hidden="true" />
                机器人命令
              </CardTitle>
              <span className="text-xs text-faint">群内 @ 机器人或私聊发送</span>
            </CardHeader>
            <CardBody className="flex flex-col gap-3">
              <p className="text-xs text-faint">
                配置并重启 qq-bot 后，机器人会自动执行任务并回复任务 ID，可用 /status 跟进、/retry 重跑。
              </p>
              <div className="flex flex-col divide-y divide-line rounded-lg border border-line">
                {BOT_COMMANDS.map((item) => (
                  <div key={item.cmd} className="flex flex-col gap-1 px-3 py-2 sm:flex-row sm:items-center sm:gap-4">
                    <code className="w-[230px] shrink-0 font-mono text-xs text-accent">{item.cmd}</code>
                    <span className="text-[13px] text-muted">{item.desc}</span>
                  </div>
                ))}
              </div>
            </CardBody>
          </Card>
        </div>
      )}
    </div>
  );
}

function parseProtocols(raw: string | undefined): Record<string, ProtocolDraft> {
  const drafts = emptyDrafts();
  if (!raw || raw.trim().length === 0) return drafts;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return drafts;
    const record = parsed as Record<string, unknown>;
    for (const key of PROTOCOL_KEYS) {
      const entry = record[key];
      if (typeof entry !== "object" || entry === null) continue;
      const e = entry as Record<string, unknown>;
      drafts[key] = {
        enabled: Boolean(e.gatewayUrl),
        baseUrl: typeof e.baseUrl === "string" ? e.baseUrl : "",
        accessToken: typeof e.accessToken === "string" ? e.accessToken : "",
        gatewayUrl: typeof e.gatewayUrl === "string" ? e.gatewayUrl : "",
      };
    }
  } catch {
    // 保持空表单，用户可重新填写
  }
  return drafts;
}
