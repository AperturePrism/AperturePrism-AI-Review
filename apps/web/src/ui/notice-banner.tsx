import type { ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Info, X, XCircle } from "lucide-react";
import { cn } from "./cn";

export type NoticeTone = "info" | "ok" | "warn" | "err";

const TONE_CLASS: Record<NoticeTone, string> = {
  info: "border-info/25 bg-info/8",
  ok: "border-ok/25 bg-ok/8",
  warn: "border-warn/25 bg-warn/8",
  err: "border-err/25 bg-err/8",
};

const TONE_ICON: Record<NoticeTone, ReactNode> = {
  info: <Info className="size-4 text-info" aria-hidden="true" />,
  ok: <CheckCircle2 className="size-4 text-ok" aria-hidden="true" />,
  warn: <AlertTriangle className="size-4 text-warn" aria-hidden="true" />,
  err: <XCircle className="size-4 text-err" aria-hidden="true" />,
};

/**
 * 顶部提示横幅（NoticeBanner）。
 *
 * 设计约束：
 * - 始终是一张有圆角、有边框的卡片，不再贴屏幕/内容区边缘；
 * - `sticky` 时吸附在顶栏下方并留出 8px 呼吸位，同时在顶部叠加 APP 安全区
 *   `env(safe-area-inset-top)`，Android / iOS WebView 里不会被状态栏或刘海压住；
 * - 文案超过两行时自动换行，关闭按钮与操作按钮保持在首行对齐。
 */
export function NoticeBanner({
  tone = "info",
  title,
  children,
  action,
  onDismiss,
  dismissLabel = "关闭提示",
  sticky = false,
  className,
}: {
  tone?: NoticeTone;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  sticky?: boolean;
  className?: string;
}) {
  return (
    <div
      role={tone === "err" ? "alert" : "status"}
      className={cn(
        "rd-notice-banner flex w-full items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-[13px] leading-relaxed backdrop-blur-md",
        TONE_CLASS[tone],
        sticky &&
          "sticky z-10 top-[calc(3.25rem+env(safe-area-inset-top,0px)+0.5rem)]",
        className,
      )}
    >
      <span className="mt-0.5 flex shrink-0 items-center">{TONE_ICON[tone]}</span>
      <div className="min-w-0 flex-1">
        {title ? <div className="font-medium text-text">{title}</div> : null}
        {children ? (
          <div className={cn("text-muted", title && "mt-0.5 text-xs")}>{children}</div>
        ) : null}
      </div>
      {action ? <div className="flex shrink-0 items-center self-center">{action}</div> : null}
      {onDismiss ? (
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          className="-mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-surface-2 hover:text-text"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}
