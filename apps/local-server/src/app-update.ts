/**
 * APP 自身更新（Android）：从 GitHub Release 取最新 APK，下载到数据目录的
 * updates/ 下，交给系统安装器覆盖安装。
 *
 * 覆盖安装要求新旧 APK 使用同一把签名密钥；服务端只负责检查与下载，
 * 不会替用户安装，最终由系统安装界面确认。
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { LocalApiError } from "./api-error.js";

const RELEASES_URL =
  "https://api.github.com/repos/AperturePrism/AperturePrism-AI-Review/releases?per_page=30";
const CHECK_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 45 * 60_000;
/** 下载期间超过这么久没有收到新数据就放弃当前线路，换下一条。 */
const DOWNLOAD_STALL_MS = 30_000;
/** 拿到响应头后先观察一段时间，太慢的线路（例如国内直连 GitHub 资源）直接放弃。 */
const DOWNLOAD_PROBE_MS = 12_000;
const DOWNLOAD_MIN_PROBE_BYTES = 512 * 1024;
/** 大文件分块并发下载：单连接常被限速，分段多连接能明显缩短耗时。 */
const RANGE_CHUNK_BYTES = 2 * 1024 * 1024;
const RANGE_CONCURRENCY = 6;
const RANGE_CHUNK_TIMEOUT_MS = 10 * 60_000;
/** 试探各线路速度时只取前一小段，选最快的线路用于分块下载。 */
const SOURCE_PROBE_BYTES = 128 * 1024;
const SOURCE_PROBE_TIMEOUT_MS = 6_000;
const MAX_APK_BYTES = 300 * 1024 * 1024;
const NOTES_MAX_CHARS = 20_000;
export const UPDATES_DIR = "updates";

/**
 * GitHub Release 资源在国内网络经常只有几十 KB/s，甚至超时失败。
 * 这些镜像只是传输通道：下载完成后仍会校验大小与 SHA-256，内容被改会拒绝安装。
 * 按顺序尝试，直连够快时不会用到镜像。
 */
export const DOWNLOAD_MIRROR_PREFIXES = ["https://gh-proxy.com/", "https://gh-proxy.org/"];

/** 某个 GitHub 下载地址的候选线路：直连优先，后面是加速镜像。 */
export function apkDownloadSources(apkUrl: string): string[] {
  if (!isGithubDownloadUrl(apkUrl)) return [apkUrl];
  return [apkUrl, ...DOWNLOAD_MIRROR_PREFIXES.map((prefix) => `${prefix}${apkUrl}`)];
}

/**
 * 启动自更新清单（CI 在发布 tag 时生成并附到 Release）。
 *
 * 不能直接用 `releases/latest/download/latest.json`：两套发行版共用 Releases，
 * 正式版 Docker 发布通常会占用 Latest 且没有 latest.json。这里改为从 Release
 * 列表中挑出最新的正式 APP 发行版，再读取它附带的 latest.json。
 */
export const DEFAULT_MANIFEST_URL =
  "https://github.com/AperturePrism/AperturePrism-AI-Review/releases/latest/download/latest.json";
const MANIFEST_ASSET_NAME = "latest.json";
/** 只跟随正式通道；manifest 声明别的通道时视为没有可用更新。 */
const MANIFEST_CHANNEL = "stable";
const MANIFEST_TIMEOUT_MS = 10_000;
const COMMIT_MAX_CHARS = 64;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface AppRelease {
  version: string;
  prerelease: boolean;
  notes: string;
  url: string | null;
  publishedAt: string | null;
  apk: { name: string; size: number; url: string; sha256: string } | null;
}

export interface AppUpdateCheck {
  current: string;
  latest: AppRelease | null;
  updateAvailable: boolean;
}

/** 发布清单（latest.json）描述的目标版本；不含可变的渠道信息以外内容。 */
export interface AppManifest {
  version: string;
  channel: string;
  commit: string | null;
  notes: string;
  apk: { name: string; size: number | null; url: string; sha256: string };
}

export interface ManifestUpdateCheck {
  current: string;
  latest: AppManifest | null;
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

/** 发行版标题（name）缺失时退回 tag：标题是区分 APP / 网页发布的依据。 */
function releaseTitle(item: Record<string, unknown>): string {
  const name = typeof item.name === "string" ? item.name.trim() : "";
  if (name) return name;
  return typeof item.tag_name === "string" ? item.tag_name : "";
}

/** 标题含 app 的发行版属于 APP 安装包；其余都是网页/服务端发布。 */
function isAppReleaseTitle(title: string): boolean {
  return /app/i.test(title);
}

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
    // 只把标题含 app 的发行版当作 APP 更新；网页发布即使附带了安装包也不参与。
    if (!isAppReleaseTitle(releaseTitle(item))) continue;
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
  return downloadVerifiedApk(fetchImpl, dataDir, release.apk, release.version);
}

