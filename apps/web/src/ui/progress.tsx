import { cn } from "./cn";

/** 进度条：`value` 为 0 到 1；不传表示进度未知，显示流动条。 */
export function Progress({
  value,
  label,
  className,
}: {
  value?: number | null;
  label: string;
  className?: string;
}) {
  const known = typeof value === "number" && Number.isFinite(value);
  const pct = known ? Math.round(Math.min(Math.max(value, 0), 1) * 100) : undefined;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(pct === undefined ? {} : { "aria-valuenow": pct })}
      className={cn("h-1.5 w-full overflow-hidden rounded-full bg-surface-2", className)}
    >
      <div
        className={cn(
          "h-full rounded-full bg-[var(--rd-accent)] transition-[width] duration-300",
          pct === undefined && "w-1/3 animate-[rd-pulse_1.4s_ease-in-out_infinite]",
        )}
        style={pct === undefined ? undefined : { width: `${pct}%` }}
      />
    </div>
  );
}
