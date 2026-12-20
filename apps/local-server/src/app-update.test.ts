import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  apkDownloadSources,
  checkAppUpdate,
  checkManifestUpdate,
  compareVersions,
  DOWNLOAD_MIRROR_PREFIXES,
  downloadAppUpdate,
  downloadManifestUpdate,
  getDownloadProgress,
  parseAppManifest,
  type FetchLike,
} from "./app-update.js";

const APK = Buffer.from("fake-apk-bytes");
const SHA = createHash("sha256").update(APK).digest("hex");
const APK_URL = "https://github.com/AperturePrism/AperturePrism-AI-Review/releases/download/v1.4.0/app-arm64-debug.apk";

function release(tag: string, assets: unknown[], extra: Record<string, unknown> = {}) {
  // APP 更新只认标题含 app 的发行版；默认标题与 CI 的 app-v* 发布保持一致。
  return { tag_name: tag, name: `APP ${tag}`, body: `notes ${tag}`, html_url: `https://example.test/${tag}`, published_at: "2026-12-01T00:00:00Z", assets, ...extra };
}
const arm64 = (url = APK_URL, overrides: Record<string, unknown> = {}) => ({
  name: "app-arm64-debug.apk", size: APK.length, browser_download_url: url, digest: `sha256:${SHA}`, ...overrides,
});

function fakeFetch(releases: unknown[], apkBody: Buffer = APK): FetchLike {
  return async (input) => {
    if (input.startsWith("https://api.github.com/")) return Response.json(releases);
    if (input === APK_URL) return new Response(new Uint8Array(apkBody));
    throw new Error(`unexpected ${input}`);
  };
}

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "aprism-appupdate-")); dirs.push(d); return d; };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe("compareVersions", () => {
  it.each([
    ["v1.4.0", "v1.3.9", 1], ["1.3.0", "1.3.0-beta.12", 1], ["v1.3.0-beta.10", "v1.3.0-beta.9", 1],
    ["v1.3.0-beta.1", "v1.3.0-rc.1", -1], ["v1.3.0", "1.3.0", 0],
  ])("%s vs %s", (a, b, sign) => expect(Math.sign(compareVersions(a, b))).toBe(sign));
});

describe("checkAppUpdate", () => {
  const list = [release("v1.3.0", [arm64()]), release("app-v1.4.0", [arm64()]), release("v1.5.0-beta.1", [arm64()], { prerelease: true }), release("v1.6.0", [])];

  it("offers the newest stable release that ships an APK", async () => {
    const result = await checkAppUpdate(fakeFetch(list), "1.3.0", false);
    expect(result.latest?.version).toBe("app-v1.4.0");
    expect(result.updateAvailable).toBe(true);
    expect(result.latest?.apk?.sha256).toBe(SHA);
  });
  it("does not offer an APK without a sha256 digest", async () => {
    const result = await checkAppUpdate(fakeFetch([release("v1.4.0", [arm64(APK_URL, { digest: undefined })])]), "1.3.0", false);
    expect(result.latest).toBeNull();
  });
  it("finds beta releases published as app-v tags", async () => {
    const real = [release("app-v1.3.0-beta.12", [arm64()], { prerelease: true }), release("app-v1.3.0-beta.13", [arm64()], { prerelease: true })];
    const result = await checkAppUpdate(fakeFetch(real), "1.3.0-beta.12", true);
    expect(result.latest?.version).toBe("app-v1.3.0-beta.13");
    expect(result.updateAvailable).toBe(true);
    expect((await checkAppUpdate(fakeFetch(real), "1.3.0-beta.12", false)).latest).toBeNull();
  });
  it("includes prereleases only on request", async () => {
    expect((await checkAppUpdate(fakeFetch(list), "1.4.0", true)).latest?.version).toBe("v1.5.0-beta.1");
    expect((await checkAppUpdate(fakeFetch(list), "1.4.0", false)).updateAvailable).toBe(false);
  });
  it("only treats releases whose title contains app as APP updates", async () => {
    const mixed = [
      release("v1.9.0", [arm64()], { name: "v1.9.0" }),
      release("v1.8.0", [arm64()], { name: "AperturePrism APP v1.8.0" }),
    ];
    const result = await checkAppUpdate(fakeFetch(mixed), "1.3.0", false);
    expect(result.latest?.version).toBe("v1.8.0");
  });
  it("falls back to the tag when a release has no title", async () => {
    const untitled = [release("app-v1.9.0", [arm64()], { name: null })];
    expect((await checkAppUpdate(fakeFetch(untitled), "1.3.0", false)).latest?.version).toBe("app-v1.9.0");
    const web = [release("v1.9.0", [arm64()], { name: null })];
    expect((await checkAppUpdate(fakeFetch(web), "1.3.0", false)).latest).toBeNull();
  });
  it("ignores APKs hosted outside github.com", async () => {
    const bad = [release("v9.0.0", [arm64("https://evil.test/a.apk")])];
    expect((await checkAppUpdate(fakeFetch(bad), "1.0.0", false)).latest).toBeNull();
  });
  it("reports github_unreachable", async () => {
    const down: FetchLike = async () => { throw new Error("offline"); };
    await expect(checkAppUpdate(down, "1.0.0", false)).rejects.toMatchObject({ reason: "github_unreachable" });
  });
});