export interface DownloadProgress {
  active: boolean;
  received: number;
  /** 总字节数；服务端没给时为 null。 */
  total: number | null;
}

let downloadProgress: DownloadProgress = { active: false, received: 0, total: null };

/** 当前安装包下载进度，界面轮询它显示进度条。 */
export function getDownloadProgress(): DownloadProgress {
  return { ...downloadProgress };
}

type DownloadedApk = { received: number; sha256: string };

/** 从单条线路下载到 partial；卡住、过慢或超时都会中断并抛错，交给调用方换线路。 */
async function downloadApkFromSource(
  fetchImpl: FetchLike,
  url: string,
  partial: string,
  maxBytes: number,
  expectedSize: number | null,
): Promise<DownloadedApk> {
  const controller = new AbortController();
  let deadlineTimer: NodeJS.Timeout | undefined;
  let stallTimer: NodeJS.Timeout | undefined;
  let probeTimer: NodeJS.Timeout | undefined;
  const fail = (reason: string) => {
    if (!controller.signal.aborted) controller.abort(new Error(reason));
  };
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => fail("stalled"), DOWNLOAD_STALL_MS);
  };
  const hash = createHash("sha256");
  let received = 0;
  try {
    armStall();
    deadlineTimer = setTimeout(() => fail("timeout"), DOWNLOAD_TIMEOUT_MS);
    const response = await fetchImpl(url, {
      headers: { "user-agent": "apertureprism-app" },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) throw new Error(`http ${response.status}`);

    const headerLength = Number(response.headers.get("content-length"));
    downloadProgress = {
      active: true,
      received: 0,
      total: expectedSize ?? (Number.isFinite(headerLength) && headerLength > 0 ? headerLength : null),
    };
    probeTimer = setTimeout(() => {
      if (received < DOWNLOAD_MIN_PROBE_BYTES && (expectedSize === null || received < expectedSize)) {
        fail("too_slow");
      }
    }, DOWNLOAD_PROBE_MS);

    const source = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
    source.on("data", (chunk: Buffer) => {
      received += chunk.length;
      downloadProgress.received = received;
      hash.update(chunk);
      armStall();
      if (received > maxBytes) fail("too_large");
    });
    await pipeline(source, createWriteStream(partial, { mode: 0o600 }));
    return { received, sha256: hash.digest("hex") };
  } finally {
    clearTimeout(deadlineTimer);
    clearTimeout(stallTimer);
    clearTimeout(probeTimer);
    downloadProgress = { ...downloadProgress, active: false };
  }
}

