import React, { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  Pencil,
  Play,
  Plus,
  Radio,
  Search,
  Server,
  Terminal,
  Trash2,
  Zap,
} from "lucide-react";
import { useAppStore } from "../../store/useAppStore";
import type { QuickCommand, SessionConfig } from "../../types";

export const Sidebar: React.FC = () => {
  const sidebarTab = useAppStore((s) => s.sidebarTab);
  const setSidebarTab = useAppStore((s) => s.setSidebarTab);
  const groups = useAppStore((s) => s.groups);
  const sessions = useAppStore((s) => s.sessions);
  const localShells = useAppStore((s) => s.localShells);
  const quickCommands = useAppStore((s) => s.quickCommands);
  const splitMode = useAppStore((s) => s.splitMode);

  const openSessionModal = useAppStore((s) => s.openSessionModal);
  const deleteSession = useAppStore((s) => s.deleteSession);
  const upsertGroup = useAppStore((s) => s.upsertGroup);
  const deleteGroup = useAppStore((s) => s.deleteGroup);
  const openLocalTab = useAppStore((s) => s.openLocalTab);
  const openSshTab = useAppStore((s) => s.openSshTab);
  const sendQuickCommand = useAppStore((s) => s.sendQuickCommand);
  const upsertQuickCommand = useAppStore((s) => s.upsertQuickCommand);
  const deleteQuickCommand = useAppStore((s) => s.deleteQuickCommand);

  const [query, setQuery] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [addingGroup, setAddingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [broadcast, setBroadcast] = useState(false);

  const [addingCmd, setAddingCmd] = useState(false);
  const [cmdDraft, setCmdDraft] = useState<QuickCommand>({
    id: "",
    name: "",
    category: "常用运维",
    command: "",
    auto_enter: true,
    description: "",
  });

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.username.toLowerCase().includes(q) ||
        s.tags.some((t) => t.toLowerCase().includes(q))
    );
  }, [sessions, query]);

  const filteredCommands = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return quickCommands;
    return quickCommands.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.command.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q)
    );
  }, [quickCommands, query]);

  const commandsByCategory = useMemo(() => {
    const map = new Map<string, QuickCommand[]>();
    for (const c of filteredCommands) {
      const cat = c.category || "默认";
      const list = map.get(cat) ?? [];
      list.push(c);
      map.set(cat, list);
    }
    return Array.from(map.entries());
  }, [filteredCommands]);

  const handleCreateGroup = async () => {
    const trimmed = newGroupName.trim();
    if (!trimmed) return;
    await upsertGroup({
      id: "",
      name: trimmed,
      parent_id: null,
      color: "#38bdf8",
      order: groups.length,
    });
    setNewGroupName("");
    setAddingGroup(false);
  };

  const handleSaveQuickCmd = async () => {
    if (!cmdDraft.name.trim() || !cmdDraft.command.trim()) return;
    await upsertQuickCommand(cmdDraft);
    setCmdDraft({
      id: "",
      name: "",
      category: "常用运维",
      command: "",
      auto_enter: true,
      description: "",
    });
    setAddingCmd(false);
  };

  const renderSessionRow = (s: SessionConfig) => (
    <div
      key={s.id}
      onDoubleClick={() => void openSshTab(s.id)}
      className="group flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-slate-100 dark:hover:bg-slate-800/75 cursor-pointer transition-colors"
      title={`双击连接 ${s.username}@${s.host}:${s.port}`}
    >
      <Server className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0" />
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">
          {s.name}
        </div>
        <div className="text-[10px] text-slate-500 font-mono truncate">
          {s.username}@{s.host}:{s.port}
        </div>
      </div>
      <div className="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
        <button
          onClick={(e) => {
            e.stopPropagation();
            void openSshTab(s.id);
          }}
          className="p-1 rounded hover:bg-sky-500/15 text-sky-600 dark:text-sky-400"
          title="连接"
        >
          <Play className="w-3 h-3" />
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation();
            openSessionModal(s);
          }}
          className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
          title="编辑"
        >
          <Pencil className="w-3 h-3" />
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation();
            void deleteSession(s.id);
          }}
          className="p-1 rounded hover:bg-rose-500/15 text-slate-500 dark:text-slate-400 hover:text-rose-500 dark:hover:text-rose-400"
          title="删除"
        >
          <Trash2 className="w-3 h-3" />
        </button>
      </div>
    </div>
  );

  return (
    <aside className="w-64 shrink-0 h-full bg-white dark:bg-[#0f141e] border-r border-slate-200 dark:border-slate-800/90 flex flex-col overflow-hidden">
      {/* Mode Switcher */}
      <div className="h-10 px-2 border-b border-slate-200 dark:border-slate-800/90 flex items-center gap-1 shrink-0">
        <button
          onClick={() => setSidebarTab("sessions")}
          className={`flex-1 h-7 rounded-md text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${
            sidebarTab === "sessions"
              ? "bg-slate-100 dark:bg-slate-800 text-sky-600 dark:text-sky-300"
              : "text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-800/40"
          }`}
        >
          <Server className="w-3.5 h-3.5" />
          会话管理
        </button>
        <button
          onClick={() => setSidebarTab("commands")}
          className={`flex-1 h-7 rounded-md text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${
            sidebarTab === "commands"
              ? "bg-slate-100 dark:bg-slate-800 text-amber-600 dark:text-amber-300"
              : "text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 hover:bg-slate-100/70 dark:hover:bg-slate-800/40"
          }`}
        >
          <Zap className="w-3.5 h-3.5" />
          快捷指令
        </button>
      </div>

      {/* Search & Action Row */}
      <div className="p-2 border-b border-slate-200/80 dark:border-slate-800/70 flex items-center gap-1.5 shrink-0">
        <div className="flex-1 flex items-center gap-1.5 bg-slate-50 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 rounded-md px-2 py-1">
          <Search className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500 shrink-0" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={sidebarTab === "sessions" ? "搜索主机 / 标签..." : "搜索快捷指令..."}
            className="w-full bg-transparent text-xs text-slate-800 dark:text-slate-200 placeholder-slate-400 dark:placeholder-slate-500 outline-none"
          />
        </div>
        {sidebarTab === "sessions" ? (
          <>
            <button
              onClick={() => openSessionModal(null)}
              className="p-1.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white transition-colors"
              title="新建 SSH 主机"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setAddingGroup((v) => !v)}
              className="p-1.5 rounded-md bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 transition-colors"
              title="新建分组"
            >
              <FolderPlus className="w-3.5 h-3.5" />
            </button>
          </>
        ) : (
          <button
            onClick={() => setAddingCmd((v) => !v)}
            className="p-1.5 rounded-md bg-amber-600 hover:bg-amber-500 text-white transition-colors"
            title="新增快捷指令"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      {sidebarTab === "sessions" ? (
        <div className="flex-1 overflow-y-auto p-2 space-y-3">
          {addingGroup && (
            <div className="p-2 rounded-md bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 space-y-1.5">
              <input
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && void handleCreateGroup()}
                placeholder="输入新分组名称..."
                autoFocus
                className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded px-2 py-1 text-xs text-slate-900 dark:text-slate-100 outline-none focus:border-sky-500"
              />
              <div className="flex justify-end gap-1.5">
                <button
                  onClick={() => setAddingGroup(false)}
                  className="px-2 py-0.5 text-[11px] rounded text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800"
                >
                  取消
                </button>
                <button
                  onClick={() => void handleCreateGroup()}
                  className="px-2 py-0.5 text-[11px] rounded bg-sky-600 text-white hover:bg-sky-500"
                >
                  创建
                </button>
              </div>
            </div>
          )}

          {/* Local Shells Quick Launch */}
          <div>
            <div className="px-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
              本地终端
            </div>
            <div className="space-y-0.5">
              {localShells.map((sh) => (
                <button
                  key={sh.program}
                  onClick={() => void openLocalTab(sh)}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-left hover:bg-slate-100 dark:hover:bg-slate-800/75 transition-colors"
                >
                  <Terminal className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span className="text-xs text-slate-800 dark:text-slate-200 truncate">
                    {sh.name}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* SSH Groups */}
          <div className="space-y-1.5">
            <div className="px-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
              SSH 主机 ({filteredSessions.length})
            </div>

            {groups.map((grp) => {
              const items = filteredSessions.filter((s) => s.group_id === grp.id);
              const collapsed = !!collapsedGroups[grp.id];
              return (
                <div key={grp.id} className="space-y-0.5">
                  <div
                    onClick={() =>
                      setCollapsedGroups((prev) => ({ ...prev, [grp.id]: !prev[grp.id] }))
                    }
                    className="group flex items-center gap-1.5 px-1.5 py-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800/60 cursor-pointer"
                  >
                    {collapsed ? (
                      <ChevronRight className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500" />
                    ) : (
                      <ChevronDown className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500" />
                    )}
                    <Folder
                      className="w-3.5 h-3.5 shrink-0"
                      style={{ color: grp.color ?? "#38bdf8" }}
                    />
                    <span className="text-xs font-medium text-slate-700 dark:text-slate-300 truncate flex-1">
                      {grp.name}
                    </span>
                    <span className="text-[10px] text-slate-400 dark:text-slate-500 font-mono">
                      {items.length}
                    </span>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void deleteGroup(grp.id);
                      }}
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-rose-500/15 text-slate-400 dark:text-slate-500 hover:text-rose-500 dark:hover:text-rose-400"
                      title="删除分组"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                  {!collapsed && (
                    <div className="pl-3 space-y-0.5">
                      {items.length === 0 ? (
                        <div className="text-[11px] text-slate-400 dark:text-slate-600 px-2 py-1">
                          暂无主机
                        </div>
                      ) : (
                        items.map(renderSessionRow)
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {/* Ungrouped sessions */}
            {filteredSessions.filter((s) => !s.group_id).length > 0 && (
              <div className="space-y-0.5 pt-1">
                <div className="px-1.5 text-[10px] text-slate-400 dark:text-slate-500">未分组</div>
                {filteredSessions.filter((s) => !s.group_id).map(renderSessionRow)}
              </div>
            )}

            {sessions.length === 0 && (
              <button
                onClick={() => openSessionModal(null)}
                className="w-full py-4 border border-dashed border-slate-300 dark:border-slate-800 rounded-lg text-xs text-slate-500 hover:text-sky-600 dark:hover:text-sky-400 hover:border-sky-500/40 transition-colors"
              >
                + 添加第一台 SSH 服务器
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-2 space-y-2.5">
          {splitMode !== "none" && (
            <label className="flex items-center justify-between px-2 py-1.5 rounded-md bg-slate-50 dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
              <span className="flex items-center gap-1.5">
                <Radio className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400" />
                广播至全部可见分屏
              </span>
              <input
                type="checkbox"
                checked={broadcast}
                onChange={(e) => setBroadcast(e.target.checked)}
                className="accent-amber-500"
              />
            </label>
          )}

          {addingCmd && (
            <div className="p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 space-y-2 text-xs">
              <input
                value={cmdDraft.name}
                onChange={(e) => setCmdDraft({ ...cmdDraft, name: e.target.value })}
                placeholder="名称（如：重启 Nginx）"
                className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded px-2 py-1 text-slate-900 dark:text-slate-100 outline-none focus:border-amber-500"
              />
              <input
                value={cmdDraft.category}
                onChange={(e) => setCmdDraft({ ...cmdDraft, category: e.target.value })}
                placeholder="分类（如：容器运维）"
                className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded px-2 py-1 text-slate-900 dark:text-slate-100 outline-none focus:border-amber-500"
              />
              <textarea
                value={cmdDraft.command}
                onChange={(e) => setCmdDraft({ ...cmdDraft, command: e.target.value })}
                placeholder="命令内容..."
                rows={2}
                className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-800 rounded px-2 py-1 font-mono text-[11px] text-slate-900 dark:text-slate-100 outline-none focus:border-amber-500"
              />
              <label className="flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400">
                <input
                  type="checkbox"
                  checked={cmdDraft.auto_enter}
                  onChange={(e) => setCmdDraft({ ...cmdDraft, auto_enter: e.target.checked })}
                  className="accent-amber-500"
                />
                发送后自动回车执行
              </label>
              <div className="flex justify-end gap-1.5">
                <button
                  onClick={() => setAddingCmd(false)}
                  className="px-2 py-1 rounded text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800"
                >
                  取消
                </button>
                <button
                  onClick={() => void handleSaveQuickCmd()}
                  className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-500 text-white font-medium"
                >
                  保存
                </button>
              </div>
            </div>
          )}

          {commandsByCategory.map(([cat, list]) => (
            <div key={cat} className="space-y-1">
              <div className="px-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                {cat}
              </div>
              {list.map((c) => (
                <div
                  key={c.id}
                  onClick={() => void sendQuickCommand(c, broadcast)}
                  className="group p-2 rounded-md bg-slate-50 dark:bg-slate-900/50 hover:bg-slate-100 dark:hover:bg-slate-800/80 border border-slate-200 dark:border-slate-800/70 hover:border-amber-400 dark:hover:border-amber-500/40 cursor-pointer transition-colors"
                  title="点击发送到当前终端"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">
                      {c.name}
                    </span>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        void deleteQuickCommand(c.id);
                      }}
                      className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-rose-500/15 text-slate-400 dark:text-slate-500 hover:text-rose-500 dark:hover:text-rose-400"
                      title="删除指令"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                  <div className="text-[11px] font-mono text-amber-700 dark:text-amber-300/80 truncate mt-0.5">
                    {c.command}
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </aside>
  );
};
