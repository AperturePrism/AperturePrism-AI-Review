#!/usr/bin/env node
/**
 * 发布一键脚本（两套发行版 Tag，互不混用）：
 *
 *   Docker / 网页部署版 —— tag 前缀 `v`，由 docker-publish.yml 构建 8 个镜像并自动建 Release：
 *     node scripts/release-bump.mjs 1.3.0            # 正式版 v1.3.0 → 发布后成为 Latest
 *     node scripts/release-bump.mjs 1.3.1-beta.1     # 预发布 v1.3.1-beta.1（不占 Latest）
 *     node scripts/release-bump.mjs patch            # 1.2.17 -> 1.2.18
 *
 *   APP 安装包版（macOS / Windows / Android）—— tag 前缀 `app-v`，由 tauri-app.yml 构建：
 *     node scripts/release-bump.mjs --app 1.3.0-beta.13   # app-v1.3.0-beta.13（草稿 Release，人工发布）
 *     node scripts/release-bump.mjs --app 1.3.0           # app-v1.3.0（正式，会上传 latest.json 清单）
 *
 * 步骤：读根 package.json 当前版本 → 计算新版本 → 重写 workspace package.json / lock /
 * Tauri 配置（tauri.conf.json、Cargo.toml、Cargo.lock、Windows 版本号）/ 本地服务版本 →
 * 重建内置 local-server → git add + commit + tag。
 * push 由调用方执行：git push origin main && git push origin <tag>
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function bump(version, part) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(version);
  const [major, minor, patch] = m ? m.slice(1, 4).map(Number) : [0, 0, 0];
  if (part === "patch") return `${major}.${minor}.${patch + 1}`;
  if (part === "minor") return `${major}.${minor + 1}.0`;
  if (part === "major") return `${major + 1}.0.0`;
  // 允许预发布后缀（如 1.3.0-beta.13），便于灰度版本直接指定。
  if (/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(part)) return part;
  throw new Error(`无效的版本参数：${part}（可用 patch/minor/major 或 x.y.z[-prerelease]）`);
}

/** Windows 安装器（MSI/NSIS）的版本号只接受数字段：1.3.0-beta.12 → 1.3.0-12，1.3.0 → 1.3.0。 */
function windowsVersion(version) {
  const m = /^(\d+\.\d+\.\d+)(?:-[A-Za-z]+\.(\d+))?$/.exec(version);
  if (!m) throw new Error(`无法换算 Windows 版本号：${version}`);
  return m[2] ? `${m[1]}-${m[2]}` : m[1];
}

/** 跳过 node_modules / archive / dist 的 package.json 收集器。 */
function collectPackageJsons(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      continue; // 符号链接悬空等情形直接忽略。
    }
    if (!stat.isDirectory()) {
      if (name === "package.json") out.push(full);
      continue;
    }
    if (["node_modules", "archive", "dist", ".git"].includes(name)) continue;
    collectPackageJsons(full, out);
  }
  return out;
}

/** 文本文件里做精确替换，替换不到直接报错，避免版本号漏改。 */
function replaceIn(file, from, to) {
  const full = join(root, file);
  const raw = readFileSync(full, "utf8");
  if (!raw.includes(from)) throw new Error(`${file} 中找不到需要替换的内容：${from}`);
  writeFileSync(full, raw.split(from).join(to));
}

const args = process.argv.slice(2);
const isApp = args.includes("--app");
const arg = args.find((a) => !a.startsWith("--"));
if (!arg) {
  console.error("用法: node scripts/release-bump.mjs [--app] <patch|minor|major|x.y.z[-prerelease]>");
  console.error("  --app 打 APP 版 tag（app-v<版本>），不加则打 Docker/网页部署版 tag（v<版本>）");
  process.exit(1);
}

const rootPkgPath = join(root, "package.json");
const current = JSON.parse(readFileSync(rootPkgPath, "utf8")).version;
const next = bump(current, arg);
const line = isApp ? "APP 版" : "Docker/网页部署版";
const tag = `${isApp ? "app-v" : "v"}${next}`;
console.log(`${line}：${current} -> ${next}，tag ${tag}`);

// 先确认 tag 未被占用，避免改完版本才发现撞名。
if (execFileSync("git", ["tag", "-l", tag], { cwd: root, encoding: "utf8" }).trim()) {
  console.error(`tag ${tag} 已存在，放弃发布`);
  process.exit(1);
}

// 1) 全部 workspace package.json：自身版本与对内依赖引用一并替换。
const pkgFiles = collectPackageJsons(root);
for (const file of pkgFiles) {
  const raw = readFileSync(file, "utf8");
  const updated = raw.split(`"${current}"`).join(`"${next}"`);
  if (updated !== raw) writeFileSync(file, updated);
}
console.log(`已更新 ${pkgFiles.length} 个 package.json`);

// 2) Tauri / 本地服务版本（两套发行版共用同一份应用版本号，保证 tag 校验与内嵌版本一致）。
replaceIn("apps/web/src-tauri/tauri.conf.json", `"version": "${current}"`, `"version": "${next}"`);
replaceIn("apps/web/src-tauri/tauri.windows.conf.json", `"version": "${windowsVersion(current)}"`, `"version": "${windowsVersion(next)}"`);
replaceIn("apps/web/src-tauri/Cargo.toml", `version = "${current}"`, `version = "${next}"`);
replaceIn("apps/web/src-tauri/Cargo.lock", `name = "apertureprism"\nversion = "${current}"`, `name = "apertureprism"\nversion = "${next}"`);
replaceIn("apps/local-server/src/version.ts", `LOCAL_SERVER_VERSION = "${current}"`, `LOCAL_SERVER_VERSION = "${next}"`);
console.log("已同步 tauri.conf.json / Cargo.toml / Cargo.lock / 本地服务版本");

// 3) lock 同步 + 校准（--package-lock-only 不装依赖，快且不会触发 postinstall）。
// Windows 下 npm 是 npm.cmd，直接 spawn 会 ENOENT；shell:true 兼容两平台。
execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
});

// 4) 重建内置 local-server 产物（版本号随之上报）。
if (existsSync(join(root, "scripts/build-local-server.mjs"))) {
  execFileSync(process.execPath, ["scripts/build-local-server.mjs"], { cwd: root, stdio: "inherit" });
}

// 5) 提交 + 打 tag。用户的全局 commit.gpgsign=true 在无签名环境会失败，这里显式关掉。
const git = (...gitArgs) => execFileSync("git", gitArgs, { cwd: root, encoding: "utf8" });
git("-c", "commit.gpgsign=false", "add", "-A");
git("-c", "commit.gpgsign=false", "commit", "-m", `chore(release): v${next}`);
git("tag", tag);
console.log(`完成：本地 commit + tag ${tag} 已就绪`);
if (isApp) {
  console.log(`下一步: git push origin main && git push origin ${tag}，等待 Tauri App 工作流产出草稿 Release 后写说明并发布`);
} else {
  console.log(`下一步: git push origin main && git push origin ${tag}，等待 Docker CI/CD 构建镜像并创建 Release`);
}