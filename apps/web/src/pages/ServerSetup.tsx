import { useState, type FormEvent } from "react";
import { hasApiBase, normalizeServerBase, setServerBase } from "../lib/api-base";

/**
 * APP 版首次启动/未配置后端时的「服务器地址」设置页。
 * 自托管形态下每个用户连接自己的部署，所以后端地址在运行时填写而非构建期写死。
 * 保存后会写入 localStorage，并 reload 让所有请求按新地址生效。
 */
export function ServerSetup(props: { onSaved?: () => void }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const normalized = normalizeServerBase(value);
    if (!normalized) {
      setError("请输入有效的服务器地址，例如 https://review.example.com");
      return;
    }
    if (!setServerBase(normalized)) {
      setError("保存失败（浏览器存储不可用），请检查后重试");
      return;
    }
    setError(null);
    if (props.onSaved) props.onSaved();
    else window.location.reload();
  };

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-brand">
          <img src="/aprism-logo.png" alt="AperturePrism" className="logo-img" />
          <span>AperturePrism</span>
        </div>
        <p className="login-desc">
          请输入你的 AperturePrism 服务器地址。APP 需要连接到后端才能登录与工作；
          若使用官方托管实例，请填写对应域名。
        </p>
        <form className="login" onSubmit={submit}>
          <div>
            <label htmlFor="server-base" style={{ display: "block", marginBottom: 6, fontWeight: 600 }}>
              服务器地址
            </label>
            <input
              id="server-base"
              type="url"
              inputMode="url"
              autoComplete="url"
              placeholder="https://review.example.com"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              required
            />
          </div>
          {error ? (
            <p className="state state-error" role="alert">{error}</p>
          ) : null}
          <button type="submit" className="btn btn-primary btn-block">
            保存并继续
          </button>
        </form>
        <p className="login-desc faint" style={{ marginTop: 12, fontSize: 12 }}>
          建议使用 HTTPS 地址；保存后可在登录页「服务器地址」处修改。
          {hasApiBase() ? " 当前已配置。" : ""}
        </p>
      </div>
    </div>
  );
}
