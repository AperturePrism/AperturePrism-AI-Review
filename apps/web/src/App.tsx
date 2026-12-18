import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, LayoutGrid, LogOut, Menu, Moon, Search, Sun, UserCircle } from "lucide-react";
import { useEventStream } from "./hooks/useSse";
import { navigate, tabOf, useHashRoute } from "./hooks/useHash";
import { useTheme } from "./hooks/useTheme";
import { useToast } from "./components/Toast";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { StartupUpdateGate } from "./components/StartupUpdateGate";
import { eventsUrl, exchangeAppOAuthCode, getToken, onUnauthorized, setToken } from "./lib/auth";
import { isTauri, hasApiBase, isLocalRuntime } from "./lib/api-base";
import { fetchSetupStatus } from "./lib/api";
import { Login } from "./pages/Login";
import { ServerSetup } from "./pages/ServerSetup";
import { SetupPage } from "./pages/SetupPage";
import { PAGES, navForMode, renderConsolePage, routeGroupTitle } from "./lib/navigation";
export { NAV, routeGroupTitle } from "./lib/navigation";
export type { NavGroup } from "./lib/navigation";
import { CommandPalette } from "./ui/command-palette";
import { cn } from "./ui/cn";

const STATUS_TEXT: Record<string, string> = {
  connecting: "连接中",
  online: "实时连接",
  offline: "已断开",
};

const STATUS_TONE: Record<string, string> = {
  connecting: "border-warn/25 bg-warn/10 text-warn",
  online: "border-ok/25 bg-ok/10 text-ok",
  offline: "border-err/25 bg-err/10 text-err",
};

/** 移动端底部主导航的固定入口（其余页面收进「更多」抽屉）。 */
const MOBILE_PRIMARY_PATHS = ["/tasks", "/workbench", "/repos", "/logs"];

/** 侧栏分组折叠状态（按分组标题记，纯前端偏好，不跟随账号）。 */
const SIDEBAR_COLLAPSED_KEY = "ap.sidebar.collapsed";

