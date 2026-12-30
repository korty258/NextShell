import React, { useEffect, useRef } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Activity,
  ArrowDownUp,
  FileCode2,
  FolderOpen,
  PanelLeft,
  Search,
  Settings,
  Terminal as TerminalIcon,
  Wrench,
} from "lucide-react";
import { Sidebar } from "./components/Sidebar/Sidebar";
import { TerminalWorkspace } from "./components/Terminal/TerminalWorkspace";
import { TerminalPasteConfirmModal } from "./components/Terminal/TerminalPasteConfirmModal";
import { MonitorPanel } from "./components/Monitor/MonitorPanel";
import { CodeEditorModal } from "./components/Editor/CodeEditorModal";
import { EditorGuardModal } from "./components/Editor/EditorGuardModal";
import { TransferConflictModal } from "./components/Sftp/TransferConflictModal";
import { TransferManagerModal } from "./components/Sftp/TransferManagerModal";
import { NetworkToolboxModal } from "./components/Tools/NetworkToolboxModal";
import { CommandPalette } from "./components/Modals/CommandPalette";
import { SessionModal } from "./components/Modals/SessionModal";
import { HostKeyModal } from "./components/Modals/HostKeyModal";
import { SettingsModal } from "./components/Modals/SettingsModal";
import { DisableMultilinePasteModal } from "./components/Modals/DisableMultilinePasteModal";
import { UnlockVaultModal } from "./components/Modals/UnlockVaultModal";
import { type ActiveDialog, useDialogIsolation } from "./components/Modals/useDialogIsolation";
import { useAppStore } from "./store/useAppStore";

