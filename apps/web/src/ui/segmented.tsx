import { cn } from "./cn";

export type SegmentedOption<T extends string> = { value: T; label: string };

/**
 * 分段选择器：用于筛选条（类型 / 状态 / 时间窗口）。
 * 按钮使用 aria-pressed 表示选中，键盘与读屏语义与普通按钮一致。
 */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
}: {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(
        "rd-scroll inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-lg border border-line bg-surface-2 p-0.5",
        className,
      )}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              "h-7 shrink-0 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors",
              active
                ? "bg-raised text-text shadow-[inset_0_0_0_1px_var(--rd-line-strong)]"
                : "text-muted hover:text-text",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}