/**
 * 本地单机模式的机器人接入页。
 *
 * 与服务器模式共用一个 `/bot` 路由：服务器模式仍展示容器启停页面，
 * 本地模式由 BotPage 转发到这里，直接配置并连接网关（进程内运行）。
 */
import { useCallback, useEffect, useState } from "react";
import {
  BotIcon,
  CheckCircleIcon,
  InfoIcon,
  RefreshIcon,
  XCircleIcon,
} from "../components/icons";
import { ErrorPanel, LoadingRows } from "../components/ui";
import { useToast } from "../components/Toast";
import { fetchMe } from "../lib/api/account";
import {
  fetchLocalBotConfig,
  fetchLocalBotStatus,
  saveLocalBotConfig,
  setLocalBotEnabled,
  type LocalBotConfigView,
  type LocalBotConnectionState,
  type LocalBotProtocol,
  type LocalBotStatusView,
} from "../lib/api/local-bot";

const PROTOCOL_META: Record<
  string,
  { label: string; desc: string; transport: "gateway" | "gateway+base" | "official" }
> = {
  onebot11: {
    label: "OneBot 11",
    desc: "正向 WebSocket（NapCat / LLOneBot / Lagrange 等）",
    transport: "gateway",
  },
  officialqq: {
    label: "QQ 官方 api-v2",
    desc: "AppID + AppSecret 换取 access_token，连接官方 WebSocket 网关",
    transport: "official",
  },
  satori: {
    label: "Satori",
    desc: "WebSocket 接收 message-created，HTTP message.create 回复",
    transport: "gateway+base",
  },
  milky: {
    label: "Milky",
    desc: "WebSocket 接收 message_receive，HTTP send_*_msg 回复",
    transport: "gateway+base",
  },
};

const PROTOCOL_ORDER: LocalBotProtocol[] = [
  "onebot11",
  "officialqq",
  "satori",
  "milky",
];

const STATE_TEXT: Record<LocalBotConnectionState, string> = {
  disabled: "已停用",
  connecting: "连接中",
  connected: "已连接",
  reconnecting: "重连中",
  error: "配置错误",
  unsupported: "不支持",
};

const STATE_PILL: Record<LocalBotConnectionState, string> = {
  disabled: "pill-dim",
  connecting: "pill-info",
  connected: "pill-ok",
  reconnecting: "pill-warn",
  error: "pill-warn",
  unsupported: "pill-warn",
};

type Draft = {
  protocol: LocalBotProtocol;
  enabled: boolean;
  gatewayUrl: string;
  baseUrl: string;
  accessToken: string;
  selfId: string;
  allowedRepositories: string;
  allowedUsers: string;
  officialAppId: string;
  officialAppSecret: string;
  officialIntents: string;
};

function emptyDraft(): Draft {
  return {
    protocol: "onebot11",
    enabled: false,
    gatewayUrl: "",
    baseUrl: "",
    accessToken: "",
    selfId: "",
    allowedRepositories: "",
    allowedUsers: "",
    officialAppId: "",
    officialAppSecret: "",
    officialIntents: String(1 << 25),
  };
}

function toDraft(view: LocalBotConfigView): Draft {
  const protocol = PROTOCOL_ORDER.includes(view.protocol as LocalBotProtocol)
    ? (view.protocol as LocalBotProtocol)
    : "onebot11";
  return {
    protocol,
    enabled: view.enabled,
    gatewayUrl: view.gatewayUrl,
    baseUrl: view.baseUrl,
    accessToken: "",
    selfId: view.selfId,
    allowedRepositories: view.allowedRepositories.join("\n"),
    allowedUsers: view.allowedUsers.join("\n"),
    officialAppId: view.officialAppId,
    officialAppSecret: "",
    officialIntents: String(view.officialIntents),
  };
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label style={{ display: "block", marginBottom: 12 }}>
      <span
        style={{
          fontWeight: 600,
          fontSize: 13,
          display: "block",
          marginBottom: 6,
        }}
      >
        {label}
      </span>
      {children}
      {hint ? (
        <span
          className="faint"
          style={{ display: "block", fontSize: 12, marginTop: 4 }}
        >
          {hint}
        </span>
      ) : null}
    </label>
  );
}

function formatTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function LocalBotPanel() {
  const toast = useToast();
  const [config, setConfig] = useState<LocalBotConfigView | null>(null);
  const [status, setStatus] = useState<LocalBotStatusView | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([fetchLocalBotConfig(), fetchLocalBotStatus(), fetchMe().catch(() => null)])
      .then(([loadedConfig, loadedStatus, me]) => {
        setConfig(loadedConfig);
        setStatus(loadedStatus);
        setDraft(toDraft(loadedConfig));
        setIsAdmin(me?.isAdmin === true);
      })
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : "读取机器人配置失败"),
      )
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  const update = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((previous) => ({ ...previous, [key]: value }));

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const intents = Number(draft.officialIntents.trim());
      const body: Record<string, unknown> = {
        protocol: draft.protocol,
        enabled: draft.enabled,
        gatewayUrl: draft.gatewayUrl.trim(),
        baseUrl: draft.baseUrl.trim(),
        selfId: draft.selfId.trim(),
        allowedRepositories: draft.allowedRepositories
          .split(/\r?\n/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
        allowedUsers: draft.allowedUsers
          .split(/\r?\n/)
          .map((item) => item.trim())
          .filter((item) => item.length > 0),
        officialAppId: draft.officialAppId.trim(),
        ...(Number.isSafeInteger(intents) && intents > 0
          ? { officialIntents: intents }
          : {}),
      };
      // 留空表示保留已保存的凭据，避免误清空。
      if (draft.accessToken.trim().length > 0) {
        body.accessToken = draft.accessToken.trim();
      }
      if (draft.officialAppSecret.trim().length > 0) {
        body.officialAppSecret = draft.officialAppSecret.trim();
      }
      const saved = await saveLocalBotConfig(body);
      setConfig(saved);
      setDraft(toDraft(saved));
      setStatus(await fetchLocalBotStatus());
      toast.success("机器人配置已保存");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (enabled: boolean) => {
    setToggling(true);
    setError(null);
    try {
      const next = await setLocalBotEnabled(enabled);
      setStatus(next);
      setDraft((previous) => ({ ...previous, enabled }));
      setConfig(await fetchLocalBotConfig());
      toast.success(enabled ? "机器人已启用" : "机器人已停用");
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败");
    } finally {
      setToggling(false);
    }
  };

  if (loading && config === null) {
    return (
      <div className="stack">
        <section className="panel">
          <LoadingRows />
        </section>
      </div>
    );
  }

  const meta = PROTOCOL_META[draft.protocol] ?? PROTOCOL_META.onebot11!;
  const state = status?.state ?? "disabled";
  const connected = status?.connected === true;

  return (
    <div className="stack">
      <div className="page-head">
        <div>
          <h1 className="page-title">机器人</h1>
          <p className="page-desc">
            在 APP 内直接连接 QQ 机器人网关：支持 OneBot 11、QQ 官方 api-v2、
            Satori 与 Milky；命令会创建本地分析任务并回复任务 ID。
            默认拒绝：启用前必须配置至少一个允许仓库，仅允许列表内的用户可下发命令。
          </p>
        </div>
        <div className="actions">
          <button className="btn" onClick={load} disabled={loading}>
            <RefreshIcon size={16} />
            刷新
          </button>
        </div>
      </div>

      {error ? <ErrorPanel error={error} onRetry={load} /> : null}

      <section className="panel">
        <div className="panel-title">
          <h2>
            <BotIcon size={14} /> 连接状态
          </h2>
          <span className={`pill ${STATE_PILL[state]}`}>
            {connected ? <CheckCircleIcon size={12} /> : <XCircleIcon size={12} />}
            {STATE_TEXT[state]}
          </span>
        </div>
        <div className="dist" style={{ marginTop: 6 }}>
          <div className="dist-row">
            <span className="dist-label">协议</span>
            <span>
              {meta.label}
              {status && !status.protocolSupported
                ? `（${status.unsupportedReason ?? "不支持"}）`
                : ""}
            </span>
          </div>
          <div className="dist-row">
            <span className="dist-label">最近事件</span>
            <span>{formatTime(status?.lastEventAt ?? null)}</span>
          </div>
          <div className="dist-row">
            <span className="dist-label">最近连接</span>
            <span>{formatTime(status?.lastConnectedAt ?? null)}</span>
          </div>
          <div className="dist-row">
            <span className="dist-label">重连次数</span>
            <span>{status?.reconnects ?? 0}</span>
          </div>
          <div className="dist-row">
            <span className="dist-label">最近错误</span>
            <span className="mono">{status?.lastError ?? "—"}</span>
          </div>
        </div>
        <div className="actions" style={{ marginTop: 14 }}>
          {isAdmin ? (
            <>
              <button
                className="btn btn-primary"
                disabled={toggling || status?.enabled === true}
                onClick={() => void toggle(true)}
              >
                {toggling ? "处理中…" : "启用机器人"}
              </button>
              <button
                className="btn"
                disabled={toggling || status?.enabled !== true}
                onClick={() => void toggle(false)}
              >
                {toggling ? "处理中…" : "停用机器人"}
              </button>
            </>
          ) : (
            <span className="faint">只读：仅管理员可启用或停用机器人。</span>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-title">
          <h2>接入配置</h2>
          <span className="count">{meta.desc}</span>
        </div>

        <div className="grid2" style={{ marginTop: 6 }}>
          <Field label="协议" hint="本地进程内连接；保存后立即生效并自动重连">
            <select
              className="input"
              aria-label="机器人协议"
              value={draft.protocol}
              disabled={!isAdmin}
              onChange={(event) =>
                update("protocol", event.target.value as LocalBotProtocol)
              }
            >
              {PROTOCOL_ORDER.map((protocol) => (
                <option key={protocol} value={protocol}>
                  {PROTOCOL_META[protocol]?.label ?? protocol}
                </option>
              ))}
            </select>
          </Field>

          <Field label="启用" hint="启用后 APP 启动时自动连接">
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 13,
              }}
            >
              <input
                type="checkbox"
                aria-label="启用机器人"
                checked={draft.enabled}
                disabled={!isAdmin}
                onChange={(event) => update("enabled", event.target.checked)}
              />
              启用本地机器人
            </label>
          </Field>

          {meta.transport === "official" ? (
            <>
              <Field label="AppID" hint="开放平台机器人 AppID">
                <input
                  className="input"
                  aria-label="官方 AppID"
                  value={draft.officialAppId}
                  disabled={!isAdmin}
                  onChange={(event) =>
                    update("officialAppId", event.target.value)
                  }
                  placeholder="1020xxxxx"
                />
              </Field>
              <Field
                label="AppSecret"
                hint={
                  config?.officialAppSecretConfigured
                    ? "已设置密钥；留空保留当前值"
                    : "开放平台机器人 AppSecret"
                }
              >
                <input
                  className="input"
                  type="password"
                  aria-label="官方 AppSecret"
                  value={draft.officialAppSecret}
                  disabled={!isAdmin}
                  onChange={(event) =>
                    update("officialAppSecret", event.target.value)
                  }
                  placeholder={
                    config?.officialAppSecretConfigured
                      ? "••••••••（已设置）"
                      : "AppSecret"
                  }
                  autoComplete="off"
                  data-lpignore="true"
                />
              </Field>
              <Field label="网关地址" hint="默认官方 WebSocket 网关">
                <input
                  className="input"
                  aria-label="网关地址"
                  value={draft.gatewayUrl}
                  disabled={!isAdmin}
                  onChange={(event) => update("gatewayUrl", event.target.value)}
                  placeholder="wss://api.sgroup.qq.com/websocket"
                />
              </Field>
              <Field label="订阅 Intents" hint="默认 33554432（群 @ + C2C 私聊）">
                <input
                  className="input"
                  aria-label="订阅 Intents"
                  value={draft.officialIntents}
                  disabled={!isAdmin}
                  onChange={(event) =>
                    update("officialIntents", event.target.value)
                  }
                  placeholder="33554432"
                />
              </Field>
            </>
          ) : (
            <>
              <Field label="网关地址（WebSocket）" hint="必填，例如 ws://127.0.0.1:3001">
                <input
                  className="input"
                  aria-label="网关地址"
                  value={draft.gatewayUrl}
                  disabled={!isAdmin}
                  onChange={(event) => update("gatewayUrl", event.target.value)}
                  placeholder="ws://127.0.0.1:3001"
                />
              </Field>
              {meta.transport === "gateway+base" ? (
                <Field label="基础地址（HTTP）" hint="发送消息的 HTTP API 地址">
                  <input
                    className="input"
                    aria-label="基础地址"
                    value={draft.baseUrl}
                    disabled={!isAdmin}
                    onChange={(event) => update("baseUrl", event.target.value)}
                    placeholder="http://127.0.0.1:5140"
                  />
                </Field>
              ) : null}
              <Field
                label="访问令牌"
                hint={
                  config?.accessTokenConfigured
                    ? "已设置令牌；留空保留当前值"
                    : "网关要求时填写，无则留空"
                }
              >
                <input
                  className="input"
                  type="password"
                  aria-label="访问令牌"
                  value={draft.accessToken}
                  disabled={!isAdmin}
                  onChange={(event) => update("accessToken", event.target.value)}
                  placeholder={
                    config?.accessTokenConfigured
                      ? "••••••••（已设置）"
                      : "access_token"
                  }
                  autoComplete="off"
                  data-lpignore="true"
                />
              </Field>
              <Field label="自身 QQ / 标识" hint="用于识别 @机器人 的消息段">
                <input
                  className="input"
                  aria-label="自身 QQ 号"
                  value={draft.selfId}
                  disabled={!isAdmin}
                  onChange={(event) => update("selfId", event.target.value)}
                  placeholder="10001"
                />
              </Field>
            </>
          )}
        </div>

        <Field
          label="允许操作的仓库（必填）"
          hint="启用前必须至少填写一个 owner/repo；命令中的仓库必须在此列表内，否则默认拒绝"
        >
          <textarea
            className="input"
            aria-label="允许操作的仓库"
            rows={4}
            value={draft.allowedRepositories}
            disabled={!isAdmin}
            onChange={(event) =>
              update("allowedRepositories", event.target.value)
            }
            placeholder={"octo/demo\nocto/another-repo"}
          />
        </Field>

        <Field
          label="允许用户"
          hint="每行一个 QQ 号 / openid / satori user id；留空表示允许该群/会话内任何人（仍受允许仓库限制）。请只把机器人加入可信群"
        >
          <textarea
            className="input"
            aria-label="允许用户"
            rows={3}
            value={draft.allowedUsers}
            disabled={!isAdmin}
            onChange={(event) => update("allowedUsers", event.target.value)}
            placeholder={"10001\nopenid_xxx"}
          />
        </Field>

        <div className="actions">
          {isAdmin ? (
            <button className="btn btn-primary" onClick={save} disabled={saving}>
              {saving ? "保存中…" : "保存配置"}
            </button>
          ) : (
            <span className="faint">只读：仅管理员可修改机器人配置。</span>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-title">
          <h2>
            <InfoIcon size={14} /> 可用命令
          </h2>
          <span className="count">@机器人 或 /apertureprism 前缀</span>
        </div>
        <div className="dist">
          <div className="dist-row">
            <span className="dist-label">
              <code className="mono">/analyze owner/repo#123</code>
            </span>
            <span className="faint">创建 Issue 分析任务</span>
          </div>
          <div className="dist-row">
            <span className="dist-label">
              <code className="mono">/review owner/repo#123</code>
            </span>
            <span className="faint">创建 PR 审查任务</span>
          </div>
          <div className="dist-row">
            <span className="dist-label">
              <code className="mono">/help</code>
            </span>
            <span className="faint">显示帮助</span>
          </div>
        </div>
      </section>
    </div>
  );
}
