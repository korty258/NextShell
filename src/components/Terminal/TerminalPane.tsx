import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import { RefreshCw, Search, X, ChevronUp, ChevronDown, AlertCircle } from "lucide-react";
import { api } from "../../lib/ipc";
import { resolveTerminalTheme } from "../../lib/themes";
import { subscribeTerminalOutput, useAppStore } from "../../store/useAppStore";
import type { TerminalTab } from "../../types";
import { isComposingKey } from "../Modals/useDialogIsolation";
import { bindTerminalInteractions, terminalSessionConnected } from "./bindTerminalInteractions";
import { bindTerminalData } from "./bindTerminalData";
import type { TerminalMenuRequest } from "./TerminalContextMenu";

interface TerminalPaneProps {
  tab: TerminalTab;
  isFocused: boolean;
  onFocus: () => void;
  setMenu: React.Dispatch<React.SetStateAction<TerminalMenuRequest | null>>;
}

export const TerminalPane: React.FC<TerminalPaneProps> = ({
  tab, isFocused, onFocus, setMenu,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);

  const preferences = useAppStore((s) => s.preferences);
  const systemDark = useAppStore((s) => s.systemDark);
  const updateTabSize = useAppStore((s) => s.updateTabSize);
  const reconnectTab = useAppStore((s) => s.reconnectTab);
  const isDark =
    preferences.ui_theme === "dark" || (preferences.ui_theme === "system" && systemDark);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const find = useCallback((toggle: boolean) => {
    setSearchOpen((open) => !toggle || !open);
    if (!toggle) searchInputRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  // Initialize xterm instance once per backend tab id
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (tab.id.startsWith("connecting-")) {
      return bindTerminalInteractions(el, null, tab.id, setMenu, find).dispose;
    }

    const theme = resolveTerminalTheme(preferences.theme_id, isDark);
    const term = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      cursorStyle: (preferences.cursor_style as "bar" | "block" | "underline") || "bar",
      fontFamily: preferences.font_family,
      fontSize: preferences.font_size,
      lineHeight: preferences.line_height,
      scrollback: 10000,
      theme: theme.xterm,
    });

    const fit = new FitAddon();
    const search = new SearchAddon();
    const links = new WebLinksAddon();
    const unicode = new Unicode11Addon();

    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(links);
    term.loadAddon(unicode);
    term.unicode.activeVersion = "11";

    term.open(el);
    const transport = bindTerminalData(term, {
      canWrite: () => termRef.current === term && el.isConnected && terminalSessionConnected(tab.id),
      canSendUserInput: () => interactions.canSendUserInput(),
      write: async (data, userInput) => {
        await api.terminalWrite(tab.id, data);
        if (userInput && tab.protocol === "ssh" && (data.includes("\r") || data.includes("\n"))) {
          useAppStore.getState().scheduleProbeTerminalCwd(tab.id);
        }
      },
    });
    const interactions = bindTerminalInteractions(el, term, tab.id, setMenu, find, transport.paste);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      // Canvas renderer fallback is automatic
    }

    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    const doFit = () => {
      if (!el.clientWidth || !el.clientHeight) return;
      try {
        fit.fit();
        if (term.cols > 0 && term.rows > 0) {
          updateTabSize(tab.id, term.cols, term.rows);
          void api.terminalResize(tab.id, term.cols, term.rows).catch(() => {});
        }
      } catch {
        // Ignore fit while hidden
      }
    };

    // Fit on next paint
    let fitFrame = requestAnimationFrame(doFit);

    const unsub = subscribeTerminalOutput(tab.id, (bytes) => {
      term.write(bytes);
    });

    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(doFit);
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      cancelAnimationFrame(fitFrame);
      unsub();
      transport.dispose();
      interactions.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, setMenu, find]);

  // Dynamically apply preference changes without recreating PTY
  useEffect(() => {
    const term = termRef.current;
    const el = containerRef.current;
    if (!term || !el) return;
    const theme = resolveTerminalTheme(preferences.theme_id, isDark);
    term.options.theme = theme.xterm;
    term.options.fontFamily = preferences.font_family;
    term.options.fontSize = preferences.font_size;
    term.options.lineHeight = preferences.line_height;
    term.options.cursorStyle =
      (preferences.cursor_style as "bar" | "block" | "underline") || "bar";
    const frame = requestAnimationFrame(() => {
      if (!el.clientWidth || !el.clientHeight) return;
      try {
        fitRef.current?.fit();
        if (term.cols > 0 && term.rows > 0) {
          updateTabSize(tab.id, term.cols, term.rows);
          void api.terminalResize(tab.id, term.cols, term.rows).catch(() => {});
        }
      } catch {
        // ignore
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [
    preferences.theme_id, preferences.font_family, preferences.font_size, preferences.line_height,
    preferences.cursor_style, isDark, tab.id, updateTabSize,
  ]);

  useEffect(() => {
    if (isFocused) {
      termRef.current?.focus();
    }
  }, [isFocused]);

  const theme = resolveTerminalTheme(preferences.theme_id, isDark);

  return (
    <div
      className={`relative flex-1 h-full w-full overflow-hidden flex flex-col ${
        isFocused ? "ring-1 ring-sky-500/40" : ""
      }`}
      style={{ backgroundColor: theme.xterm.background }}
    >
      {/* Floating terminal search bar */}
      {searchOpen && (
        <div className="absolute top-2 right-3 z-20 flex items-center gap-1 bg-slate-900/95 border border-slate-700/80 rounded-lg px-2 py-1 shadow-xl backdrop-blur">
          <Search className="w-3.5 h-3.5 text-slate-400" />
          <input
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              searchRef.current?.findNext(e.target.value);
            }}
            onKeyDown={(e) => {
              if (isComposingKey(e.nativeEvent)) return;
              if (e.key === "Enter") {
                if (e.shiftKey) searchRef.current?.findPrevious(searchQuery);
                else searchRef.current?.findNext(searchQuery);
              } else if (e.key === "Escape") {
                setSearchOpen(false);
                termRef.current?.focus();
              }
            }}
            placeholder="搜索终端输出..."
            className="bg-transparent text-xs text-slate-100 outline-none w-44 px-1"
          />
          <button
            onClick={() => searchRef.current?.findPrevious(searchQuery)}
            className="p-1 hover:bg-slate-800 rounded text-slate-300"
            title="上一个"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => searchRef.current?.findNext(searchQuery)}
            className="p-1 hover:bg-slate-800 rounded text-slate-300"
            title="下一个"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => {
              setSearchOpen(false);
              termRef.current?.focus();
            }}
            className="p-1 hover:bg-slate-800 rounded text-slate-400"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Connecting / Error / Closed Overlay */}
      {tab.status === "connecting" && (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center bg-slate-950/80 backdrop-blur-sm gap-3">
          <div className="w-8 h-8 rounded-full border-2 border-sky-400 border-t-transparent animate-spin" />
          <div className="text-sm text-slate-200">正在建立 SSH 安全连接...</div>
          <div className="text-xs text-slate-400 font-mono">{tab.subtitle}</div>
        </div>
      )}

      {(tab.status === "error" || tab.status === "closed") && (
        <div className="absolute bottom-4 right-4 z-10 flex items-center gap-3 bg-slate-900/95 border border-slate-700 rounded-lg px-3.5 py-2.5 shadow-xl">
          <AlertCircle
            className={`w-4 h-4 shrink-0 ${
              tab.status === "error" ? "text-rose-400" : "text-amber-400"
            }`}
          />
          <div className="text-xs">
            <div className="font-medium text-slate-100">
              {tab.status === "error" ? "连接中断" : "会话已结束"}
            </div>
            {tab.errorMessage && (
              <div className="text-slate-400 max-w-xs truncate">{tab.errorMessage}</div>
            )}
          </div>
          <button
            onClick={() => void reconnectTab(tab.id)}
            className="flex items-center gap-1.5 px-2.5 py-1 text-xs rounded bg-sky-600 hover:bg-sky-500 text-white font-medium transition-colors"
          >
            <RefreshCw className="w-3 h-3" />
            重连
          </button>
        </div>
      )}

      <div
        ref={containerRef}
        className="flex-1 w-full h-full overflow-hidden"
        onMouseDown={(event) => {
          if (event.button === 0) onFocus();
        }}
      />
    </div>
  );
};
