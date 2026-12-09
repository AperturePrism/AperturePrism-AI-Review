/**
 * 本地模式的集成状态与 GitHub PAT 保存。
 * 仅由本地设置页调用；服务器模式不展示这些入口。
 * @example import { fetchIntegrationStatus } from './api/integrations';
 */
import { authHeaders, notifyUnauthorized } from "../auth";
import { bumpCache, getJson } from "./http";

export type IntegrationStatus = {
  github: { configured: boolean; mode: "pat" };
  model: {
    configured: boolean;
    source: "environment" | "database" | null;
    provider: string | null;
    model: string | null;
    missing: string[];
  };
  embedding: { configured: boolean; model: string | null };
};

/** 读取本地服务的集成状态（不回显任何密钥）。 */
export async function fetchIntegrationStatus(): Promise<IntegrationStatus> {
  return (await getJson("/integrations/status")) as IntegrationStatus;
}

/** 保存 GitHub PAT；成功后使状态缓存失效。 */
export async function saveGithubPat(pat: string): Promise<void> {
  const response = await fetch("/integrations/github", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      ...authHeaders(),
    },
    body: JSON.stringify({ pat }),
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  const data = (await response.json().catch(() => ({}))) as { reason?: string };
  if (!response.ok) {
    throw new Error(data.reason ?? `保存 PAT 失败（${response.status}）`);
  }
  bumpCache();
}
