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

// 应用内更新：下载好的 APK 交给系统安装器覆盖安装，需要「安装未知应用」权限
// 和 FileProvider（把 files/updates 下的文件以 content:// 授权给安装器）。
if (!manifest.includes("REQUEST_INSTALL_PACKAGES")) {
  manifest = manifest.replace(
    "<application",
    '<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />\n\n    <application',
  );
  manifestChanged = true;
}
if (!manifest.includes("androidx.core.content.FileProvider")) {
  manifest = manifest.replace(
    "</application>",
    `    <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="\${applicationId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/file_paths" />
        </provider>
    </application>`,
  );
  manifestChanged = true;
}
fs.writeFileSync(
  path.join(xmlDir, "file_paths.xml"),
  `<?xml version="1.0" encoding="utf-8"?>
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <files-path name="updates" path="updates/" />
</paths>
`,
);
console.log("[android-spike] 应用内更新：REQUEST_INSTALL_PACKAGES + FileProvider(updates/)");
if (manifestChanged) fs.writeFileSync(manifestPath, manifest);

// 覆盖安装要求新旧 APK 签名一致。CI 每次都会生成新的临时 debug 密钥，
// 不同版本之间无法互相覆盖；提供固定密钥（环境变量）时改用它给 debug 包签名。
const keystore = process.env.ANDROID_KEYSTORE_FILE;
if (keystore && process.env.ANDROID_KEYSTORE_PASSWORD && process.env.ANDROID_KEY_ALIAS) {
  const current = fs.readFileSync(gradlePath, "utf8");
  if (!current.includes('create("aprism")')) {
    fs.writeFileSync(
      gradlePath,
      current +
        `
// 固定签名：保证各版本 APK 可以互相覆盖安装。
android {
    signingConfigs {
        create("aprism") {
            storeFile = file(System.getenv("ANDROID_KEYSTORE_FILE"))
            storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("ANDROID_KEY_ALIAS")
            keyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: System.getenv("ANDROID_KEYSTORE_PASSWORD")
            // minSdk >= 24 时 AGP 默认只写 v2/v3，APK 里没有 META-INF 证书条目，
            // 部分系统安装器会报「解析包出现问题 / 安装包未包含任何证书」。
            enableV1Signing = true
            enableV2Signing = true
            enableV3Signing = true
        }
    }
    buildTypes {
        getByName("debug") {
            signingConfig = signingConfigs.getByName("aprism")
        }
    }
}
`,
    );
  }
  console.log("[android-spike] build.gradle.kts: 使用固定签名密钥");
} else if (process.env.REQUIRE_ANDROID_SIGNING === "1") {
  console.error("[android-spike] 发布构建必须提供 ANDROID_KEYSTORE_*，否则 APK 无法覆盖安装");
  process.exit(1);
} else {
  console.warn(
    "[android-spike] 未提供 ANDROID_KEYSTORE_*：APK 使用临时 debug 密钥，不同版本之间无法覆盖安装",
  );
}

// AGP 8 对 minSdk >= 24 的应用默认只写 v2/v3 签名，APK 里没有 META-INF 证书
// 条目；部分系统安装器（以及 Android 7.0 的部分安装路径）会报「解析包出现问题 /
// 安装包未包含任何证书」。这里对 debug 签名配置也显式补齐 v1(JAR)+v2+v3。
// 放在 signingConfigs 之后写，确保 aprism 与 debug 两套配置都被覆盖。
const signingGradle = fs.readFileSync(gradlePath, "utf8");
if (!signingGradle.includes("v1-scheme-for-debug")) {
  fs.writeFileSync(
    gradlePath,
    signingGradle +
      `
// 显式开启 v1(JAR) 签名，保证 APK 同时带 JAR 证书与 v2/v3 签名块。
// v1-scheme-for-debug
android {
    signingConfigs {
        getByName("debug") {
            enableV1Signing = true
            enableV2Signing = true
            enableV3Signing = true
        }
    }
}
`,
  );
  console.log("[android-spike] build.gradle.kts: debug 启用 v1+v2+v3 签名");
}

console.log("[android-spike] 完成");