/** 只取开头一小段，返回耗时（毫秒）；失败或太慢返回 null。 */
async function probeSourceSpeed(
  fetchImpl: FetchLike,
  url: string,
  totalSize: number,
): Promise<number | null> {
  const length = Math.min(SOURCE_PROBE_BYTES, totalSize);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SOURCE_PROBE_TIMEOUT_MS);
  const started = Date.now();
  try {
    const response = await fetchImpl(url, {
      headers: { "user-agent": "apertureprism-app", range: `bytes=0-${length - 1}` },
      signal: controller.signal,
    });
    if (response.status !== 206 || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.length < length) return null;
    return Date.now() - started;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 按实测速度给线路排序；没响应的线路放到最后作为兜底。 */
async function orderSourcesBySpeed(
  fetchImpl: FetchLike,
  sources: string[],
  totalSize: number,
): Promise<string[]> {
  const measured: Array<{ url: string; ms: number }> = [];
  for (const url of sources) {
    const ms = await probeSourceSpeed(fetchImpl, url, totalSize);
    if (ms !== null) measured.push({ url, ms });
  }
  measured.sort((a, b) => a.ms - b.ms);
  const ranked = measured.map((item) => item.url);
  return [...ranked, ...sources.filter((url) => !ranked.includes(url))];
}

/** 通过 Range 请求取回一段安装包数据，校验状态码与范围后再返回。 */
async function fetchRangeChunk(
  fetchImpl: FetchLike,
  url: string,
  start: number,
  end: number,
  expectedLength: number,
  batchSignal: AbortSignal,
  onData: (received: number) => void,
): Promise<Buffer> {
  const controller = new AbortController();
  const onBatchAbort = () => controller.abort(new Error("batch aborted"));
  if (batchSignal.aborted) controller.abort(new Error("batch aborted"));
  else batchSignal.addEventListener("abort", onBatchAbort, { once: true });
  const fail = (reason: string) => {
    if (!controller.signal.aborted) controller.abort(new Error(reason));
  };
  let deadlineTimer: NodeJS.Timeout | undefined;
  let stallTimer: NodeJS.Timeout | undefined;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => fail("stalled"), DOWNLOAD_STALL_MS);
  };
  const chunks: Buffer[] = [];
  let received = 0;
  try {
    armStall();
    deadlineTimer = setTimeout(() => fail("timeout"), RANGE_CHUNK_TIMEOUT_MS);
    const response = await fetchImpl(url, {
      headers: { "user-agent": "apertureprism-app", range: `bytes=${start}-${end}` },
      signal: controller.signal,
    });
    if (response.status !== 206 || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`http ${response.status}`);
    }
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(
      (response.headers.get("content-range") ?? "").trim(),
    );
    if (!match || Number(match[1]) !== start || Number(match[2]) !== end) {
      await response.body.cancel().catch(() => undefined);
      throw new Error("invalid content-range");
    }
    const source = Readable.fromWeb(response.body as import("node:stream/web").ReadableStream<Uint8Array>);
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > expectedLength) {
          fail("too_large");
          callback(new Error("too_large"));
          return;
        }
        chunks.push(chunk);
        onData(received);
        armStall();
        callback();
      },
    });
    await pipeline(source, sink);
    if (received !== expectedLength) throw new Error("short chunk");
    return Buffer.concat(chunks, expectedLength);
  } finally {
    clearTimeout(deadlineTimer);
    clearTimeout(stallTimer);
    batchSignal.removeEventListener("abort", onBatchAbort);
  }
}

