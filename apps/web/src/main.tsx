import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ToastProvider } from "./components/Toast";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { installApiBaseFetch } from "./lib/api-base";
import "./index.css";

// APP 版没有 Vite 代理：在渲染前接管相对路径请求，统一指向配置的后端。
installApiBaseFetch();

const root = document.getElementById("root");
if (!root) throw new Error("root element missing");
createRoot(root).render(
  <StrictMode>
    <ToastProvider>
      {/* 根级兜底：登录页/服务器设置页等的渲染异常此前会整树白屏，
          这里捕获后显示可读错误面板，避免 APP 只剩空白。 */}
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </ToastProvider>
  </StrictMode>,
);