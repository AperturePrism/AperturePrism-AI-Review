/**
 * APP 自身更新（Android）：检查 GitHub 发布、下载 APK、交给系统安装器覆盖安装。
 * 只在 Android APP 的本地模式可用。
 */
import { authHeaders, notifyUnauthorized } from "../auth";
import { initLocalApiBase, invokeNative } from "../api-base";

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
  apk_signature_mismatch:
    "安装包签名和当前安装的版本不一致，系统不允许覆盖安装。请先导出备份再卸载旧版本，然后安装这个包（卸载会清空本地数据）",
  forbidden: "只有管理员可以更新应用",
  bundle_schema_incompatible: "这个版本不认识现在的数据，不能直接回退",
  bundle_shell_too_old: "当前应用太旧，运行不了这个版本",
  bundle_corrupt: "这个版本的存档已损坏，不能使用",
  bundle_not_found: "没有找到这个版本的存档",
  bundle_already_active: "正在使用这个版本",
  migrations_unreadable: "读取不到数据库的版本信息，暂时不能回退",
  tasks_running: "有任务正在执行，等它结束后再回退",
  confirmation_required: "需要二次确认",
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

export type AppBundle = {
  version: string;
  status: "compatible" | "breaking" | "shell_too_old" | "hash_mismatch" | "invalid";
  current: boolean;
  missingMigrations: string[];
};

export type AppBundleList = { currentVersion: string; shellVersion: string; bundles: AppBundle[] };

export async function listAppBundles(): Promise<AppBundleList> {
  return (await request("/app-bundles")) as AppBundleList;
}

/** 回退到旧版本的服务包：原生壳不变，数据保留。成功后重启本地服务并刷新页面。 */
export async function rollbackAppBundle(version: string): Promise<void> {
  await request("/app-bundles/rollback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ version, confirm: "ROLLBACK" }),
  });
  try {
    await invokeNative("restart_local_server");
    await initLocalApiBase();
  } catch {
    throw new Error("已选定旧版本，但重启本地服务失败，请完全退出应用后重新打开");
  }
  window.location.reload();
}