/** 把安装包切成多段，并发从最快的线路下载并写入同一文件。 */
async function downloadApkInChunks(
  fetchImpl: FetchLike,
  sources: string[],
  partial: string,
  totalSize: number,
): Promise<void> {
  const chunkCount = Math.ceil(totalSize / RANGE_CHUNK_BYTES);
  const perChunk = new Array<number>(chunkCount).fill(0);
  const totalReceived = () => perChunk.reduce((sum, value) => sum + value, 0);
  downloadProgress = { active: true, received: 0, total: totalSize };
  writeFileSync(partial, Buffer.alloc(0));
  truncateSync(partial, totalSize);
  const fd = openSync(partial, "r+");
  const batch = new AbortController();
  let cursor = 0;
  try {
    const worker = async () => {
      for (;;) {
        if (batch.signal.aborted) throw new Error("aborted");
        const index = cursor;
        cursor += 1;
        if (index >= chunkCount) return;
        const start = index * RANGE_CHUNK_BYTES;
        const end = Math.min(totalSize, start + RANGE_CHUNK_BYTES) - 1;
        const length = end - start + 1;
        let lastError: unknown = null;
        let done = false;
        for (const url of sources) {
          if (batch.signal.aborted) break;
          perChunk[index] = 0;
          downloadProgress.received = totalReceived();
          try {
            const buffer = await fetchRangeChunk(
              fetchImpl,
              url,
              start,
              end,
              length,
              batch.signal,
              (received) => {
                perChunk[index] = received;
                downloadProgress.received = totalReceived();
              },
            );
            writeSync(fd, buffer, 0, buffer.length, start);
            perChunk[index] = length;
            downloadProgress.received = totalReceived();
            done = true;
            break;
          } catch (error) {
            lastError = error;
            perChunk[index] = 0;
            downloadProgress.received = totalReceived();
          }
        }
        if (!done) {
          batch.abort();
          throw lastError ?? new Error("chunk failed");
        }
      }
    };
    const workers = Array.from(
      { length: Math.min(RANGE_CONCURRENCY, chunkCount) },
      () => worker(),
    );
    await Promise.all(workers);
  } finally {
    closeSync(fd);
    downloadProgress = { ...downloadProgress, active: false };
  }
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

/** 下载到 updates/ 并校验大小与 SHA-256；校验不通过就丢弃，不留半成品。 */
async function downloadVerifiedApk(
  fetchImpl: FetchLike,
  dataDir: string,
  apk: { url: string; sha256: string; size: number | null },
  version: string,
): Promise<{ file: string; size: number; sha256: string; version: string }> {
  const dir = join(dataDir, UPDATES_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // 只保留本次下载的安装包，旧的一并清理。
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { force: true });
  const safeName = `AperturePrism-${normalizeTag(version).replace(/[^0-9A-Za-z.-]/g, "_")}.apk`;
  const target = join(dir, safeName);
  const partial = `${target}.part`;
  // 清单里的字节数用来提前截断异常下载；缺省时退回全局上限。
  const maxBytes = apk.size ?? MAX_APK_BYTES;

  let corrupt = false;
  let sources = apkDownloadSources(apk.url);
  // 文件够大时先分块并发下载：单连接被限速也能靠多段同时下完。
  if (apk.size !== null && apk.size >= RANGE_CHUNK_BYTES) {
    sources = await orderSourcesBySpeed(fetchImpl, sources, apk.size);
    rmSync(partial, { force: true });
    try {
      await downloadApkInChunks(fetchImpl, sources, partial, apk.size);
      if (statSync(partial).size === apk.size) {
        const sha256 = await sha256File(partial);
        if (sha256 === apk.sha256) {
          renameSync(partial, target);
          if (!existsSync(target)) throw new LocalApiError(500, "download_failed");
          return { file: target, size: apk.size, sha256, version };
        }
        corrupt = true;
      }
    } catch {
      // 分块下载不可用（例如线路不支持 Range）时退回整包单连接下载。
    }
    rmSync(partial, { force: true });
  }

  for (const url of sources) {
    rmSync(partial, { force: true });
    downloadProgress = { active: false, received: 0, total: null };
    let downloaded: DownloadedApk;
    try {
      downloaded = await downloadApkFromSource(fetchImpl, url, partial, maxBytes, apk.size);
    } catch {
      rmSync(partial, { force: true });
      continue;
    }
    const { received, sha256 } = downloaded;
    // 大小与摘要都要对得上，才允许交给安装器；镜像返回的内容不对时继续试下一条。
    if ((apk.size !== null && received !== apk.size) || apk.sha256 !== sha256) {
      rmSync(partial, { force: true });
      corrupt = true;
      continue;
    }
    renameSync(partial, target);
    if (!existsSync(target)) throw new LocalApiError(500, "download_failed");
    return { file: target, size: received, sha256, version };
  }
  throw new LocalApiError(502, corrupt ? "download_corrupt" : "download_failed");
}

/** 清单地址只接受 HTTPS，避免明文传输的清单把安装包指向被篡改的地址。 */
function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** 从下载地址取文件名；URL 里的百分号转义异常时退回空串。 */
function apkNameFromUrl(url: string): string {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
  } catch {
    return "";
  }
}

/**
 * 校验并规范化 latest.json。
 *
 * 只认正式通道，安装包必须是 HTTPS 的 GitHub 下载地址并带 SHA-256；
 * 任何一项不符合都当作「没有可用更新」，而不是让启动流程报错。
 */
export function parseAppManifest(raw: unknown): AppManifest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.channel !== "string" || item.channel !== MANIFEST_CHANNEL) return null;
  if (typeof item.version !== "string") return null;
  const version = normalizeTag(item.version);
  if (!VERSION_TAG.test(version)) return null;
  if (!isHttpsUrl(item.url) || !isGithubDownloadUrl(item.url)) return null;
  const sha256 = typeof item.sha256 === "string" ? item.sha256.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const size = typeof item.size === "number" ? item.size : Number(item.size);
  if (item.size !== undefined && (!Number.isFinite(size) || size <= 0 || size > MAX_APK_BYTES)) {
    return null;
  }
  // 清单给了文件名就必须是 .apk；没给时从下载地址推导。
  if (item.name !== undefined && (typeof item.name !== "string" || !/\.apk$/i.test(item.name))) {
    return null;
  }
  const name = typeof item.name === "string" ? item.name : apkNameFromUrl(item.url);
  if (!/\.apk$/i.test(name)) return null;
  return {
    version,
    channel: MANIFEST_CHANNEL,
    commit:
      typeof item.commit === "string" && item.commit.trim()
        ? item.commit.trim().slice(0, COMMIT_MAX_CHARS)
        : null,
    notes: typeof item.notes === "string" ? item.notes.slice(0, NOTES_MAX_CHARS) : "",
    apk: {
      name,
      size: item.size === undefined ? null : size,
      url: item.url,
      sha256,
    },
  };
}