describe("downloadAppUpdate", () => {
  const list = [release("app-v1.4.0", [arm64()])];

  it("downloads from an app-v tag, verifies and keeps only the new package", async () => {
    const dir = tmp();
    mkdirSync(join(dir, "updates"));
    writeFileSync(join(dir, "updates", "old.apk"), "old");
    const result = await downloadAppUpdate(fakeFetch(list), dir, "app-v1.4.0", false);
    expect(readFileSync(result.file)).toEqual(APK);
    expect(result.sha256).toBe(SHA);
    expect(readdirSync(join(dir, "updates"))).toEqual(["AperturePrism-1.4.0.apk"]);
    expect(getDownloadProgress()).toMatchObject({ active: false, received: APK.length });
  });
  it("rejects a corrupt download and leaves nothing behind", async () => {
    const dir = tmp();
    await expect(downloadAppUpdate(fakeFetch(list, Buffer.from("tampered-bytes")), dir, "v1.4.0", false))
      .rejects.toMatchObject({ reason: "download_corrupt" });
    expect(readdirSync(join(dir, "updates"))).toEqual([]);
  });
  it("rejects unknown versions and malformed version strings", async () => {
    const dir = tmp();
    await expect(downloadAppUpdate(fakeFetch(list), dir, "v9.9.9", false)).rejects.toMatchObject({ reason: "release_not_found" });
    await expect(downloadAppUpdate(fakeFetch(list), dir, "../../etc", false)).rejects.toMatchObject({ reason: "invalid_version" });
    expect(existsSync(join(dir, "updates"))).toBe(false);
  });
  it("downloads large APKs in parallel range chunks and verifies the result", async () => {
    const big = Buffer.alloc(5 * 1024 * 1024 + 123);
    for (let i = 0; i < big.length; i += 4096) big.writeUInt32LE(i, i);
    const bigSha = createHash("sha256").update(big).digest("hex");
    const bigList = [release("app-v2.0.0", [arm64(APK_URL, { size: big.length, digest: `sha256:${bigSha}` })])];
    const ranges: string[] = [];
    const ranged: FetchLike = async (input, init) => {
      if (input.startsWith("https://api.github.com/")) return Response.json(bigList);
      if (input === APK_URL) {
        const range = new Headers(init?.headers).get("range");
        if (!range) return new Response(new Uint8Array(big));
        ranges.push(range);
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!match) throw new Error(`bad range ${range}`);
        const start = Number(match[1]);
        const end = Number(match[2]);
        const slice = big.subarray(start, end + 1);
        return new Response(new Uint8Array(slice), {
          status: 206,
          headers: {
            "content-range": `bytes ${start}-${end}/${big.length}`,
            "content-length": String(slice.length),
          },
        });
      }
      throw new Error(`unexpected ${input}`);
    };
    const dir = tmp();
    const result = await downloadAppUpdate(ranged, dir, "app-v2.0.0", false);
    expect(result.sha256).toBe(bigSha);
    expect(readFileSync(result.file).equals(big)).toBe(true);
    expect(ranges.length).toBeGreaterThanOrEqual(Math.ceil(big.length / (2 * 1024 * 1024)));
    expect(getDownloadProgress()).toMatchObject({ active: false, received: big.length });
  });
  it("only adds mirror sources for GitHub release downloads", () => {
    const sources = apkDownloadSources(APK_URL);
    expect(sources[0]).toBe(APK_URL);
    expect(sources).toEqual([APK_URL, ...DOWNLOAD_MIRROR_PREFIXES.map((prefix) => `${prefix}${APK_URL}`)]);
    expect(apkDownloadSources("https://evil.test/a.apk")).toEqual(["https://evil.test/a.apk"]);
  });
  it("falls back to a mirror when direct GitHub download fails", async () => {
    const dir = tmp();
    const mirror = `${DOWNLOAD_MIRROR_PREFIXES[0]}${APK_URL}`;
    const mixed: FetchLike = async (input) => {
      if (input.startsWith("https://api.github.com/")) return Response.json(list);
      if (input === APK_URL) throw new Error("connect timeout");
      if (input === mirror) return new Response(new Uint8Array(APK));
      throw new Error(`unexpected ${input}`);
    };
    const result = await downloadAppUpdate(mixed, dir, "app-v1.4.0", false);
    expect(readFileSync(result.file)).toEqual(APK);
    expect(result.sha256).toBe(SHA);
  });
});

const MANIFEST_URL = "https://github.com/AperturePrism/AperturePrism-AI-Review/releases/latest/download/latest.json";
const MANIFEST_ASSET_URL =
  "https://github.com/AperturePrism/AperturePrism-AI-Review/releases/download/app-v1.4.0/latest.json";

