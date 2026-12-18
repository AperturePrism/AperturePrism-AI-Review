#!/usr/bin/env node
/**
 * 生成 APP 启动自更新清单 latest.json（CI 在推送 app-v* 标签时调用）。
 *
 * 清单只描述「当前正式版本 + 一个带 sha256 的安装包」：APP 启动时读取它，
 * 比较版本后下载并校验摘要，再交给系统安装器覆盖安装。
 * 用环境变量传参，避免把逻辑写成 workflow 里的内联脚本（shellcheck 会误报引号问题）。
 *
 * 环境变量：
 * - APK_PATH  待发布的 APK 路径（必填）
 * - VERSION   版本号，如 1.3.0-beta.13（必填，不带 app-v 前缀）
 * - URL       安装包下载地址（必填，https 的 GitHub Release 地址）
 * - OUTPUT    输出路径，默认 latest.json
 * - COMMIT    git 提交（可选，便于排查是哪个提交打的包）
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const apkPath = process.env.APK_PATH?.trim() ?? "";
const version = process.env.VERSION?.trim() ?? "";
const url = process.env.URL?.trim() ?? "";
const output = process.env.OUTPUT?.trim() || "latest.json";

if (!apkPath || !version || !url) {
  console.error("APK_PATH / VERSION / URL 都必须提供");
  process.exit(1);
}
if (!/^https:\/\/github\.com\/.+\.apk$/i.test(url)) {
  // APP 只会接受 https 的 GitHub 下载地址，清单里出现别的地址等于不可用。
  console.error(`安装包地址必须是 https 的 GitHub 下载地址：${url}`);
  process.exit(1);
}

const apk = readFileSync(apkPath);
const manifest = {
  version,
  commit: process.env.COMMIT?.trim() || null,
  channel: "stable",
  url,
  name: basename(apkPath),
  size: statSync(apkPath).size,
  sha256: createHash("sha256").update(apk).digest("hex"),
};

writeFileSync(resolve(output), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify(manifest));
