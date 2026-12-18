import { useEffect, useMemo, useRef, useState } from "react";
import { useEventStream } from "./hooks/useSse";
import { navigate, tabOf, useHashRoute } from "./hooks/useHash";
import { useTheme } from "./hooks/useTheme";
import { useToast } from "./components/Toast";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { eventsUrl, exchangeAppOAuthCode, getToken, onUnauthorized, setToken } from "./lib/auth";
import { isTauri, hasApiBase, isLocalRuntime } from "./lib/api-base";
import { fetchSetupStatus } from "./lib/api";
import { Login } from "./pages/Login";
import { ServerSetup } from "./pages/ServerSetup";
import { SetupPage } from "./pages/SetupPage";
import { StartupUpdateGate } from "./components/StartupUpdateGate";
import { navForMode, renderConsolePage, routeGroupTitle } from "./lib/navigation";
export { NAV, routeGroupTitle } from "./lib/navigation";
export type { NavGroup } from "./lib/navigation";
import { LogoutIcon, MenuIcon, MoonIcon, SunIcon, UserCircleIcon } from "./components/icons";

const STATUS_TEXT: Record<string, string> = {
  connecting: "连接中",
  online: "实时连接",
  offline: "已断开",
};

export function App() {
  // Android 启动自更新必须早于「服务器地址」页与登录页：先确认版本，
  // 需要更新时先安装/跳过，再进入正常的启动流程。
  return (
    <StartupUpdateGate>
      <AppContent />
    </StartupUpdateGate>
  );
}

