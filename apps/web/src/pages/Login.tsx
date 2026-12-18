import { useEffect, useState, type FormEvent, type MouseEvent } from "react";
import { KeyRound, Loader2, Moon, Sun } from "lucide-react";
import { GitHubIcon } from "../components/icons";
import {
  fetchMe,
  fetchOAuthStatus,
  fetchSetupStatus,
  loginLocal,
  registerLocal,
} from "../lib/api";
import { beginAppOAuth, githubLoginHref, setToken } from "../lib/auth";
import { getApiBase, isTauri, setServerBase } from "../lib/api-base";
import { useTheme } from "../hooks/useTheme";
import { Button, buttonVariants } from "../ui/button";
import { Field, Input } from "../ui/input";
import { cn } from "../ui/cn";

/**
 * 登录门禁。支持三种方式（按环境自动呈现）：
 *  1. 用户名 + 密码 —— 本地账号登录（方向一）；无任何本地 admin 时进入「创建管理员」。
 *  2. GitHub OAuth —— 已配置时显示按钮。
 *  3. API 令牌（折叠降级）—— 兼容旧 WEBUI_TOKEN 直连。
 */
export function Login(props: { onAuthenticated: (token: string) => void }) {
  const [mode, setMode] = useState<"login" | "register" | "token">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [token, setTokenInput] = useState("");
  const [needsBootstrap, setNeedsBootstrap] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [oauthOn, setOauthOn] = useState(false);
  const [setupOn, setSetupOn] = useState(false);
  const { theme, toggle } = useTheme();

  // APP 版：登录页要跳到系统浏览器完成 GitHub 授权，否则 WebView 会被
  // GitHub 页面顶替，aprism:// 回调也无法交还给应用。发起前生成 PKCE，
  // 深链只回传一次性 code，会话令牌由 APP 兑换得到。
  const openGithubLogin = (event: MouseEvent<HTMLElement>): void => {
    if (!isTauri()) return;
    event.preventDefault();
    void beginAppOAuth()
      .then((url) =>
        import("@tauri-apps/plugin-opener").then(({ openUrl }) => openUrl(url)),
      )
      .catch((error: unknown) => setError(`无法打开系统浏览器：${String(error)}`));
  };

  useEffect(() => {
    fetchOAuthStatus()
      .then((s) => setOauthOn(s.oauthConfigured))
      .catch(() => undefined);
    fetchSetupStatus()
      .then((s) => setSetupOn(!s.initialized))
      .catch(() => setSetupOn(false));
    // 探测未登录状态是否需要引导（无本地 admin）。
    // 这里必须走裸 fetch 而不是 getJson/fetchMe：登录页本身未认证，401 若走全局
    // unauthorized 回调，会在 OAuth 回跳刚写入令牌后把会话立即清掉。
    fetch("/auth/me", { headers: { accept: "application/json" } })
      .then((response) => (response.ok ? response.json() : null))
      .then((me: { needsBootstrap?: boolean } | null) => {
        if (me) setNeedsBootstrap(me.needsBootstrap ?? false);
      })
      .catch(() => undefined);
  }, []);

  // 未登录且需要引导 → 直接进「创建管理员」模式。
  useEffect(() => {
    if (needsBootstrap) setMode("register");
  }, [needsBootstrap]);

  const submitPassword = async () => {
    if (!username.trim() || !password) {
      setError("请输入用户名和密码");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { token: t } =
        mode === "register"
          ? await registerLocal({ username: username.trim(), password })
          : await loginLocal({ username: username.trim(), password });
      setToken(t);
      props.onAuthenticated(t);
    } catch (err) {
      setError(err instanceof Error ? err.message : "登录失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  };

  const submitToken = async () => {
    const t = token.trim();
    if (!t) {
      setError("请输入访问令牌");
      return;
    }
    setBusy(true);
    setError(null);
    setToken(t);
    try {
      await fetchMe();
      props.onAuthenticated(t);
    } catch {
      setToken("");
      setError("访问令牌无效，请检查后重试。");
    } finally {
      setBusy(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (mode === "token") submitToken();
    else submitPassword();
  };

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-hidden bg-bg px-4 pt-[calc(2.5rem+env(safe-area-inset-top,0px))] pb-[calc(2.5rem+env(safe-area-inset-bottom,0px))] pl-[calc(1rem+env(safe-area-inset-left,0px))] pr-[calc(1rem+env(safe-area-inset-right,0px))] font-sans text-text antialiased">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0"
        style={{
          backgroundImage:
            "linear-gradient(to right, var(--rd-line) 1px, transparent 1px), linear-gradient(to bottom, var(--rd-line) 1px, transparent 1px)",
          backgroundSize: "44px 44px",
          maskImage:
            "radial-gradient(ellipse 70% 60% at 50% 38%, black, transparent)",
          WebkitMaskImage:
            "radial-gradient(ellipse 70% 60% at 50% 38%, black, transparent)",
          opacity: 0.45,
        }}
      />

      <Button
        variant="ghost"
        size="sm"
        className="absolute top-[calc(1rem+env(safe-area-inset-top,0px))] right-[calc(1rem+env(safe-area-inset-right,0px))]"
        onClick={toggle}
        aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
        title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
      >
        {theme === "dark" ? (
          <Sun className="size-3.5" aria-hidden="true" />
        ) : (
          <Moon className="size-3.5" aria-hidden="true" />
        )}
        {theme === "dark" ? "浅色" : "深色"}
      </Button>

      <div className="relative w-full max-w-[400px]">
        <div className="mb-6 flex items-center justify-center gap-3">
          <img
            src="/aprism-logo.png"
            alt="AperturePrism"
            className="size-11 rounded-xl ring-1 ring-line"
          />
          <div>
            <div className="text-[17px] font-semibold tracking-tight text-text">
              AperturePrism
            </div>
            <div className="text-[10px] font-medium tracking-[0.18em] text-faint uppercase">
              AI Code Review
            </div>
          </div>
        </div>

        <div className="rounded-2xl border border-line bg-surface/95 p-6 shadow-[var(--rd-elev)] backdrop-blur">
          {oauthOn && mode !== "register" ? (
            // 网页版是普通链接（相对 /auth/login）；APP 版必须走系统浏览器并带
            // PKCE，用按钮而非 <a>，避免中键/右键在新标签里打开一个没有 PKCE
            // 的 /auth/login 地址（后端会以 pkce_required 拒绝）。
            isTauri() ? (
              <Button
                size="lg"
                variant="primary"
                className="mb-4 w-full"
                onClick={openGithubLogin}
              >
                <GitHubIcon size={16} />
                使用 GitHub 登录
              </Button>
            ) : (
              <a
                className={cn(
                  buttonVariants({ variant: "primary", size: "lg" }),
                  "mb-4 w-full no-underline hover:no-underline",
                )}
                href={githubLoginHref()}
              >
                <GitHubIcon size={16} />
                使用 GitHub 登录
              </a>
            )
          ) : null}

          {oauthOn && mode !== "register" ? (
            <div className="mb-4 flex items-center gap-3 text-[11px] text-faint">
              <span className="h-px flex-1 bg-line" />
              或
              <span className="h-px flex-1 bg-line" />
            </div>
          ) : null}

          <form className="flex flex-col gap-4" onSubmit={submit}>
            <div>
              <div className="text-[15px] font-semibold tracking-tight text-text">
                {mode === "register"
                  ? "创建管理员账号"
                  : mode === "token"
                    ? "使用访问令牌"
                    : "访问控制台"}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                {mode === "register"
                  ? "当前实例尚未配置本地管理员，请设置首个管理员账号与密码。"
                  : mode === "token"
                    ? "输入 API 访问令牌（WEBUI_TOKEN）。令牌仅保存在本机浏览器。"
                    : "使用本地账号密码登录。如需旧版令牌登录，见下方「使用令牌」。"}
              </p>
            </div>

            {mode !== "token" ? (
              <>
                <Field label="用户名" htmlFor="username">
                  <Input
                    id="username"
                    type="text"
                    className="h-9"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    placeholder="管理员用户名"
                    autoFocus
                    autoComplete="username"
                  />
                </Field>
                <Field label="密码" htmlFor="password">
                  <Input
                    id="password"
                    type="password"
                    className="h-9"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder={mode === "register" ? "至少 8 位" : "输入密码"}
                    autoComplete={
                      mode === "register" ? "new-password" : "current-password"
                    }
                  />
                </Field>
              </>
            ) : (
              <Field label="API 访问令牌" htmlFor="token">
                <Input
                  id="token"
                  type="password"
                  className="h-9"
                  value={token}
                  onChange={(event) => setTokenInput(event.target.value)}
                  placeholder="输入 WEBUI_API_TOKEN"
                  autoFocus
                  autoComplete="current-password"
                />
              </Field>
            )}

            {error ? (
              <p
                role="alert"
                className="rounded-lg border border-err/25 bg-err/8 px-3 py-2 text-xs text-err"
              >
                {error}
              </p>
            ) : null}

            <Button
              variant="primary"
              size="lg"
              type="submit"
              className="w-full"
              disabled={busy}
            >
              {busy ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : null}
              {mode === "register" ? "创建并登录" : "进入控制台"}
            </Button>
          </form>

          <div className="mt-3 flex flex-col gap-1">
            {mode === "token" ? (
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-center"
                onClick={() => setMode("login")}
              >
                <KeyRound className="size-3.5" aria-hidden="true" />
                返回账号密码登录
              </Button>
            ) : !needsBootstrap ? (
              <Button
                variant="ghost"
                size="sm"
                className="w-full justify-center"
                onClick={() => setMode(mode === "login" ? "token" : "login")}
              >
                <KeyRound className="size-3.5" aria-hidden="true" />
                {mode === "login" ? "使用令牌登录" : "返回账号密码登录"}
              </Button>
            ) : null}

            {setupOn ? (
              <a
                className={cn(
                  buttonVariants({ variant: "ghost", size: "sm" }),
                  "w-full justify-center no-underline hover:no-underline",
                )}
                href="#/setup"
              >
                首次使用？进入安装向导
              </a>
            ) : null}
          </div>
        </div>

        {isTauri() ? (
          <div className="mt-4 flex items-center justify-center gap-2 text-xs text-faint">
            <span>
              服务器：<span className="font-mono">{getApiBase() || "未配置"}</span>
            </span>
            <Button
              variant="ghost"
              size="sm"
              className="h-6 px-2 text-xs"
              onClick={() => {
                setServerBase("");
                window.location.reload();
              }}
            >
              更换
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}