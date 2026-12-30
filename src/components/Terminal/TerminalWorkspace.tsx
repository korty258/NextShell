import React, { useState } from "react";
import {
  Columns2,
  Plus,
  Rows2,
  Server,
  Square,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { useAppStore } from "../../store/useAppStore";
import { SftpPanel } from "../Sftp/SftpPanel";
import { TerminalPane } from "./TerminalPane";
import { TerminalContextMenu, type TerminalMenuRequest } from "./TerminalContextMenu";

export const TerminalWorkspace: React.FC = () => {
  const tabs = useAppStore((s) => s.tabs);
  const activeTabId = useAppStore((s) => s.activeTabId);
  const splitMode = useAppStore((s) => s.splitMode);
  const secondaryTabId = useAppStore((s) => s.secondaryTabId);
  const localShells = useAppStore((s) => s.localShells);
  const sftpOpen = useAppStore((s) => s.sftpOpen);
  const [terminalMenu, setTerminalMenu] = useState<TerminalMenuRequest | null>(null);

  const setActiveTab = useAppStore((s) => s.setActiveTab);
  const setSecondaryTab = useAppStore((s) => s.setSecondaryTab);
  const setSplitMode = useAppStore((s) => s.setSplitMode);
  const closeTab = useAppStore((s) => s.closeTab);
  const openLocalTab = useAppStore((s) => s.openLocalTab);
  const openSessionModal = useAppStore((s) => s.openSessionModal);

  const secondaryTab =
    splitMode !== "none" && secondaryTabId !== activeTabId
      ? tabs.find((t) => t.id === secondaryTabId) ?? null
      : null;
  const sideBySide = splitMode === "vertical";
  const mainCell = secondaryTab && sideBySide ? "col-start-1 row-start-1 row-span-2" : "col-start-1 row-start-1";
  const splitCell = sideBySide ? "col-start-2 row-start-2 border-l border-slate-200 dark:border-slate-800" : "col-start-1 row-start-3";
  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;
  const showSftp =
    sftpOpen && activeTab && activeTab.protocol === "ssh" && activeTab.status === "connected";

  return (
    <div className="flex-1 flex flex-col min-w-0 h-full bg-slate-50 dark:bg-[#0b0f17]">
      {/* Tab Bar */}
      <div className="h-10 bg-white dark:bg-[#0f141e] border-b border-slate-200 dark:border-slate-800/90 flex items-center px-1.5 gap-1 shrink-0">
        <div className="flex-1 flex items-center gap-1 overflow-x-auto no-scrollbar">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const isSecondary = splitMode !== "none" && tab.id === secondaryTabId;
            return (
              <div
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`group flex items-center gap-2 h-8 px-2.5 rounded-md cursor-pointer text-xs transition-colors max-w-[200px] shrink-0 border ${
                  isActive
                    ? "bg-slate-100 dark:bg-slate-800/90 text-slate-900 dark:text-slate-100 border-slate-300 dark:border-slate-700/80"
                    : isSecondary
                    ? "bg-sky-50 dark:bg-slate-800/40 text-slate-800 dark:text-slate-200 border-sky-400/50 dark:border-sky-500/30"
                    : "text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/50 hover:text-slate-900 dark:hover:text-slate-200 border-transparent"
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    tab.status === "connected"
                      ? "bg-emerald-500 dark:bg-emerald-400"
                      : tab.status === "connecting"
                      ? "bg-sky-500 dark:bg-sky-400 animate-pulse"
                      : tab.status === "error"
                      ? "bg-rose-500"
                      : "bg-slate-400 dark:bg-slate-500"
                  }`}
                />
                {tab.protocol === "ssh" ? (
                  <Server className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0" />
                ) : (
                  <TerminalIcon className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                )}
                <span className="truncate font-medium">{tab.title}</span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    void closeTab(tab.id);
                  }}
                  className="p-0.5 rounded opacity-60 group-hover:opacity-100 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white ml-auto"
                  title="关闭标签"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}

          <button
            onClick={() => void openLocalTab(localShells[0])}
            className="h-7 w-7 flex items-center justify-center rounded-md text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
            title="新建本地终端"
          >
            <Plus className="w-4 h-4" />
          </button>
        </div>

        {/* Split Controls */}
        <div className="flex items-center gap-0.5 pl-2 border-l border-slate-200 dark:border-slate-800 shrink-0">
          <button
            onClick={() => setSplitMode("none")}
            className={`p-1.5 rounded ${
              splitMode === "none"
                ? "bg-slate-200/80 dark:bg-slate-800 text-sky-600 dark:text-sky-400"
                : "text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-slate-200"
            }`}
            title="单窗口模式"
          >
            <Square className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setSplitMode("vertical")}
            disabled={tabs.length < 2}
            className={`p-1.5 rounded disabled:opacity-35 ${
              splitMode === "vertical"
                ? "bg-slate-200/80 dark:bg-slate-800 text-sky-600 dark:text-sky-400"
                : "text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-slate-200"
            }`}
            title="左右分屏（需至少 2 个标签）"
          >
            <Columns2 className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => setSplitMode("horizontal")}
            disabled={tabs.length < 2}
            className={`p-1.5 rounded disabled:opacity-35 ${
              splitMode === "horizontal"
                ? "bg-slate-200/80 dark:bg-slate-800 text-sky-600 dark:text-sky-400"
                : "text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800/60 hover:text-slate-900 dark:hover:text-slate-200"
            }`}
            title="上下分屏（需至少 2 个标签）"
          >
            <Rows2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Terminal Panes */}
      {tabs.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-4 text-slate-500 dark:text-slate-400 p-8">
          <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-sky-500/15 to-indigo-500/15 border border-sky-500/30 flex items-center justify-center">
            <TerminalIcon className="w-7 h-7 text-sky-600 dark:text-sky-400" />
          </div>
          <div className="text-center space-y-1">
            <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              欢迎使用 NextShell
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              从左侧选择本地 Shell 或 SSH 主机，或点击下方按钮快速开始
            </p>
          </div>
          <div className="flex items-center gap-2.5 pt-2">
            <button
              onClick={() => void openLocalTab(localShells[0])}
              className="px-3.5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium flex items-center gap-1.5 transition-colors shadow-sm"
            >
              <TerminalIcon className="w-3.5 h-3.5" />
              新建本地终端
            </button>
            <button
              onClick={() => openSessionModal(null)}
              className="px-3.5 py-2 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-xs font-medium flex items-center gap-1.5 transition-colors shadow-sm"
            >
              <Server className="w-3.5 h-3.5" />
              添加 SSH 主机
            </button>
          </div>
        </div>
      ) : (
        <div
          className={`flex-1 min-h-0 grid relative ${
            secondaryTab
              ? sideBySide
                ? "grid-cols-2 grid-rows-[auto_minmax(0,1fr)]"
                : "grid-cols-1 grid-rows-[minmax(0,1fr)_auto_minmax(0,1fr)]"
              : "grid-cols-1 grid-rows-1"
          }`}
        >
          {/* A session keeps the same xterm and output subscription in either pane. */}
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const inSplit = tab.id === secondaryTab?.id;
            return (
              <div
                key={tab.id}
                className={`min-h-0 min-w-0 relative ${inSplit ? splitCell : mainCell}`}
                style={{ display: isActive || inSplit ? "flex" : "none" }}
              >
                <TerminalPane
                  tab={tab}
                  isFocused={isActive}
                  onFocus={() => setActiveTab(tab.id)}
                  setMenu={setTerminalMenu}
                />
              </div>
            );
          })}

          {secondaryTab && (
            <div
              className={`min-w-0 ${sideBySide ? "col-start-2 row-start-1 border-l" : "col-start-1 row-start-2 border-t"} border-slate-200 dark:border-slate-700/80`}
            >
              <div className="h-7 px-2 bg-slate-100 dark:bg-slate-900/90 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-[11px] text-slate-700 dark:text-slate-300 shrink-0">
                <div className="flex items-center gap-2">
                  <span className="text-slate-500">分屏会话:</span>
                  <select
                    value={secondaryTab.id}
                    onChange={(e) => setSecondaryTab(e.target.value)}
                    className="bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded px-1.5 py-0.5 text-[11px] text-slate-800 dark:text-slate-200 outline-none"
                  >
                    {tabs
                      .filter((t) => t.id !== activeTabId)
                      .map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.title} ({t.subtitle})
                        </option>
                      ))}
                  </select>
                </div>
                <button
                  onClick={() => setSplitMode("none")}
                  className="p-0.5 rounded hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
                  title="关闭分屏"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Integrated Bottom SFTP Drawer (auto-bound to active SSH session) */}
      {showSftp && activeTab && <SftpPanel tabId={activeTab.id} />}
      {terminalMenu && <TerminalContextMenu request={terminalMenu} />}
    </div>
  );
};
