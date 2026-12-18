#!/usr/bin/env node
/**
 * 校验发版 tag 与应用版本一致（CI 在推送 app-v* 标签时调用）。
 *
 * 启动自更新比较的是 APP 内嵌的版本号（`__APP_VERSION__` 来自 apps/web/package.json）。
 * 如果打 tag 时忘了 bump 版本，用户装完新包启动仍会读到旧版本，于是又被提示升级到
 * 自己刚装的版本，形成循环。这里在构建前直接失败，避免产出这种安装包。
 *
 * 用法：node scripts/check-release-version.mjs app-v1.3.0-beta.13
 */
import { readFileSync } from "node:fs";

const tag = process.argv[2]?.trim() ?? "";
if (!tag.startsWith("app-v")) {
  console.error(`发版 tag 必须形如 app-v1.2.3：${tag || "（空）"}`);
  process.exit(1);
}
const expected = tag.replace(/^app-v/, "");

const read = (path) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const versions = {
  "apps/web/package.json": read("apps/web/package.json").version,
  "apps/web/src-tauri/tauri.conf.json": read("apps/web/src-tauri/tauri.conf.json").version,
};

const cargo = readFileSync(new URL("../apps/web/src-tauri/Cargo.toml", import.meta.url), "utf8");
const cargoVersion = /^version\s*=\s*"([^"]+)"/m.exec(cargo)?.[1];
if (cargoVersion) versions["apps/web/src-tauri/Cargo.toml"] = cargoVersion;

const mismatched = Object.entries(versions).filter(([, value]) => value !== expected);
if (mismatched.length > 0) {
  for (const [file, value] of mismatched) {
    console.error(`::error file=${file}::tag ${tag} 的版本是 ${expected}，但 ${file} 是 ${value}`);
  }
  process.exit(1);
}

console.log(`release ${tag} 与 ${Object.keys(versions).join(" / ")} 版本一致：${expected}`);
