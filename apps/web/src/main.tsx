import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ToastProvider } from "./components/Toast";
import { installApiBaseFetch } from "./lib/api-base";
import "./index.css";

// APP 版没有 Vite 代理：在渲染前接管相对路径请求，统一指向配置的后端。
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