export const App: React.FC = () => {
  const bootstrap = useAppStore((s) => s.bootstrap);
  const systemDark = useAppStore((s) => s.systemDark);
  const setSystemDark = useAppStore((s) => s.setSystemDark);
  const uiTheme = useAppStore((s) => s.preferences.ui_theme);
  const sidebarOpen = useAppStore((s) => s.sidebarOpen);
  const setSidebarOpen = useAppStore((s) => s.setSidebarOpen);
  const sftpOpen = useAppStore((s) => s.sftpOpen);
  const setSftpOpen = useAppStore((s) => s.setSftpOpen);
  const editorFiles = useAppStore((s) => s.editorFiles);
  const setEditorOpen = useAppStore((s) => s.setEditorOpen);
  const transfers = useAppStore((s) => s.transfers);
  const setTransferModalOpen = useAppStore((s) => s.setTransferModalOpen);
  const setNetToolboxOpen = useAppStore((s) => s.setNetToolboxOpen);
  const setCommandPaletteOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const monitorOpen = useAppStore((s) => s.monitorOpen);
  const setMonitorOpen = useAppStore((s) => s.setMonitorOpen);
  const setSettingsModalOpen = useAppStore((s) => s.setSettingsModalOpen);
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const toast = useAppStore((s) => s.toast);
  const clearToast = useAppStore((s) => s.clearToast);
  const guard = useAppStore((s) => s.editorGuardRequest);
  const conflictId = useAppStore((s) => s.pendingConflicts[0]?.conflict_id);
  const conflictBusy = useAppStore((s) => Boolean(conflictId && s.submittingConflictIds[conflictId]));
  const vaultLocked = useAppStore((s) => s.vaultStatus.locked);
  const hostKey = useAppStore((s) => s.pendingHostKey);
  const terminalPaste = useAppStore((s) => s.terminalPasteRequest);
  const disableMultilinePaste = useAppStore((s) => s.disableMultilinePasteRequest);
  const resolveDisableMultilinePaste = useAppStore((s) => s.resolveDisableMultilinePaste);
  const layersRef = useRef<HTMLDivElement | null>(null);

  // Unlock and fingerprint confirmation are independent of guard saves and conflict IPC.
  const selected: ActiveDialog | null = guard
    ? { layer: "editor-guard", requestId: guard.id, busy: guard.busy }
    : vaultLocked
    ? { layer: "vault", requestId: "vault" }
    : hostKey
    ? { layer: "host-key", requestId: `${hostKey.sessionId}:${hostKey.prompt.fingerprint}` }
    : conflictId
    ? { layer: "transfer-conflict", requestId: conflictId, busy: conflictBusy }
    : disableMultilinePaste !== null
    ? { layer: "paste-preference", requestId: String(disableMultilinePaste) }
    : terminalPaste
    ? { layer: "terminal-paste", requestId: terminalPaste.id }
    : null;
  useDialogIsolation(layersRef, selected);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  // Listen to OS color-scheme changes in real time
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemDark(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [setSystemDark]);

  // Apply resolved dark/light class to <html>
  useEffect(() => {
    const isDark = uiTheme === "dark" || (uiTheme === "system" && systemDark);
    document.documentElement.classList.toggle("dark", isDark);
  }, [uiTheme, systemDark]);

  // Global terminal-safe keyboard shortcuts (Ctrl+Shift+* never steals tmux/bash Ctrl+A..Z)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || !e.ctrlKey || !e.shiftKey || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "p") {
        e.preventDefault();
        useAppStore.getState().setCommandPaletteOpen(!useAppStore.getState().commandPaletteOpen);
      } else if (key === "b") {
        e.preventDefault();
        useAppStore.getState().setSidebarOpen(!useAppStore.getState().sidebarOpen);
      } else if (key === "j") {
        e.preventDefault();
        useAppStore.getState().setSftpOpen(!useAppStore.getState().sftpOpen);
      } else if (key === "m") {
        e.preventDefault();
        useAppStore.getState().setMonitorOpen(!useAppStore.getState().monitorOpen);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // A04-09 / R01-P0-06: Single unified exit path for main window close button & Alt+F4 (StrictMode-safe).
  useEffect(() => {
    let disposed = false;
    let exitApproved = false;
    let destroyInFlight = false;
    let unlisten: (() => void) | null = null;
    const appWindow = getCurrentWindow();

    void appWindow
      .onCloseRequested((event) => {
        if (disposed || exitApproved) return;
        let prevented = false;
        const needsGuard = useAppStore.getState().requestAppExit(() => {
          // If no guard was needed, let Tauri's default close proceed once without destroy().
          if (!prevented) return;
          if (destroyInFlight || exitApproved) return;
          destroyInFlight = true;
          exitApproved = true;
          void appWindow.destroy().catch((err) => {
            // Never leave exit permanently approved if destroy fails.
            exitApproved = false;
            destroyInFlight = false;
            useAppStore
              .getState()
              .showToast("error", `退出窗口失败，已保持应用打开: ${String(err)}`);
          });
        });
        if (needsGuard) {
          prevented = true;
          event.preventDefault();
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const runningTransfers = transfers.filter(
    (t) =>
      t.status !== "completed" &&
      t.status !== "skipped" &&
      t.status !== "cancelled" &&
      t.status !== "failed" &&
      t.status !== "recovery_required"
  ).length;

  return (
    <div ref={layersRef} className="isolate h-screen w-screen text-slate-900 dark:text-slate-200">
    <div data-dialog-layer="workspace" className="relative z-0 h-full w-full flex flex-col bg-slate-50 dark:bg-[#0b0f17] overflow-hidden">
      {/* Top Bar */}
      <header className="h-10 px-3 bg-slate-100 dark:bg-[#0a0e16] border-b border-slate-200 dark:border-slate-800/90 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2.5">
          <button
            onClick={() => setSidebarOpen(!sidebarOpen)}
            className={`p-1.5 rounded-md transition-colors ${
              sidebarOpen
                ? "bg-slate-200/80 dark:bg-slate-800 text-sky-600 dark:text-sky-400"
                : "text-slate-500 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-200"
            }`}
            title="切换侧边栏"
          >
            <PanelLeft className="w-4 h-4" />
          </button>
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded-md bg-gradient-to-br from-sky-500 to-indigo-500 flex items-center justify-center shadow-sm">
              <TerminalIcon className="w-3.5 h-3.5 text-white" />
            </div>
            <span className="text-sm font-bold tracking-tight text-slate-900 dark:text-slate-100">
              NextShell
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setCommandPaletteOpen(true)}
            className="hidden sm:flex items-center gap-2 px-2.5 py-1 rounded-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 hover:border-sky-400 dark:hover:border-slate-700 transition-colors mr-1"
            title="快速连接与命令面板 (Ctrl+Shift+P)"
          >
            <Search className="w-3.5 h-3.5" />
            <span>快速连接...</span>
            <kbd className="text-[10px] font-mono px-1 rounded bg-slate-100 dark:bg-slate-800 text-slate-400">
              Ctrl+Shift+P
            </kbd>
          </button>
          {editorFiles.length > 0 && (
            <button
              onClick={() => setEditorOpen(true)}
              className="px-2.5 py-1 rounded-md text-xs font-medium flex items-center gap-1.5 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-500/30 hover:bg-indigo-500/25 transition-colors"
              title="恢复已打开的代码编辑器"
            >
              <FileCode2 className="w-3.5 h-3.5" />
              <span>编辑器 ({editorFiles.length})</span>
            </button>
          )}
          <button
            onClick={() => setNetToolboxOpen(true)}
            className="px-2.5 py-1 rounded-md text-xs font-medium flex items-center gap-1.5 text-slate-600 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-200 transition-colors"
            title="打开网络诊断工具箱 (TCPing / Ping / 端口扫描 / IP 归属地)"
          >
            <Wrench className="w-3.5 h-3.5" />
            <span>工具箱</span>
          </button>
          <button
            onClick={() => setTransferModalOpen(true)}
            className={`px-2.5 py-1 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors border ${
              runningTransfers > 0
                ? "bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30"
                : "text-slate-600 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-200 border-transparent"
            }`}
            title="打开上下载传输管理窗口"
          >
            <ArrowDownUp className={`w-3.5 h-3.5 ${runningTransfers > 0 ? "animate-pulse" : ""}`} />
            <span>
              传输{runningTransfers > 0 ? ` (${runningTransfers})` : transfers.length > 0 ? ` (${transfers.length})` : ""}
            </span>
          </button>
          <button
            onClick={() => setSftpOpen(!sftpOpen)}
            className={`px-2.5 py-1 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors ${
              sftpOpen
                ? "bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/30"
                : "text-slate-600 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-200 border border-transparent"
            }`}
            title="切换 SFTP 文件管理面板（连接 SSH 时显示）"
          >
            <FolderOpen className="w-3.5 h-3.5" />
            <span>文件</span>
          </button>
          <button
            onClick={() => setMonitorOpen(!monitorOpen)}
            className={`px-2.5 py-1 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors ${
              monitorOpen
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30"
                : "text-slate-600 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-200 border border-transparent"
            }`}
            title="切换实时监控面板"
          >
            <Activity className="w-3.5 h-3.5" />
            <span>监控</span>
          </button>
          <button
            onClick={() => setSettingsModalOpen(true)}
            className="p-1.5 rounded-md text-slate-600 dark:text-slate-400 hover:bg-slate-200/70 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 transition-colors"
            title="设置与安全"
          >
            <Settings className="w-4 h-4" />
          </button>
        </div>
      </header>

      {/* Main Three-Column Workspace */}
      <main
        data-workspace-focus
        tabIndex={-1}
        aria-label="工作区"
        className="flex-1 min-h-0 flex overflow-hidden focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-500"
      >
        {sidebarOpen && <Sidebar />}
        <TerminalWorkspace />
        {monitorOpen && <MonitorPanel />}
      </main>

      {/* Status Bar */}
      <footer className="h-6 px-3 bg-slate-100 dark:bg-[#0a0e16] border-t border-slate-200 dark:border-slate-800/90 flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 shrink-0 font-mono">
        <div className="flex items-center gap-3 min-w-0">
          {activeTab ? (
            <>
              <span className="uppercase px-1.5 rounded bg-slate-200 dark:bg-slate-800 text-sky-700 dark:text-sky-300 text-[10px]">
                {activeTab.protocol}
              </span>
              <span className="truncate text-slate-700 dark:text-slate-300">
                {activeTab.subtitle}
              </span>
              <span className="text-slate-400 dark:text-slate-500">
                {activeTab.cols} × {activeTab.rows}
              </span>
            </>
          ) : (
            <span>就绪</span>
          )}
        </div>
        <div className="flex items-center gap-3 shrink-0 text-[10px] text-slate-500">
          <span>Ctrl+Shift+F 搜索</span>
          <span>UTF-8</span>
          <span>xterm-256color</span>
        </div>
      </footer>

      {/* Toast Notification */}
      {toast && (
        <div
          onClick={clearToast}
          className={`fixed bottom-9 right-4 z-50 px-3.5 py-2 rounded-lg text-xs font-medium shadow-xl border cursor-pointer ${
            toast.type === "error"
              ? "bg-rose-50 dark:bg-rose-950/95 border-rose-300 dark:border-rose-500/50 text-rose-800 dark:text-rose-100"
              : toast.type === "success"
              ? "bg-emerald-50 dark:bg-emerald-950/95 border-emerald-300 dark:border-emerald-500/50 text-emerald-800 dark:text-emerald-100"
              : "bg-white dark:bg-slate-900/95 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100"
          }`}
        >
          {toast.text}
        </div>
      )}

      <div data-workspace-overlays>
        <CodeEditorModal />
        <TransferManagerModal />
        <NetworkToolboxModal />
        <CommandPalette />
        <SessionModal />
        <SettingsModal />
      </div>
    </div>
    <div data-dialog-layer="paste-preference" className={selected?.layer === "paste-preference" ? "relative z-20" : "relative z-10"}>
      {disableMultilinePaste !== null && selected?.layer === "paste-preference" && (
        <DisableMultilinePasteModal
          requestId={disableMultilinePaste}
          onResolve={(approved) => void resolveDisableMultilinePaste(disableMultilinePaste, approved)}
        />
      )}
    </div>
    <div data-dialog-layer="terminal-paste" className={selected?.layer === "terminal-paste" ? "relative z-20" : "relative z-10"}>
      {terminalPaste && selected?.layer === "terminal-paste" && <TerminalPasteConfirmModal request={terminalPaste} />}
    </div>
    <div data-dialog-layer="transfer-conflict" className={selected?.layer === "transfer-conflict" ? "relative z-20" : "relative z-10"}>
      <TransferConflictModal />
    </div>
    <div data-dialog-layer="host-key" className={selected?.layer === "host-key" ? "relative z-20" : "relative z-10"}>
      <HostKeyModal />
    </div>
    <div data-dialog-layer="vault" className={selected?.layer === "vault" ? "relative z-20" : "relative z-10"}>
      <UnlockVaultModal />
    </div>
    <div data-dialog-layer="editor-guard" className={selected?.layer === "editor-guard" ? "relative z-20" : "relative z-10"}>
      <EditorGuardModal />
    </div>
    </div>
  );
};

export default App;
