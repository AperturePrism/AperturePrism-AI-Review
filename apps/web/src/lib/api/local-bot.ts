/**
 * 本地单机模式的机器人配置 / 状态接口。
 * 仅由本地机器人页面调用；服务器模式继续使用 ./bot 的容器启停接口。
 * @example import { saveLocalBotConfig } from './api/local-bot';
 */
import { authHeaders, notifyUnauthorized } from "../auth";
import { bumpCache, getJson } from "./http";

export type LocalBotProtocol = "onebot11" | "officialqq" | "satori" | "milky";

export type LocalBotConfigView = {
  protocol: string;
  protocolSupported: boolean;
  unsupportedReason: string | null;
  supportedProtocols: readonly LocalBotProtocol[];
  enabled: boolean;
  gatewayUrl: string;
  baseUrl: string;
  selfId: string;
  allowedRepositories: string[];
  allowedUsers: string[];
  officialAppId: string;
  officialIntents: number;
  accessTokenConfigured: boolean;
  officialAppSecretConfigured: boolean;
};

export type LocalBotConnectionState =
  | "disabled"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error"
  | "unsupported";

export type LocalBotStatusView = {
  protocol: string;
  protocolSupported: boolean;
  unsupportedReason: string | null;
  enabled: boolean;
  state: LocalBotConnectionState;
  connected: boolean;
  reconnecting: boolean;
  lastError: string | null;
  lastEventAt: string | null;
  lastConnectedAt: string | null;
  reconnects: number;
  selfId: string | null;
  gatewayUrl: string | null;
};

/** 读取机器人配置（凭据只返回「是否已配置」）。 */
export async function fetchLocalBotConfig(): Promise<LocalBotConfigView> {
  return (await getJson("/bot/config")) as LocalBotConfigView;
}

/** 读取连接状态（连接中/已连接/重连中/错误）。 */
export async function fetchLocalBotStatus(): Promise<LocalBotStatusView> {
  return (await getJson("/bot/status")) as LocalBotStatusView;
}

async function write(
  method: "PUT" | "POST",
  path: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(path, {
    method,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      ...authHeaders(),
    },
    body: JSON.stringify(body),
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  const data = (await response.json().catch(() => ({}))) as {
    reason?: string;
    detail?: string;
  };
  if (!response.ok) {
    throw new Error(
      data.detail
        ? `${data.reason ?? "请求失败"}：${data.detail}`
        : (data.reason ?? `请求失败（${response.status}）`),
    );
  }
  bumpCache();
  return data;
}

/** 保存配置；空字符串的 accessToken / AppSecret 表示保留旧值。 */
export async function saveLocalBotConfig(
  body: Record<string, unknown>,
): Promise<LocalBotConfigView> {
  return (await write("PUT", "/bot/config", body)) as LocalBotConfigView;
}

/** 启用 / 停用机器人（保存后立即应用，配置变更会触发重连）。 */
export async function setLocalBotEnabled(
  enabled: boolean,
): Promise<LocalBotStatusView> {
  return (await write("POST", "/bot/enable", { enabled })) as LocalBotStatusView;
}
