import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "archive/**",
      ".secrets/**",
      // 由 scripts/build-local-server.mjs 生成的单文件产物，不参与 lint。
      "apps/web/src-tauri/assets/**",
      "apps/local-server/src/migrations.generated.ts",
      "apps/web/src-tauri/target/**",
      "apps/web/src-tauri/gen/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      // 约定：下划线开头的变量/形参表示「有意不使用」，无需逐个加 eslint-disable。
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    // 官网静态资源直接跑在浏览器里，不是 Node 环境。
    files: ["website/**/*.js"],
    languageOptions: { globals: { ...globals.browser } },
  },
);
