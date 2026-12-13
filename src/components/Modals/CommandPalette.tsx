import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownUp,
  Plus,
  Search,
  Server,
  Settings,
  Terminal,
  Wrench,
  Zap,
} from "lucide-react";
import { useAppStore } from "../../store/useAppStore";

interface PaletteItem {
  id: string;
  group: string;
  title: string;
  subtitle: string;
  icon: React.ReactNode;
  run: () => void;
}

export const CommandPalette: React.FC = () => {
  const open = useAppStore((s) => s.commandPaletteOpen);
  const setOpen = useAppStore((s) => s.setCommandPaletteOpen);
  const sessions = useAppStore((s) => s.sessions);
  const localShells = useAppStore((s) => s.localShells);
  const quickCommands = useAppStore((s) => s.quickCommands);

  const openSshTab = useAppStore((s) => s.openSshTab);
  const openLocalTab = useAppStore((s) => s.openLocalTab);
  const sendQuickCommand = useAppStore((s) => s.sendQuickCommand);
  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const setNetToolboxOpen = useAppStore((s) => s.setNetToolboxOpen);
  const setTransferModalOpen = useAppStore((s) => s.setTransferModalOpen);
  const setSettingsModalOpen = useAppStore((s) => s.setSettingsModalOpen);

  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setSelectedIdx(0);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];

    for (const s of sessions) {
      list.push({
        id: `ssh-${s.id}`,
        group: "SSH 主机",
        title: s.name,
        subtitle: `${s.username}@${s.host}:${s.port}`,
        icon: <Server className="w-4 h-4 text-sky-500" />,
        run: () => void openSshTab(s.id),
      });
    }

    for (const sh of localShells) {
      list.push({
        id: `local-${sh.program}`,
        group: "本地终端",
        title: sh.name,
        subtitle: sh.program,
        icon: <Terminal className="w-4 h-4 text-emerald-500" />,
        run: () => void openLocalTab(sh),
      });
    }

    for (const qc of quickCommands) {
      list.push({
        id: `qc-${qc.id}`,
        group: "快捷指令",
        title: qc.name,
        subtitle: qc.command,
        icon: <Zap className="w-4 h-4 text-amber-500" />,
        run: () => void sendQuickCommand(qc, false),
      });
    }

    list.push(
      {
        id: "act-new-ssh",
        group: "快捷操作",
        title: "新建 SSH 主机",
        subtitle: "添加远程服务器配置",
        icon: <Plus className="w-4 h-4 text-sky-500" />,
        run: () => openSessionModal(null),
      },
      {
        id: "act-net-tools",
        group: "快捷操作",
        title: "打开网络诊断工具箱",
        subtitle: "TCPing / ICMP Ping / 端口扫描 / IP 归属地",
        icon: <Wrench className="w-4 h-4 text-indigo-500" />,
        run: () => setNetToolboxOpen(true),
      },
      {
        id: "act-transfers",
        group: "快捷操作",
        title: "打开上下载传输管理窗口",
        subtitle: "查看传输进度、取消或重试任务",
        icon: <ArrowDownUp className="w-4 h-4 text-emerald-500" />,
        run: () => setTransferModalOpen(true),
      },
      {
        id: "act-settings",
        group: "快捷操作",
        title: "打开偏好设置、备份与安全中心",
        subtitle: "主题切换、加密备份、导入 ~/.ssh/config",
        icon: <Settings className="w-4 h-4 text-slate-400" />,
        run: () => setSettingsModalOpen(true),
      }
    );

    const q = query.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (i) =>
        i.title.toLowerCase().includes(q) ||
        i.subtitle.toLowerCase().includes(q) ||
        i.group.toLowerCase().includes(q)
    );
  }, [
    sessions,
    localShells,
    quickCommands,
    query,
    openSshTab,
    openLocalTab,
    sendQuickCommand,
    openSessionModal,
    setNetToolboxOpen,
    setTransferModalOpen,
    setSettingsModalOpen,
  ]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  if (!open) return null;

  const execute = (item?: PaletteItem) => {
    if (!item) return;
    setOpen(false);
    item.run();
  };

  return (
    <div
      onMouseDown={() => setOpen(false)}
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] bg-black/45 dark:bg-black/65 backdrop-blur-xs p-4"
    >
      <div
        onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-xl rounded-xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700/90 shadow-2xl overflow-hidden flex flex-col"
      >
        <div className="px-3.5 py-2.5 border-b border-slate-200 dark:border-slate-800 flex items-center gap-2.5">
          <Search className="w-4 h-4 text-slate-400 shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelectedIdx((i) => Math.min(items.length - 1, i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelectedIdx((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                execute(items[selectedIdx]);
              } else if (e.key === "Escape") {
                setOpen(false);
              }
            }}
            placeholder="快速连接主机、执行快捷指令或打开功能... (↑↓选择 / Enter确认)"
            className="flex-1 bg-transparent text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 outline-none"
          />
          <kbd className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-slate-100 dark:bg-slate-800 text-slate-500 border border-slate-200 dark:border-slate-700">
            ESC
          </kbd>
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-1.5 space-y-0.5">
          {items.length === 0 ? (
            <div className="py-10 text-center text-xs text-slate-400">未找到匹配项</div>
          ) : (
            items.map((item, idx) => {
              const active = idx === selectedIdx;
              return (
                <button
                  key={item.id}
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => execute(item)}
                  className={`w-full px-3 py-2 rounded-lg text-left flex items-center gap-3 transition-colors ${
                    active
                      ? "bg-sky-500/15 text-slate-900 dark:text-white"
                      : "text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/60"
                  }`}
                >
                  <span className="shrink-0">{item.icon}</span>
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium truncate">{item.title}</div>
                    <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 truncate">
                      {item.subtitle}
                    </div>
                  </div>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500 shrink-0">
                    {item.group}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
