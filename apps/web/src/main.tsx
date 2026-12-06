import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ToastProvider } from "./components/Toast";
import { initLocalApiBase, installApiBaseFetch } from "./lib/api-base";
import "./index.css";

async function bootstrap(): Promise<void> {
  // APP 版先向 Rust 询问内嵌本地服务地址；失败不阻塞渲染。
  try {
    await initLocalApiBase();
  } catch {
    // 初始化异常时退回到用户设置 / 构建期地址。
  }
  // APP 版没有 Vite 代理：在渲染前接管相对路径请求，统一指向配置的地址。
  installApiBaseFetch();

  const root = document.getElementById("root");
  if (!root) throw new Error("root element missing");
  createRoot(root).render(
    <StrictMode>
      <ToastProvider>
        <App />
      </ToastProvider>
    </StrictMode>,
  );
}

void bootstrap();
