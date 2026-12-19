import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { ToastProvider } from "./components/Toast";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { initLocalApiBase, initNativePlatform, installApiBaseFetch, isTauri } from "./lib/api-base";
import { installAppZoomLock } from "./lib/app-zoom-lock";
import { initSafeAreaInsets } from "./lib/safe-area";
import "./ui/styles.css";

// APP 壳内固定页面缩放（默认大小），渲染前就生效，避免出现可缩放的中间态。
installAppZoomLock();

async function bootstrap(): Promise<void> {
  // APP 版先向 Rust 询问内嵌本地服务地址；失败不阻塞渲染。
  try {
    await initNativePlatform();
    await initLocalApiBase();
  } catch {
    // 初始化异常时退回到用户设置 / 构建期地址。
  }
  // APP 版没有 Vite 代理：在渲染前接管相对路径请求，统一指向配置的地址。
  installApiBaseFetch();

  // APP 边到边绘制：先用原生 WindowInsets 把真实安全区写进 `--safe-*`，
  // 再渲染首屏，避免首帧位置跳变（WebView 的 env(safe-area-inset-*) 多为 0）。
  try {
    await initSafeAreaInsets();
  } catch {
    // 取不到时保留样式表里的 env() 回退值。
  }

  // 标记 APP 运行时：WebView 顶部没有地址栏缓冲，样式据此把页首再下移一段，
  // 避免顶栏贴着屏幕/状态栏显得局促（网页版保持原样）。在首帧渲染前设置，
  // 不会出现位置跳变。
  if (isTauri()) document.documentElement.dataset.runtime = "app";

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
}

void bootstrap();
