import { Tooltip as RT } from "radix-ui";
import type { ReactElement, ReactNode } from "react";

export const TooltipProvider = RT.Provider;

/** 轻量提示气泡：仅在桌面 hover/focus 时出现。 */
export function Tooltip({
  label,
  children,
  side = "bottom",
}: {
  label: ReactNode;
  children: ReactElement;
  side?: "top" | "right" | "bottom" | "left";
}) {
  return (
    <RT.Root delayDuration={280}>
      <RT.Trigger asChild>{children}</RT.Trigger>
      <RT.Portal>
        <RT.Content
          side={side}
          sideOffset={6}
          className="rd-content z-50 rounded-lg border border-line bg-raised px-2 py-1 text-xs text-text shadow-[var(--rd-elev)]"
        >
          {label}
          <RT.Arrow className="fill-[var(--rd-line)]" />
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  );
}