import { useEffect } from "react";
import { Command } from "cmdk";
import { Dialog } from "radix-ui";
import { Search } from "lucide-react";
import type { NavGroup } from "../lib/navigation";
import { navigate } from "../hooks/useHash";

/**
 * 桌面端命令面板（⌘/Ctrl+K）：输入页面名快速跳转。
 * 只做导航，不改动任何业务数据；移动端不展示入口。
 */
export function CommandPalette({
  nav,
  open,
  onOpenChange,
}: {
  nav: NavGroup[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="rd-overlay fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px]" />
        <Dialog.Content className="rd-content fixed top-[calc(16%_+_var(--safe-top))] left-1/2 z-50 w-[min(560px,calc(100vw_-_24px))] -translate-x-1/2 overflow-hidden rounded-2xl border border-line bg-surface shadow-[var(--rd-elev)] outline-none">
          <Dialog.Title className="sr-only">命令面板</Dialog.Title>
          <Command className="rd-command" label="命令面板">
            <div className="flex items-center gap-2 border-b border-line px-3">
              <Search className="size-4 shrink-0 text-faint" aria-hidden="true" />
              <Command.Input
                autoFocus
                placeholder="跳转到页面…"
                className="h-11 w-full bg-transparent text-sm text-text outline-none placeholder:text-faint"
              />
              <kbd className="rounded border border-line bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-faint">
                ESC
              </kbd>
            </div>
            <Command.List className="rd-scroll max-h-80 overflow-y-auto p-1.5">
              <Command.Empty>没有匹配的页面</Command.Empty>
              {nav.map((group, gi) => (
                <Command.Group key={gi} heading={group.title ?? "主页"}>
                  {group.items.map((item) => {
                    const Icon = item.icon;
                    return (
                      <Command.Item
                        key={item.path}
                        value={item.label}
                        onSelect={() => {
                          onOpenChange(false);
                          navigate(item.path);
                        }}
                      >
                        <Icon size={15} />
                        <span>{item.label}</span>
                        <span className="ml-auto font-mono text-[11px] text-faint">
                          {item.path}
                        </span>
                      </Command.Item>
                    );
                  })}
                </Command.Group>
              ))}
            </Command.List>
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}