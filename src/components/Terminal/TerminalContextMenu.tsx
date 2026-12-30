import React, { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import {
  ClipboardPaste, Copy, CopyPlus, Eraser, Scan, Search, Settings,
  RotateCw, Unplug,
} from "lucide-react";
import { isComposingKey } from "../Modals/useDialogIsolation";
import { useAppStore } from "../../store/useAppStore";
import { clipboardShortcutLabels } from "./terminalClipboard";

const groups = [
  [
    { id: "copy", label: "复制", icon: Copy },
    { id: "paste", label: "粘贴", icon: ClipboardPaste },
    { id: "copy-paste", label: "复制并粘贴", icon: CopyPlus },
    { id: "select-all", label: "全选", icon: Scan },
  ],
  [
    { id: "find", label: "查找", shortcut: "Ctrl+Shift+F", icon: Search },
    { id: "clear", label: "清空屏幕", icon: Eraser },
  ],
  [
    { id: "reconnect", label: "重新连接", icon: RotateCw },
    { id: "disconnect", label: "断开连接并关闭标签", icon: Unplug },
  ],
  [{ id: "settings", label: "终端设置", icon: Settings }],
] as const;

export type TerminalMenuAction = (typeof groups)[number][number]["id"];

export interface TerminalMenuRequest {
  x: number;
  y: number;
  hasSelection: () => boolean;
  subscribeSelection: (listener: () => void) => () => void;
  isEnabled: (action: TerminalMenuAction) => boolean;
  run: (action: TerminalMenuAction) => void;
  dismiss: (restoreFocus?: boolean) => void;
  holdKeyboardPress: (event: KeyboardEvent) => void;
}

export function handleTerminalMenuKeyDown(
  event: React.KeyboardEvent<HTMLDivElement>, request: TerminalMenuRequest,
) {
  if (isComposingKey(event.nativeEvent)) return;
  const { key, currentTarget } = event;
  const activates = key === "Enter" || key === " " || key === "Spacebar";
  if (!activates && !["ArrowDown", "ArrowUp", "Home", "End", "Escape"].includes(key)) return;
  event.preventDefault();
  event.stopPropagation();
  if (activates || key === "Escape") {
    if (event.repeat) return;
    // Register before clicking or dismissing, since either can restore xterm focus.
    request.holdKeyboardPress(event.nativeEvent);
    if (key === "Escape") request.dismiss(true);
    else if (event.target instanceof HTMLButtonElement) event.target.click();
    return;
  }
  const items = [...currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled")];
  const index = items.findIndex((item) => item === document.activeElement);
  const next = key === "Home" ? 0 : key === "End" ? items.length - 1
    : key === "ArrowDown" ? (index + 1) % items.length
    : index <= 0 ? items.length - 1 : index - 1;
  items[next]?.focus();
}

export function TerminalContextMenu({ request }: { request: TerminalMenuRequest }) {
  const menuRef = useRef<HTMLDivElement>(null);
  const hasSelection = useSyncExternalStore(request.subscribeSelection, request.hasSelection);
  const shortcuts = clipboardShortcutLabels(useAppStore((s) => s.preferences));

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const edge = 4;
    const position = (anchor: number, size: number, limit: number) =>
      Math.max(edge, Math.min(anchor, limit - size - edge));
    const { width, height } = menu.getBoundingClientRect();
    menu.style.left = `${position(request.x, width, window.innerWidth)}px`;
    menu.style.top = `${position(request.y, height, window.innerHeight)}px`;
    (menu.querySelector<HTMLButtonElement>("button:enabled") ?? menu).focus({ preventScroll: true });

    const close = () => request.dismiss(true);
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.contains(event.target)) request.dismiss();
    };
    window.addEventListener("pointerdown", dismissOutside, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", dismissOutside, true);
      window.removeEventListener("resize", close);
    };
  }, [request]);

  return (
    <div
      ref={menuRef}
      data-terminal-menu
      role="menu"
      aria-label="终端操作"
      tabIndex={-1}
      className="fixed left-0 top-0 z-40 w-56 max-w-[calc(100dvw-8px)] max-h-[calc(100dvh-8px)] overflow-auto rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#141c29] p-1 text-xs text-slate-800 dark:text-slate-100 shadow-lg outline-none"
      onContextMenu={(event) => event.preventDefault()}
      onBlur={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) request.dismiss();
      }}
      onKeyDown={(event) => handleTerminalMenuKeyDown(event, request)}
    >
      {groups.map((group, index) => (
        <React.Fragment key={group[0].id}>
          {index > 0 && (
            <div role="separator" className="my-1 border-t border-slate-200 dark:border-slate-700" />
          )}
          {group.map(({ id, label, icon: Icon, ...item }) => {
            const shortcut = id === "copy" || id === "paste"
              ? shortcuts[id]
              : "shortcut" in item ? item.shortcut : null;
            return (
              <button
                key={id}
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={((id === "copy" || id === "copy-paste") && !hasSelection) || !request.isEnabled(id)}
                className="flex h-7 w-full items-center gap-2 rounded px-2 text-left hover:bg-slate-100 focus:bg-slate-100 dark:hover:bg-slate-700/70 dark:focus:bg-slate-700/70 outline-none disabled:opacity-40 disabled:hover:bg-transparent"
                onClick={() => request.run(id)}
              >
                <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="flex-1">{label}</span>
                {shortcut && (
                  <kbd className="font-sans text-[10px] text-slate-500 dark:text-slate-400">{shortcut}</kbd>
                )}
              </button>
            );
          })}
        </React.Fragment>
      ))}
    </div>
  );
}