function AppContent() {
  const [token, setTokenState] = useState<string>(() => getToken());
  const route = useHashRoute();
  const toast = useToast();
  const showSetup = route === "/setup";
  // Install state: `null` = still probing; `false` = not initialized (wizard
  // is public); `true` = already installed (wizard requires auth / is hidden).
  const [setupInstalled, setSetupInstalled] = useState<boolean | null>(null);
  // 同一 code 可能同时来自 getCurrent() 与 onOpenUrl，只兑换一次。
  const handledDeepLinkCodes = useRef<Set<string>>(new Set());

  // On the setup route, decide whether the wizard may be shown without auth.
  // A fresh install keeps it public; once initialized it must be gated behind
  // the WebUI token so the wizard is hidden by default.
  useEffect(() => {
    if (!showSetup) return;
    fetchSetupStatus()
      .then((s) => setSetupInstalled(s.initialized))
      .catch(() => setSetupInstalled(true)); // unknown → treat as installed
  }, [showSetup]);

  // Consume the OAuth callback result carried in the hash (#/?token=… | oauth_error).
  useEffect(() => {
    const hash = window.location.hash.replace(/^#/, "");
    if (hash === "/setup") return;
    const queryIdx = hash.indexOf("?");
    if (queryIdx === -1) return;
    const params = new URLSearchParams(hash.slice(queryIdx + 1));
    const oauthToken = params.get("token");
    if (oauthToken) {
      setToken(oauthToken);
      setTokenState(oauthToken);
      window.history.replaceState(null, "", "#/");
    } else if (params.get("oauth_error")) {
      toast.error(`GitHub 登录失败：${params.get("oauth_error")}`);
      window.history.replaceState(null, "", "#/");
    }
  }, [toast]);

  // APP 版：系统浏览器完成 GitHub 登录后，后端会跳转 aprism://auth/callback，
  // 这里接收深链并落地令牌。网页版不注册该监听。
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const apply = (urls: string[] | null): void => {
      if (disposed || !urls) return;
      for (const raw of urls) {
        let parsed: URL;
        try {
          parsed = new URL(raw);
        } catch {
          continue;
        }
        // 只接受约定的 aprism://auth/callback，避免任意深链写入令牌。
        if (parsed.protocol !== "aprism:" || parsed.host !== "auth") continue;
        if (parsed.pathname !== "/callback") continue;
        const exchangeCode = parsed.searchParams.get("code");
        const oauthError = parsed.searchParams.get("oauth_error");
        if (exchangeCode) {
          if (handledDeepLinkCodes.current.has(exchangeCode)) continue;
          handledDeepLinkCodes.current.add(exchangeCode);
          // 深链只有一次性 code：用本机 PKCE verifier 换取会话令牌。
          void exchangeAppOAuthCode(exchangeCode)
            .then((sessionToken) => {
              setToken(sessionToken);
              setTokenState(sessionToken);
              navigate("/");
            })
            .catch((error: unknown) => {
              toast.error(`GitHub 登录失败：${String(error)}`);
            });
        } else if (oauthError) {
          toast.error(`GitHub 登录失败：${oauthError}`);
        }
      }
    };
    void import("@tauri-apps/plugin-deep-link")
      .then(async ({ getCurrent, onOpenUrl }) => {
        if (disposed) return;
        unlisten = await onOpenUrl(apply);
        apply(await getCurrent());
      })
      .catch(() => {
        // 非 Tauri 环境或插件不可用时保持网页版行为。
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [toast, navigate]);

  // 令牌失效（任一 API 401）→ 清空会话回到登录页：真正的密码门禁。
  useEffect(() => {
    onUnauthorized(() => {
      setToken("");
      setTokenState("");
      navigate("/");
    });
  }, [navigate]);

  const loginGate = (
    <Login
      onAuthenticated={(value) => {
        setToken(value);
        setTokenState(value);
      }}
    />
  );

  // APP 版必须先确定后端地址：没有同源反代，未配置时所有请求都会失败。
  // 用户填写后 reload，让 installApiBaseFetch 与各请求按新地址生效。
  if (isTauri() && !hasApiBase()) {
    return <ServerSetup />;
  }

  if (showSetup) {
    if (setupInstalled === null) return null; // probing install state
    // Already installed → the wizard is hidden by default and gated behind
    // the WebUI token; unauthenticated visitors land on the login screen.
    if (setupInstalled && !token) return loginGate;
    return <SetupPage />;
  }

  if (!token) return loginGate;

  return (
    <AuthedConsole
      onLogout={() => {
        setToken("");
        setTokenState("");
        navigate("/");
      }}
    />
  );
}

function AuthedConsole(props: { onLogout: () => void }) {
  const route = useHashRoute();
  const active = tabOf(route);
  const localMode = isLocalRuntime();
  const nav = useMemo(() => navForMode(localMode), [localMode]);
  // 本地单机模式没有 `/events` 长连接，改走 `/events/poll` 轮询；
  // 否则顶栏状态会一直停在「已断开」。
  const sse = useEventStream(eventsUrl(), localMode);
  const { theme, toggle } = useTheme();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const navRef = useRef<HTMLElement>(null);

  // Route change always collapses the mobile drawer.
  useEffect(() => setDrawerOpen(false), [route]);

  // 打开抽屉时锁定背景滚动，关闭时恢复；同时把抽屉内容滚回顶部，
  // 避免抽屉停留在上次滚动位置造成“上滑/错位”的观感。
  useEffect(() => {
    if (!drawerOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    navRef.current?.scrollTo({ top: 0 });
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [drawerOpen]);

  const closeDrawer = () => setDrawerOpen(false);

  const pageTitle = useMemo(() => {
    if (route.startsWith("/tasks/") && route.length > "/tasks/".length) {
      return { eyebrow: "审查队列", title: `任务 #${route.slice("/tasks/".length).slice(0, 8)}` };
    }
    const match = nav.flatMap((g) => g.items).find((i) => i.path === active);
    if (match) return { eyebrow: routeGroupTitle(active) ?? "工作台", title: match.label };
    return { eyebrow: "工作台", title: "关于" };
  }, [route, active, nav]);

  let page = renderConsolePage(active || "/", { route, sse }, localMode);

  // ErrorBoundary 按路由 key 重置：切页自动清除上一次的错误态，页面组件抛错
  // 时只替换内容区，侧栏 / 登录态保持可用。
  page = <ErrorBoundary key={active}>{page}</ErrorBoundary>;

  return (
    <div className="shell">
      <aside className={drawerOpen ? "sidebar drawer-open" : "sidebar"}>
        <div>
          <a className="brand" href="#/" onClick={(e) => { e.preventDefault(); navigate("/"); }}>
            <img src="/aprism-logo.png" alt="AperturePrism" className="brand-logo" />
            <span>AperturePrism</span>
          </a>
          <div className="brand-sub">AI Code Review</div>
        </div>

        <nav className="nav" ref={navRef}>
          {nav.map((group, gi) => (
            <div key={gi} className="nav-group">
              {group.title ? <div className="nav-title">{group.title}</div> : null}
              {group.items.map((item) => {
                const Icon = item.icon;
                const isActive = active === item.path;
                return (
                  <a
                    key={item.path}
                    href={`#${item.path}`}
                    className={isActive ? "nav-item nav-item-active" : "nav-item"}
                    aria-current={isActive ? "page" : undefined}
                    onClick={(event) => {
                      event.preventDefault();
                      navigate(item.path);
                      closeDrawer();
                    }}
                  >
                    <Icon size={16} />
                    {item.label}
                  </a>
                );
              })}
            </div>
          ))}
        </nav>

        {/* 本地单机模式没有多账号/可填写登录页：个人设置与退出登录都不适用。 */}
        {localMode ? null : (
          <div className="side-foot">
            <a
              className="account-entry"
              href="#/account"
              aria-current={active === "/account" ? "page" : undefined}
              onClick={(event) => {
                event.preventDefault();
                navigate("/account");
                closeDrawer();
              }}
            >
              <UserCircleIcon size={18} />
              <span>个人设置</span>
            </a>
            <button className="btn btn-ghost" onClick={props.onLogout}>
              <LogoutIcon size={16} />
              退出登录
            </button>
          </div>
        )}
      </aside>

      {drawerOpen ? (
        <div className="nav-backdrop" onClick={closeDrawer} aria-hidden="true" />
      ) : null}

      <main className="main" id="main">
        <div className="topbar">
          <button
            type="button"
            className="nav-burger"
            onClick={() => setDrawerOpen(true)}
            aria-label="打开菜单"
            aria-expanded={drawerOpen}
          >
            <MenuIcon size={18} />
          </button>
          <div className="topbar-meta">
            <span className="topbar-eyebrow">{pageTitle.eyebrow}</span>
            <span className="topbar-dot" aria-hidden="true" />
            <span className="topbar-title">{pageTitle.title}</span>
          </div>
          <div className="topbar-actions">
            <span className={`status-badge status-${sse.status} status-pill-compact`}>
              <span className="dot-pulse" />
              {STATUS_TEXT[sse.status]}
            </span>
            <button
              className="theme-toggle"
              onClick={toggle}
              aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
            >
              {theme === "dark" ? <SunIcon size={13} /> : <MoonIcon size={13} />}
              {theme === "dark" ? "浅色" : "深色"}
            </button>
          </div>
        </div>
        {page}
      </main>
    </div>
  );
}