function readCollapsedGroups(
  groups: { title?: string }[],
  activeGroupTitle: string | undefined,
): string[] {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_COLLAPSED_KEY);
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((k): k is string => typeof k === "string");
      }
    }
  } catch {
    // 存储不可用或内容损坏时，回落到下面的默认展开策略。
  }
  // 首次进入：只展开当前分组，其余收起，避免侧栏一屏塞不下 25 项。
  return groups
    .map((group) => group.title)
    .filter((title): title is string => Boolean(title) && title !== activeGroupTitle);
}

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
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>(() =>
    readCollapsedGroups(nav, routeGroupTitle(active)),
  );
  // 本地单机模式没有 `/events` 长连接，改走 `/events/poll` 轮询；
  // 否则顶栏状态会一直停在「已断开」。
  const sse = useEventStream(eventsUrl(), localMode);
  const { theme, toggle } = useTheme();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const navRef = useRef<HTMLElement>(null);

  // Route change always collapses the mobile drawer.
  useEffect(() => setDrawerOpen(false), [route]);

  // 切页时自动展开目标分组；用户手动折叠过的其它分组保持原样。
  useEffect(() => {
    const title = routeGroupTitle(active);
    if (!title) return;
    setCollapsedGroups((prev) =>
      prev.includes(title) ? prev.filter((key) => key !== title) : prev,
    );
  }, [active]);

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

  const toggleNavGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key];
      try {
        window.localStorage.setItem(SIDEBAR_COLLAPSED_KEY, JSON.stringify(next));
      } catch {
        // 无痕模式写不进去时，至少保留本次会话的选择。
      }
      return next;
    });
  };

  const pageTitle = useMemo(() => {
    if (route.startsWith("/tasks/") && route.length > "/tasks/".length) {
      return { eyebrow: "审查队列", title: `任务 #${route.slice("/tasks/".length).slice(0, 8)}` };
    }
    // 隐藏页（个人设置、日志、本地模式页）不在导航表里，仍要给出正确面包屑。
    const match = PAGES.find((page) => page.path === active);
    if (match) {
      return { eyebrow: routeGroupTitle(active) ?? "工作台", title: match.label };
    }
    return { eyebrow: "工作台", title: "关于" };
  }, [route, active]);

  const mobileTabs = useMemo(
    () =>
      MOBILE_PRIMARY_PATHS.map((path) =>
        nav.flatMap((group) => group.items).find((item) => item.path === path),
      ).filter((item): item is NonNullable<typeof item> => item !== undefined),
    [nav],
  );

  let page = renderConsolePage(active || "/", { route, sse }, localMode);

  // ErrorBoundary 按路由 key 重置：切页自动清除上一次的错误态，页面组件抛错
  // 时只替换内容区，侧栏 / 登录态保持可用。
  page = <ErrorBoundary key={active}>{page}</ErrorBoundary>;

  return (
    <div className="min-h-dvh bg-bg font-sans text-text antialiased">
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-40 w-60 flex-col border-r border-line bg-surface pt-safe shadow-[var(--rd-elev)] lg:flex lg:shadow-none",
          drawerOpen ? "flex" : "hidden",
        )}
        aria-label="侧边栏"
      >
        <div className="flex items-center gap-2.5 px-4 pt-4 pb-3">
          <img src="/aprism-logo.png" alt="AperturePrism" className="size-8 rounded-lg" />
          <div className="min-w-0">
            <a
              className="block truncate text-[15px] font-semibold tracking-tight text-text no-underline hover:no-underline"
              href="#/"
              onClick={(e) => {
                e.preventDefault();
                navigate("/");
              }}
            >
              AperturePrism
            </a>
            <div className="text-[10px] font-medium tracking-[0.16em] text-faint uppercase">
              AI Code Review
            </div>
          </div>
        </div>

        <nav className="rd-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-4" ref={navRef} aria-label="主导航">
          {nav.map((group, gi) => {
            const groupKey = group.title ?? `group-${gi}`;
            const collapsed = Boolean(group.title) && collapsedGroups.includes(groupKey);
            return (
            <div key={groupKey} className="pt-2 first:pt-0.5">
              {group.title ? (
                <button
                  type="button"
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-[10.5px] font-semibold tracking-[0.12em] text-faint uppercase transition-colors hover:bg-surface-2/60 hover:text-muted"
                  aria-expanded={!collapsed}
                  aria-controls={`nav-group-${gi}`}
                  onClick={() => toggleNavGroup(groupKey)}
                >
                  <span>{group.title}</span>
                  <ChevronDown
                    className={cn("size-3 transition-transform", collapsed && "-rotate-90")}
                    aria-hidden="true"
                  />
                </button>
              ) : null}
              <div
                id={`nav-group-${gi}`}
                hidden={collapsed}
                className={cn("flex flex-col gap-0.5 pt-0.5", collapsed && "hidden")}
              >
                {group.items.map((item) => {
                  const Icon = item.icon;
                  const isActive = active === item.path;
                  return (
                    <a
                      key={item.path}
                      href={`#${item.path}`}
                      className={cn(
                        "relative flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors",
                        isActive
                          ? "bg-accent/10 font-medium text-accent"
                          : "text-muted hover:bg-surface-2 hover:text-text",
                      )}
                      aria-current={isActive ? "page" : undefined}
                      onClick={(event) => {
                        event.preventDefault();
                        navigate(item.path);
                        closeDrawer();
                      }}
                    >
                      {isActive ? (
                        <span
                          aria-hidden="true"
                          className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-accent"
                        />
                      ) : null}
                      <Icon size={15} />
                      <span className="truncate">{item.label}</span>
                    </a>
                  );
                })}
              </div>
            </div>
            );
          })}
        </nav>

        {/* 导航超出视口时可滚动：用一条渐隐提示下方还有分组。 */}
        <div
          aria-hidden="true"
          className="pointer-events-none -mt-6 h-6 shrink-0 bg-gradient-to-t from-surface to-transparent"
        />

        {/* 本地单机模式没有多账号/可填写登录页：个人设置与退出登录都不适用。 */}
        {localMode ? null : (
          <div className="flex flex-col gap-0.5 border-t border-line p-3">
            <a
              href="#/account"
              aria-current={active === "/account" ? "page" : undefined}
              className={cn(
                "flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] no-underline transition-colors hover:no-underline",
                active === "/account"
                  ? "bg-accent/10 font-medium text-accent"
                  : "text-muted hover:bg-surface-2 hover:text-text",
              )}
              onClick={(event) => {
                event.preventDefault();
                navigate("/account");
                closeDrawer();
              }}
            >
              <UserCircle className="size-[15px]" aria-hidden="true" />
              <span>个人设置</span>
            </a>
            <button
              type="button"
              className="flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] text-muted transition-colors hover:bg-surface-2 hover:text-text"
              onClick={props.onLogout}
            >
              <LogOut className="size-[15px]" aria-hidden="true" />
              <span>退出登录</span>
            </button>
          </div>
        )}
      </aside>

      {drawerOpen ? (
        <div
          className="fixed inset-0 z-30 bg-black/50 lg:hidden"
          onClick={closeDrawer}
          aria-hidden="true"
        />
      ) : null}

      <div className="flex min-h-dvh flex-col lg:pl-60">
        <header className="sticky top-0 z-20 border-b border-line bg-bg/80 pt-app-safe backdrop-blur-md">
          <div className="flex h-13 items-center gap-3 px-4 sm:px-6">
          <button
            type="button"
            className="flex size-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-text lg:hidden"
            onClick={() => setDrawerOpen(true)}
            aria-label="打开菜单"
            aria-expanded={drawerOpen}
          >
            <Menu className="size-[18px]" aria-hidden="true" />
          </button>
          <div className="flex min-w-0 items-center gap-2">
            <span className="hidden text-[11px] font-medium tracking-[0.12em] text-faint uppercase sm:inline">
              {pageTitle.eyebrow}
            </span>
            <span className="hidden size-1 rounded-full bg-line-strong sm:inline" aria-hidden="true" />
            <span className="truncate text-sm font-medium text-text">{pageTitle.title}</span>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <span
              title={STATUS_TEXT[sse.status] ?? sse.status}
              className={cn(
                "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11px] font-medium whitespace-nowrap",
                STATUS_TONE[sse.status] ?? STATUS_TONE.connecting,
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 rounded-full bg-current",
                  sse.status === "online" && "animate-[rd-pulse_2s_ease-in-out_infinite]",
                )}
              />
              {STATUS_TEXT[sse.status]}
            </span>
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="hidden h-8 items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-xs text-faint transition-colors hover:border-line-strong hover:text-muted md:inline-flex"
              aria-label="打开命令面板（⌘K）"
            >
              <Search className="size-3.5" aria-hidden="true" />
              <span>搜索或跳转…</span>
              <kbd className="rounded border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[10px]">
                ⌘K
              </kbd>
            </button>
            <button
              type="button"
              className="flex size-8 items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface-2 hover:text-text"
              onClick={toggle}
              aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
              title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
            >
              {theme === "dark" ? (
                <Sun className="size-4" aria-hidden="true" />
              ) : (
                <Moon className="size-4" aria-hidden="true" />
              )}
            </button>
          </div>
          </div>
        </header>
        <main
          id="main"
          className="rd-scroll mx-auto w-full max-w-[1440px] flex-1 px-4 pt-4 pb-28 sm:px-6 sm:pt-5 lg:pb-10"
        >
          {page}
        </main>
      </div>

      {/* 移动端底部主导航：4 个高频入口 + 「更多」打开侧栏抽屉。 */}
      <nav
        className="fixed inset-x-0 bottom-0 z-30 flex border-t border-line bg-surface/95 pb-safe backdrop-blur-md lg:hidden"
        aria-label="底部导航"
      >
        {mobileTabs.map((item) => {
          const Icon = item.icon;
          const isActive = active === item.path;
          return (
            <a
              key={item.path}
              href={`#${item.path}`}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "flex flex-1 flex-col items-center gap-1 py-2.5 text-[10px] font-medium no-underline transition-colors hover:no-underline",
                isActive ? "text-accent" : "text-muted",
              )}
              onClick={(event) => {
                event.preventDefault();
                navigate(item.path);
              }}
            >
              <Icon size={18} />
              <span className="max-w-full truncate px-1">{item.label}</span>
            </a>
          );
        })}
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          className="flex flex-1 flex-col items-center gap-1 py-2.5 text-[10px] font-medium text-muted transition-colors hover:text-text"
        >
          <LayoutGrid className="size-[18px]" aria-hidden="true" />
          <span>更多</span>
        </button>
      </nav>

      <CommandPalette nav={nav} open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}