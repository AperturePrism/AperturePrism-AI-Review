import type { ReactNode } from "react";
import { AlertTriangle, Inbox, RotateCw } from "lucide-react";
import { Button } from "./button";
import { cn } from "./cn";

/** 空态：图标 + 标题 + 可选说明。 */
export function Empty({
  icon,
  title,
  hint,
  className,
}: {
  icon?: ReactNode;
  title: string;
  hint?: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-2 px-4 py-12 text-center",
        className,
      )}
    >
      <span className="flex size-10 items-center justify-center rounded-xl border border-line bg-surface-2 text-faint">
        {icon ?? <Inbox className="size-5" aria-hidden="true" />}
      </span>
      <div className="text-sm font-medium text-text">{title}</div>
      {hint ? <div className="max-w-md text-xs text-faint">{hint}</div> : null}
    </div>
  );
}

/** 统一加载失败面板：错误信息 + 可选重试。 */
export function ErrorPanel({
  error,
  onRetry,
  className,
}: {
  error: string;
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-3 rounded-xl border border-err/25 bg-err/8 px-4 py-3",
        className,
      )}
    >
      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-err/15 text-err">
        <AlertTriangle className="size-4" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-text">加载失败</div>
        <p className="mt-0.5 text-xs break-words text-muted">{error}</p>
      </div>
      {onRetry ? (
        <Button size="sm" onClick={onRetry} className="shrink-0">
          <RotateCw className="size-3.5" aria-hidden="true" />
          重试
        </Button>
      ) : null}
    </div>
  );
}

/** 列表加载骨架。 */
export function LoadingRows({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("flex flex-col gap-2", className)} aria-busy="true">
      {Array.from({ length: rows }).map((_, index) => (
        <div
          key={index}
          className="h-9 animate-pulse rounded-lg border border-line bg-surface-2"
        />
      ))}
    </div>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return (
    <div
      className={cn("animate-pulse rounded-lg bg-surface-2", className)}
      aria-hidden="true"
    />
  );
}