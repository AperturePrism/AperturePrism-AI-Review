/**
 * APP 自身更新（Android）：检查 GitHub 发布、下载 APK、交给系统安装器覆盖安装。
 * 只在 Android APP 的本地模式可用。
 */
import { authHeaders, notifyUnauthorized } from "../auth";
import { invokeNative } from "../api-base";

export type AppRelease = {
  version: string;
  prerelease: boolean;
  notes: string;
  url: string | null;
  publishedAt: string | null;
  apk: { name: string; size: number } | null;
};

export type AppUpdateCheck = {
  current: string;
  latest: AppRelease | null;
  updateAvailable: boolean;
};

const REASONS: Record<string, string> = {
  github_unreachable: "暂时连不上 GitHub，请稍后再试",
  release_not_found: "没有找到这个版本的安装包",
  download_failed: "下载失败，请检查网络后重试",
  download_corrupt: "安装包校验未通过，已丢弃，请重新下载",
  install_permission_required: "请在刚打开的设置页允许本应用安装应用，然后回来再点一次",
  forbidden: "只有管理员可以更新应用",
};

async function request(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(path, {
    ...init,
    cache: "no-store",
    headers: { accept: "application/json", ...authHeaders(), ...init?.headers },
  });
  if (response.status === 401) {
    notifyUnauthorized();
    throw new Error("unauthorized");
  }
  const body = (await response.json().catch(() => ({}))) as { reason?: string };
  if (!response.ok) throw new Error(REASONS[body.reason ?? ""] ?? `请求失败（${response.status}）`);
  return body;
}

export async function checkAppUpdate(
  current: string,
  includePrerelease: boolean,
): Promise<AppUpdateCheck> {
  const params = new URLSearchParams({ current, prerelease: String(includePrerelease) });
  return (await request(`/app-update/check?${params.toString()}`)) as AppUpdateCheck;
}

/** 下载并唤起系统安装界面；安装由用户在系统界面确认。 */
export async function downloadAndInstall(
  version: string,
  includePrerelease: boolean,
): Promise<void> {
  const { file } = (await request("/app-update/download", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ version, prerelease: includePrerelease }),
  })) as { file: string };
  try {
    await invokeNative("android_install_apk", { file });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new Error(REASONS[raw] ?? "无法打开系统安装界面");
  }
}
