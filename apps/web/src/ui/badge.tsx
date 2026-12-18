import type { ReactNode } from "react";
import { cn } from "./cn";

export type Tone =
  | "ok"
  | "warn"
  | "err"
  | "info"
  | "violet"
  | "accent"
  | "neutral";

const TONE_CLASS: Record<Tone, string> = {
  ok: "border-ok/25 bg-ok/10 text-ok",
  warn: "border-warn/25 bg-warn/10 text-warn",
  err: "border-err/25 bg-err/10 text-err",
  info: "border-info/25 bg-info/10 text-info",
  violet: "border-violet/25 bg-violet/10 text-violet",
  accent: "border-accent/25 bg-accent/10 text-accent",
  neutral: "border-line bg-surface-2 text-muted",
};

/** 语义徽标：tone 统一控制颜色；dot 用于状态（小圆点 + 文案）。 */
export function Badge({
  tone = "neutral",
  dot = false,
  className,
  children,
}: {
  tone?: Tone;
  dot?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] leading-4 font-medium",
        TONE_CLASS[tone],
        className,
      )}
    >
      {dot ? <span aria-hidden="true" className="size-1.5 rounded-full bg-current" /> : null}
      {children}
    </span>
  );
}

const STATUS_TONE: Record<string, Tone> = {
  running: "info",
  leased: "info",
  publishing: "violet",
  queued: "warn",
  completed: "ok",
  failed: "err",
  retry_wait: "violet",
  canceled: "neutral",
};

/** 状态文案：界面显示中文，原始枚举保留在 title 里方便对照后端日志。 */
export const STATUS_LABEL: Record<string, string> = {
  queued: "排队中",
  leased: "已领取",
  running: "运行中",
  publishing: "发布中",
  completed: "已完成",
  failed: "失败",
  retry_wait: "待重试",
  canceled: "已取消",
  canceled_by_user: "用户取消",
};

export function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status;
}

/** 任务状态徽标（颜色按状态映射，文案走中文映射）。 */
export function StatusPill({ status }: { status: string }) {
  return (
    <Badge tone={STATUS_TONE[status] ?? "neutral"} dot>
      <span title={status}>{statusLabel(status)}</span>
    </Badge>
  );
}

const TYPE_TONE: Record<string, Tone> = {
  issue_analysis: "info",
  pr_review: "violet",
  repository_index: "neutral",
};

const TYPE_LABEL: Record<string, string> = {
  issue_analysis: "Issue",
  pr_review: "PR",
  repository_index: "索引",
};

export function TypeChip({ type }: { type: string }) {
  return (
    <Badge tone={TYPE_TONE[type] ?? "neutral"} className="rounded-md">
      {TYPE_LABEL[type] ?? type}
    </Badge>
  );
}

/** 单色等宽小标签（策略版本等）。 */
export function MonoTag({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-md border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] leading-4 text-muted",
        className,
      )}
    >
      {children}
    </span>
  );
}