/**
 * APP 自身更新（Android）：检查 GitHub 发布、下载 APK、交给系统安装器覆盖安装。
 * 只在 Android APP 的本地模式可用。
 */
import { authHeaders, notifyUnauthorized } from "../auth";
import { getLocalApiBase, initLocalApiBase, invokeNative } from "../api-base";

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
  manifest_unreachable: "暂时拿不到版本清单，请稍后再试",
  invalid_manifest_url: "版本清单地址无效",
  release_not_found: "没有找到这个版本的安装包",
  "updates directory is missing": "安装包目录不存在，请重新下载",
  "apk file is missing": "下载的安装包已丢失，请重新下载",
  "apk file is outside the updates directory": "安装包位置异常，请重新下载",
  download_failed: "下载失败：网络较慢或连接中断，请切换网络后重试",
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

export type DownloadProgress = { active: boolean; received: number; total: number | null };

/**
 * 请求进行期间每隔一会儿读一次下载进度，交给 `onProgress` 显示进度条。
 * 读不到进度不影响下载本身，直接忽略。
 */
async function withDownloadProgress<T>(
  run: () => Promise<T>,
  onProgress: ((progress: DownloadProgress) => void) | undefined,
  progressUrl: string,
): Promise<T> {
  if (!onProgress) return run();
  let stopped = false;
  const poll = async () => {
    while (!stopped) {
      try {
        onProgress((await request(progressUrl)) as DownloadProgress);
      } catch {
        // 进度只是辅助信息
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  };
  void poll();
  try {
    return await run();
  } finally {
    stopped = true;
  }
}

/** 下载并唤起系统安装界面；安装由用户在系统界面确认。 */
export async function downloadAndInstall(
  version: string,
  includePrerelease: boolean,
  onProgress?: (progress: DownloadProgress) => void,
): Promise<void> {
  const { file } = await withDownloadProgress(
    async () =>
      (await request("/app-update/download", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version, prerelease: includePrerelease }),
      })) as { file: string },
    onProgress,
    "/app-update/progress",
  );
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

/** 发布清单（latest.json）描述的目标版本；安装包信息已由后端校验过。 */
export type AppManifest = {
  version: string;
  channel: string;
  commit: string | null;
  notes: string;
  apk: { name: string; size: number | null; url: string; sha256: string } | null;
};

export type ManifestUpdateCheck = {
  current: string;
  latest: AppManifest | null;
  updateAvailable: boolean;
};

/**
 * 启动自更新只与本机内嵌服务有关：用户在「服务器地址」页填了自建服务器，
 * 或者还没登录时，也要显式走本地回环地址，不能依赖同源相对路径。
 */
function localUrl(path: string): string {
  const base = getLocalApiBase();
  return base ? `${base}${path}` : path;
}

/**
 * 读取发布清单并比较版本（启动时、填写服务器之前调用）。
 * 后端只认 stable 通道、HTTPS 的 GitHub 下载地址和带 sha256 的安装包。
 */
export async function checkManifestUpdate(current: string): Promise<ManifestUpdateCheck> {
  const query = new URLSearchParams({ current });
  return (await request(localUrl(`/app-update/manifest?${query.toString()}`))) as ManifestUpdateCheck;
}

/** 下载清单里的安装包（后端校验 sha256）并唤起系统安装界面。 */
export async function installManifestUpdate(
  version: string,
  onProgress?: (progress: DownloadProgress) => void,
): Promise<void> {
  const { file } = await withDownloadProgress(
    async () =>
      (await request(localUrl("/app-update/manifest/download"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ version }),
      })) as { file: string },
    onProgress,
    localUrl("/app-update/progress"),
  );
  try {
    await invokeNative("android_install_apk", { file });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    throw new Error(REASONS[raw] ?? "无法打开系统安装界面");
  }
}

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
