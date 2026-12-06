#!/usr/bin/env node
/**
 * 把 apps/local-server 打包成单文件 ESM，供 Tauri 用 include_str! 编进 APK。
 *
 * 产物：apps/web/src-tauri/assets/local-server.mjs
 * 需要提交（Rust 编译期读取），不要加入 .gitignore。
 */
import path from "node:path";
import { build } from "esbuild";

const repoRoot = path.resolve(import.meta.dirname, "..");
const entry = path.join(repoRoot, "apps", "local-server", "src", "index.ts");
const outfile = path.join(
  repoRoot,
  "apps",
  "web",
  "src-tauri",
  "assets",
  "local-server.mjs",
);

await build({
  entryPoints: [entry],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  legalComments: "none",
  banner: {
    // ESM 产物里可能引用 require（如 JSON 内联或 CJS 依赖），这里补一个。
    js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
  },
});

console.log(`[build-local-server] wrote ${path.relative(repoRoot, outfile)}`);