/**
 * 从 Release 列表里找出最新正式 APP 发行版附带的 latest.json 地址。
 * Docker 正式版也可能成为仓库的 Latest，不能依赖 releases/latest。
 */
async function resolveLatestAppManifestUrl(fetchImpl: FetchLike): Promise<string | null> {
  const response = await fetchImpl(RELEASES_URL, {
    headers: { accept: "application/vnd.github+json", "user-agent": "apertureprism-app" },
    signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`github ${response.status}`);
  const list: unknown = await response.json();
  if (!Array.isArray(list)) throw new Error("invalid release list");
  const candidates: Array<{ version: string; url: string }> = [];
  for (const item of list as Array<Record<string, unknown>>) {
    const tag = item.tag_name;
    if (typeof tag !== "string" || !VERSION_TAG.test(tag)) continue;
    if (item.draft === true || item.prerelease === true) continue;
    const version = normalizeTag(tag);
    if (version.includes("-")) continue;
    if (!isAppReleaseTitle(releaseTitle(item))) continue;
    const assets = Array.isArray(item.assets) ? item.assets : [];
    const asset = assets.find(
      (a): a is Record<string, unknown> =>
        typeof a === "object" && a !== null && (a as { name?: unknown }).name === MANIFEST_ASSET_NAME,
    );
    const url = asset?.browser_download_url;
    if (!isGithubDownloadUrl(url)) continue;
    candidates.push({ version, url });
  }
  candidates.sort((a, b) => compareVersions(b.version, a.version));
  return candidates[0]?.url ?? null;
}

/** 读取 latest.json；404 表示还没发布过清单，按「没有更新」处理。 */
export async function fetchAppManifest(
  fetchImpl: FetchLike,
  manifestUrl: string,
): Promise<AppManifest | null> {
  if (!isHttpsUrl(manifestUrl)) throw new LocalApiError(400, "invalid_manifest_url");
  let url = manifestUrl;
  if (manifestUrl === DEFAULT_MANIFEST_URL) {
    try {
      const resolved = await resolveLatestAppManifestUrl(fetchImpl);
      if (!resolved) return null;
      url = resolved;
    } catch {
      throw new LocalApiError(502, "manifest_unreachable");
    }
  }

  // 默认清单来自 GitHub Release，直连太慢时同样尝试镜像；自定义地址只走原地址。
  const sources = manifestUrl === DEFAULT_MANIFEST_URL ? apkDownloadSources(url) : [url];
  let body: unknown;
  let sawNotFound = false;
  for (const source of sources) {
    let response: Response;
    try {
      response = await fetchImpl(source, {
        headers: { accept: "application/json", "user-agent": "apertureprism-app" },
        signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
      });
    } catch {
      continue;
    }
    if (response.status === 404) {
      sawNotFound = true;
      continue;
    }
    if (!response.ok) continue;
    try {
      body = await response.json();
      break;
    } catch {
      // 镜像返回了坏内容，继续试下一条
    }
  }
  if (body === undefined) {
    if (sawNotFound) return null;
    throw new LocalApiError(502, "manifest_unreachable");
  }
  return parseAppManifest(body);
}

/** 启动时按发布清单检查更新：只比较版本，不依赖 GitHub API 的列表。 */
export async function checkManifestUpdate(
  fetchImpl: FetchLike,
  manifestUrl: string,
  current: string,
): Promise<ManifestUpdateCheck> {
  const manifest = await fetchAppManifest(fetchImpl, manifestUrl);
  return {
    current,
    latest: manifest,
    updateAvailable:
      manifest !== null &&
      VERSION_TAG.test(current) &&
      compareVersions(manifest.version, current) > 0,
  };
}

/**
 * 下载清单指定的版本。只接受清单里声明的版本号，下载地址也来自清单响应，
 * 不接受调用方给的 URL；大小与摘要必须通过校验才会交给安装器。
 */
export async function downloadManifestUpdate(
  fetchImpl: FetchLike,
  dataDir: string,
  version: string,
  manifestUrl: string,
): Promise<{ file: string; size: number; sha256: string; version: string }> {
  if (!VERSION_TAG.test(version)) throw new LocalApiError(400, "invalid_version");
  const manifest = await fetchAppManifest(fetchImpl, manifestUrl);
  if (!manifest || manifest.version !== normalizeTag(version)) {
    throw new LocalApiError(404, "release_not_found");
  }
  return downloadVerifiedApk(fetchImpl, dataDir, manifest.apk, manifest.version);
}
