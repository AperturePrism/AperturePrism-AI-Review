#!/usr/bin/env node
/**
 * PR-0 spike：把 CI 产出的 Node（Android arm64）装进 Tauri Android 工程。
 *
 * 用法：
 *   node scripts/android-spike.mjs [node产物目录]
 * 默认从 apps/web/src-tauri/binaries/android-arm64 读取：
 *   - node            （CI artifact 里的可执行文件）
 *   - libc++_shared.so（可选；NDK 运行时）
 *
 * 做的事情：
 *   1. 复制到 gen/android/app/src/main/jniLibs/arm64-v8a/libnode.so；
 *   2. 打开 legacy jniLibs 打包，确保 APK 安装时把 .so 解压到 nativeLibraryDir
 *      （Android 10+ 只允许从这里执行二进制）；
 *   3. 给 application 补 android:extractNativeLibs="true"。
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const repoRoot = path.resolve(import.meta.dirname, "..");
const srcDir =
  process.argv[2] ??
  path.join(repoRoot, "apps", "web", "src-tauri", "binaries", "android-arm64");
const genAndroid = path.join(
  repoRoot,
  "apps",
  "web",
  "src-tauri",
  "gen",
  "android",
);

if (!fs.existsSync(genAndroid)) {
  console.error(`[android-spike] 缺少 Android 工程：${genAndroid}`);
  console.error(
    "[android-spike] 请先在 apps/web 执行: npx tauri android init --ci",
  );
  process.exit(1);
}

const nodeSrc = path.join(srcDir, "node");
if (!fs.existsSync(nodeSrc)) {
  console.error(`[android-spike] 找不到 Node 产物：${nodeSrc}`);
  process.exit(1);
}

const jniDir = path.join(
  genAndroid,
  "app",
  "src",
  "main",
  "jniLibs",
  "arm64-v8a",
);
fs.mkdirSync(jniDir, { recursive: true });
fs.copyFileSync(nodeSrc, path.join(jniDir, "libnode.so"));
console.log(`[android-spike] libnode.so <- ${nodeSrc}`);

const libcxx = path.join(srcDir, "libc++_shared.so");
if (fs.existsSync(libcxx)) {
  fs.copyFileSync(libcxx, path.join(jniDir, "libc++_shared.so"));
  console.log(`[android-spike] libc++_shared.so <- ${libcxx}`);
}

const gradlePath = path.join(genAndroid, "app", "build.gradle.kts");
let gradle = fs.readFileSync(gradlePath, "utf8");
if (!gradle.includes("useLegacyPackaging = true")) {
  gradle += `
// PR-0 spike：libnode.so 是可执行文件，必须解压到 nativeLibraryDir 才能启动。
android {
    packaging {
        jniLibs {
            useLegacyPackaging = true
            keepDebugSymbols.add("**/libnode.so")
            keepDebugSymbols.add("**/libc++_shared.so")
        }
    }
}
`;
  fs.writeFileSync(gradlePath, gradle);
  console.log("[android-spike] build.gradle.kts: useLegacyPackaging=true");
}

const manifestPath = path.join(
  genAndroid,
  "app",
  "src",
  "main",
  "AndroidManifest.xml",
);
let manifest = fs.readFileSync(manifestPath, "utf8");
let manifestChanged = false;
if (!manifest.includes("extractNativeLibs")) {
  manifest = manifest.replace(
    "<application",
    '<application\n        android:extractNativeLibs="true"',
  );
  manifestChanged = true;
  console.log("[android-spike] AndroidManifest.xml: extractNativeLibs=true");
}
// APP 只通过 http://127.0.0.1 / http://localhost 访问内嵌服务，其它明文流量
// 一律禁止。用 network-security-config 精确放行回环，而不是全局
// usesCleartextTraffic=true。
const xmlDir = path.join(genAndroid, "app", "src", "main", "res", "xml");
fs.mkdirSync(xmlDir, { recursive: true });
const nscPath = path.join(xmlDir, "network_security_config.xml");
fs.writeFileSync(
  nscPath,
  `<?xml version="1.0" encoding="utf-8"?>
<network-security-config>
    <base-config cleartextTrafficPermitted="false" />
    <domain-config cleartextTrafficPermitted="true">
        <domain includeSubdomains="false">127.0.0.1</domain>
        <domain includeSubdomains="false">localhost</domain>
    </domain-config>
</network-security-config>
`,
);
console.log("[android-spike] network_security_config.xml: 仅回环允许明文");

// 移除全局明文开关，改为引用上面的配置。
if (manifest.includes("android:usesCleartextTraffic=")) {
  manifest = manifest.replace(/\s*android:usesCleartextTraffic="[^"]*"/g, "");
  manifestChanged = true;
}
if (!manifest.includes("android:networkSecurityConfig=")) {
  manifest = manifest.replace(
    "<application",
    '<application\n        android:networkSecurityConfig="@xml/network_security_config"',
  );
  manifestChanged = true;
}
console.log("[android-spike] AndroidManifest.xml: networkSecurityConfig=@xml/network_security_config");
if (manifestChanged) fs.writeFileSync(manifestPath, manifest);

console.log("[android-spike] 完成");
