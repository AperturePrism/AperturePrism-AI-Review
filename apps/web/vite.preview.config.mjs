// 仅用于本地 UI 预览：5174 端口 + 内置 mock 后端，不参与生产构建。
import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { previewMockPlugin } from "./preview/mock-plugin.mjs";

const webPkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
);

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(webPkg.version ?? "dev"),
  },
  plugins: [react(), tailwindcss(), previewMockPlugin()],
  server: {
    host: "127.0.0.1",
    port: 5174,
    strictPort: true,
    watch: { usePolling: true, interval: 300 },
  },
});
