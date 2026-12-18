import type { ReactNode } from "react";
import { cn } from "./cn";

const TONE_ICON: Record<string, string> = {
  accent: "border-accent/25 bg-accent/10 text-accent",
  info: "border-info/25 bg-info/10 text-info",
  ok: "border-ok/25 bg-ok/10 text-ok",
  warn: "border-warn/25 bg-warn/10 text-warn",
  err: "border-err/25 bg-err/10 text-err",
  violet: "border-violet/25 bg-violet/10 text-violet",
  neutral: "border-line bg-surface-2 text-muted",
};

/** 统计卡：指标数值 + 标签 + 可选图标（统一各页面 KPI 的视觉）。 */
export function StatCard({
  label,
  value,
  tone = "accent",
  icon,
  hint,
  className,
}: {
  label: ReactNode;
  value: ReactNode;
  tone?: keyof typeof TONE_ICON;
  icon?: ReactNode;
  hint?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("rounded-xl border border-line bg-surface px-4 py-3.5", className)}>
      <div className="flex items-center gap-2">
        {icon ? (
          <span
            className={cn(
              "flex size-6 shrink-0 items-center justify-center rounded-md border",
              TONE_ICON[tone] ?? TONE_ICON.accent,
            )}
          >
            {icon}
          </span>
        ) : null}
        <span className="truncate text-xs text-muted">{label}</span>
      </div>
      <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-text tabular-nums">
        {value}
      </div>
      {hint ? <div className="mt-1 text-[11px] text-faint">{hint}</div> : null}
    </div>
  );
}