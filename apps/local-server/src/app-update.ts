/**
 * APP 自身更新（Android）：从 GitHub Release 取最新 APK，下载到数据目录的
 * updates/ 下，交给系统安装器覆盖安装。
 *
 * 覆盖安装要求新旧 APK 使用同一把签名密钥；服务端只负责检查与下载，
 * 不会替用户安装，最终由系统安装界面确认。
 */
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { LocalApiError } from "./api-error.js";

const RELEASES_URL =
  "https://api.github.com/repos/AperturePrism/AperturePrism-AI-Review/releases?per_page=30";
const CHECK_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_APK_BYTES = 300 * 1024 * 1024;
const NOTES_MAX_CHARS = 20_000;
export const UPDATES_DIR = "updates";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface AppRelease {
  version: string;
  prerelease: boolean;
  notes: string;
  url: string | null;
  publishedAt: string | null;
  apk: { name: string; size: number; url: string; sha256: string | null } | null;
}

export interface AppUpdateCheck {
  current: string;
  latest: AppRelease | null;
  updateAvailable: boolean;
}

/** semver 比较（含预发布）：a 比 b 新返回正数。 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const clean = normalizeTag(v).replace(/\+.*$/, "");
    const dash = clean.indexOf("-");
    const core = dash === -1 ? clean : clean.slice(0, dash);
    const pre = dash === -1 ? [] : clean.slice(dash + 1).split(".");
    return { nums: core.split(".").map((n) => Number(n) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre.length === 0 || y.pre.length === 0) {
    return x.pre.length === y.pre.length ? 0 : x.pre.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (!pn && !qn && p !== q) return p > q ? 1 : -1;
  }
  return 0;
}

/** App Release 的 tag 形如 app-v1.3.0-beta.12；同时接受 v1.3.0 与 1.3.0。 */
const VERSION_TAG = /^(?:app-)?v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const normalizeTag = (tag: string) => tag.replace(/^app-/, "").replace(/^v/, "");

function isGithubDownloadUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "github.com";
  } catch {
    return false;
  }
}

/** 本地服务只内置 arm64 的 Node，因此只认 arm64（或通用）APK。 */
function pickApk(assets: unknown): AppRelease["apk"] {
  if (!Array.isArray(assets)) return null;
  const apks = assets.filter(
    (a): a is Record<string, unknown> =>
      typeof a === "object" && a !== null &&
      typeof (a as { name?: unknown }).name === "string" &&
      /\.apk$/i.test((a as { name: string }).name),
  );
  const chosen =
    apks.find((a) => /arm64/i.test(String(a.name))) ??
    apks.find((a) => /universal/i.test(String(a.name)));
  if (!chosen || !isGithubDownloadUrl(chosen.browser_download_url)) return null;
  const size = Number(chosen.size);
  if (!Number.isFinite(size) || size <= 0 || size > MAX_APK_BYTES) return null;
  // 没有 GitHub 提供的 sha256 摘要就无法校验完整性，这样的安装包不提供给安装器。
  const digest = typeof chosen.digest === "string" ? /^sha256:([0-9a-f]{64})$/i.exec(chosen.digest) : null;
  if (!digest) return null;
  return {
    name: String(chosen.name),
    size,
    url: chosen.browser_download_url,
    sha256: (digest[1] ?? "").toLowerCase(),
  };
}

/** 列出带 APK 的发布，新版本在前；预发布默认不含。 */
export async function listAppReleases(
  fetchImpl: FetchLike,
  includePrerelease: boolean,
): Promise<AppRelease[]> {
  let list: unknown;
  try {
    const response = await fetchImpl(RELEASES_URL, {
      headers: { accept: "application/vnd.github+json", "user-agent": "apertureprism-app" },
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`github ${response.status}`);
    list = await response.json();
  } catch {
    throw new LocalApiError(502, "github_unreachable");
  }
  if (!Array.isArray(list)) throw new LocalApiError(502, "github_unreachable");
  const releases: AppRelease[] = [];
  for (const item of list as Array<Record<string, unknown>>) {
    const tag = item.tag_name;
    if (typeof tag !== "string" || !VERSION_TAG.test(tag) || item.draft === true) continue;
    const prerelease = item.prerelease === true || normalizeTag(tag).includes("-");
    if (prerelease && !includePrerelease) continue;
    const apk = pickApk(item.assets);
    if (!apk) continue;
    releases.push({
      version: tag,
      prerelease,
      notes: typeof item.body === "string" ? item.body.slice(0, NOTES_MAX_CHARS) : "",
      url: typeof item.html_url === "string" ? item.html_url : null,
      publishedAt: typeof item.published_at === "string" ? item.published_at : null,
      apk,
    });
  }
  return releases.sort((a, b) => compareVersions(b.version, a.version));
}

export async function checkAppUpdate(
  fetchImpl: FetchLike,
  current: string,
  includePrerelease: boolean,
): Promise<AppUpdateCheck> {
  const releases = await listAppReleases(fetchImpl, includePrerelease);
  const latest = releases[0] ?? null;
  return {
    current,
    latest,
    updateAvailable: latest !== null && VERSION_TAG.test(current) && compareVersions(latest.version, current) > 0,
  };
}

/**
 * 下载指定版本的 APK 到 <dataDir>/updates/，返回文件绝对路径。
 * 版本必须出现在 Release 列表里，下载地址只取自 GitHub 的响应，不接受调用方给的 URL。
 */
export async function downloadAppUpdate(
  fetchImpl: FetchLike,
  dataDir: string,
  version: string,
  includePrerelease: boolean,
): Promise<{ file: string; size: number; sha256: string; version: string }> {
  if (!VERSION_TAG.test(version)) throw new LocalApiError(400, "invalid_version");
  const release = (await listAppReleases(fetchImpl, includePrerelease)).find(
    (r) => normalizeTag(r.version) === normalizeTag(version),
  );
  if (!release?.apk) throw new LocalApiError(404, "release_not_found");

  const dir = join(dataDir, UPDATES_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 只保留本次下载的安装包，旧的一并清理。
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true });
  const safeName = `AperturePrism-${normalizeTag(release.version).replace(/[^0-9A-Za-z.-]/g, "_")}.apk`;
  const target = join(dir, safeName);
  const partial = `${target}.part`;

  let response: Response;
  try {
    response = await fetchImpl(release.apk.url, {
      headers: { "user-agent": "apertureprism-app" },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch {
    throw new LocalApiError(502, "download_failed");
  }
  if (!response.ok || !response.body) throw new LocalApiError(502, "download_failed");

  const hash = createHash("sha256");
  let received = 0;
  try {
    const source = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
    source.on("data", (chunk: Buffer) => {
      received += chunk.length;
      hash.update(chunk);
      if (received > release.apk!.size) source.destroy(new Error("too_large"));
    });
    await pipeline(source, createWriteStream(partial, { mode: 0o600 }));
  } catch {
    rmSync(partial, { force: true });
    throw new LocalApiError(502, "download_failed");
  }
  const sha256 = hash.digest("hex");
  // 大小与摘要都要对得上，才允许交给安装器。
  if (received !== release.apk.size || release.apk.sha256 !== sha256) {
    rmSync(partial, { force: true });
    throw new LocalApiError(502, "download_corrupt");
  }
  renameSync(partial, target);
  if (!existsSync(target)) throw new LocalApiError(500, "download_failed");
  return { file: target, size: received, sha256, version: release.version };
}
