import { DropdownMenu as RDM } from "radix-ui";
import type { ComponentProps } from "react";
import { Check } from "lucide-react";
import { cn } from "./cn";

export const Menu = RDM.Root;
export const MenuTrigger = RDM.Trigger;

/** 下拉菜单内容：统一表面色、圆角与进出场动画，挂到 body 的 Portal 上。 */
export function MenuContent({
  className,
  align = "start",
  sideOffset = 6,
  ...props
}: ComponentProps<typeof RDM.Content>) {
  return (
    <RDM.Portal>
      <RDM.Content
        align={align}
        sideOffset={sideOffset}
        className={cn(
          "rd-content z-50 min-w-44 rounded-xl border border-line bg-surface p-1 shadow-[var(--rd-elev)] outline-none",
          className,
        )}
        {...props}
      />
    </RDM.Portal>
  );
}

export function MenuLabel({
  className,
  ...props
}: ComponentProps<typeof RDM.Label>) {
  return (
    <RDM.Label
      className={cn(
        "px-2 pt-1.5 pb-1 text-[11px] font-semibold tracking-wider text-faint uppercase",
        className,
      )}
      {...props}
    />
  );
}

export function MenuItem({
  className,
  ...props
}: ComponentProps<typeof RDM.Item>) {
  return (
    <RDM.Item
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-text outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-40 data-[highlighted]:bg-surface-2",
        className,
      )}
      {...props}
    />
  );
}

export function MenuCheckboxItem({
  className,
  children,
  ...props
}: ComponentProps<typeof RDM.CheckboxItem>) {
  return (
    <RDM.CheckboxItem
      className={cn(
        "group/check flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-text outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-40 data-[highlighted]:bg-surface-2",
        className,
      )}
      {...props}
    >
      <span className="flex size-3.5 items-center justify-center rounded border border-line-strong bg-surface-2 group-data-[state=checked]/check:border-accent group-data-[state=checked]/check:bg-accent group-data-[state=checked]/check:text-accent-fg">
        <RDM.ItemIndicator>
          <Check className="size-3" aria-hidden="true" />
        </RDM.ItemIndicator>
      </span>
      {children}
    </RDM.CheckboxItem>
  );
}

export function MenuSeparator({
  className,
  ...props
}: ComponentProps<typeof RDM.Separator>) {
  return (
    <RDM.Separator
      className={cn("my-1 h-px bg-line", className)}
      {...props}
    />
  );
}