const manifest = (overrides: Record<string, unknown> = {}) => ({
  version: "1.4.0",
  commit: "abc1234",
  channel: "stable",
  url: APK_URL,
  name: "app-arm64-debug.apk",
  size: APK.length,
  sha256: SHA,
  ...overrides,
});

function manifestFetch(body: unknown, apkBody: Buffer = APK): FetchLike {
  const releases = [
    // Docker 正式版可能占用仓库 Latest 且没有 latest.json，不能被当成 APP 清单
    release("v1.9.0", [], { name: "v1.9.0 · Docker 部署版" }),
    release("app-v1.4.0", [{ name: "latest.json", browser_download_url: MANIFEST_ASSET_URL }]),
  ];
  return async (input) => {
    if (input.startsWith("https://api.github.com/")) return Response.json(releases);
    if (input === MANIFEST_ASSET_URL) return Response.json(body);
    if (input === APK_URL) return new Response(new Uint8Array(apkBody));
    throw new Error(`unexpected ${input}`);
  };
}

describe("parseAppManifest", () => {
  it("accepts a stable manifest with https github url and sha256", () => {
    const parsed = parseAppManifest(manifest());
    expect(parsed?.version).toBe("1.4.0");
    expect(parsed?.apk.sha256).toBe(SHA);
    expect(parsed?.commit).toBe("abc1234");
  });
  it.each([
    ["non-stable channel", { channel: "beta" }],
    ["missing sha256", { sha256: "" }],
    ["http url", { url: APK_URL.replace("https://", "http://") }],
    ["non-github url", { url: "https://evil.test/app.apk" }],
    ["invalid version", { version: "latest" }],
    ["oversized apk", { size: 400 * 1024 * 1024 }],
    ["non-apk name", { name: "app.zip" }],
  ])("rejects %s", (_label, overrides) => {
    expect(parseAppManifest(manifest(overrides))).toBeNull();
  });
});

describe("checkManifestUpdate", () => {
  it("offers a newer manifest version and compares prereleases", async () => {
    const result = await checkManifestUpdate(manifestFetch(manifest()), MANIFEST_URL, "1.3.0-beta.12");
    expect(result.latest?.version).toBe("1.4.0");
    expect(result.updateAvailable).toBe(true);
    const same = await checkManifestUpdate(manifestFetch(manifest()), MANIFEST_URL, "app-v1.4.0");
    expect(same.updateAvailable).toBe(false);
  });
  it("treats a missing manifest (404) as no update", async () => {
    const noAppRelease: FetchLike = async (input) => {
      if (input.startsWith("https://api.github.com/")) return Response.json([]);
      return new Response("", { status: 404 });
    };
    const result = await checkManifestUpdate(noAppRelease, MANIFEST_URL, "1.3.0");
    expect(result.latest).toBeNull();
    expect(result.updateAvailable).toBe(false);
    const custom: FetchLike = async () => new Response("", { status: 404 });
    expect((await checkManifestUpdate(custom, "https://example.test/latest.json", "1.3.0")).latest).toBeNull();
  });
  it("reports manifest_unreachable without trusting a broken manifest", async () => {
    const down: FetchLike = async () => { throw new Error("offline"); };
    await expect(checkManifestUpdate(down, MANIFEST_URL, "1.3.0")).rejects.toMatchObject({ reason: "manifest_unreachable" });
    expect((await checkManifestUpdate(manifestFetch({ version: "9.9.9" }), MANIFEST_URL, "1.3.0")).latest).toBeNull();
  });
  it("refuses a non-https manifest url", async () => {
    await expect(checkManifestUpdate(manifestFetch(manifest()), MANIFEST_URL.replace("https://", "http://"), "1.3.0"))
      .rejects.toMatchObject({ reason: "invalid_manifest_url" });
  });
});

describe("downloadManifestUpdate", () => {
  it("downloads, verifies sha256, and keeps only the new package", async () => {
    const dir = tmp();
    mkdirSync(join(dir, "updates"));
    writeFileSync(join(dir, "updates", "old.apk"), "old");
    const result = await downloadManifestUpdate(manifestFetch(manifest()), dir, "1.4.0", MANIFEST_URL);
    expect(readFileSync(result.file)).toEqual(APK);
    expect(result.sha256).toBe(SHA);
    expect(readdirSync(join(dir, "updates"))).toEqual(["AperturePrism-1.4.0.apk"]);
  });
  it("rejects tampered bytes and unknown versions", async () => {
    const dir = tmp();
    await expect(downloadManifestUpdate(manifestFetch(manifest(), Buffer.from("tampered")), dir, "1.4.0", MANIFEST_URL))
      .rejects.toMatchObject({ reason: "download_corrupt" });
    expect(readdirSync(join(dir, "updates"))).toEqual([]);
    await expect(downloadManifestUpdate(manifestFetch(manifest()), dir, "9.9.9", MANIFEST_URL))
      .rejects.toMatchObject({ reason: "release_not_found" });
    await expect(downloadManifestUpdate(manifestFetch(manifest()), dir, "../x", MANIFEST_URL))
      .rejects.toMatchObject({ reason: "invalid_version" });
  });
});
