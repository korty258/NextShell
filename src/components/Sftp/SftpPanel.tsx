import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import {
  ArrowDownUp,
  ArrowUp,
  Copy,
  Download,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Home,
  Link,
  Link2,
  Pencil,
  RefreshCw,
  Search,
  Shield,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api, formatBytes, formatMtime } from "../../lib/ipc";
import { isTransferTerminal, validateRemoteEntryName } from "../../lib/editorGuard";
import { useAppStore } from "../../store/useAppStore";
import type { SftpEntry } from "../../types";

interface SftpPanelProps {
  tabId: string;
}

interface ContextMenuState {
  x: number;
  y: number;
  entry: SftpEntry | null; // null = right-clicked empty space
}

function parentPathOf(path: string): string {
  if (!path || path === "/") return "/";
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

function joinPath(dir: string, name: string): string {
  if (dir === "/") return `/${name}`;
  return `${dir.replace(/\/+$/, "")}/${name}`;
}

type DropProtection = Pick<ReturnType<typeof useAppStore.getState>, "editorGuardRequest" | "pendingConflicts">;

function isNativeDropBlocked(state: DropProtection) {
  return Boolean(state.editorGuardRequest || state.pendingConflicts.length);
}

export const SftpPanel: React.FC<SftpPanelProps> = ({ tabId }) => {
  const sftpHeight = useAppStore((s) => s.sftpHeight);
  const setSftpHeight = useAppStore((s) => s.setSftpHeight);
  const setSftpOpen = useAppStore((s) => s.setSftpOpen);
  const sftpAutoFollow = useAppStore((s) => s.sftpAutoFollow);
  const setSftpAutoFollow = useAppStore((s) => s.setSftpAutoFollow);
  const terminalCwd = useAppStore((s) => s.tabCwds[tabId]);
  const sftpRefreshNonce = useAppStore((s) => s.sftpRefreshNonce);
  const transfers = useAppStore((s) => s.transfers);
  const setTransferModalOpen = useAppStore((s) => s.setTransferModalOpen);
  const enqueueUpload = useAppStore((s) => s.enqueueUpload);
  const enqueueDownload = useAppStore((s) => s.enqueueDownload);
  const openRemoteEditorFile = useAppStore((s) => s.openRemoteEditorFile);
  const showToast = useAppStore((s) => s.showToast);
  const nativeDropBlocked = useAppStore(isNativeDropBlocked);

  const [currentPath, setCurrentPath] = useState<string>("");
  const [pathInput, setPathInput] = useState<string>("");
  const [entries, setEntries] = useState<SftpEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<SftpEntry | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const reqSeqRef = useRef<number>(0);

  // Inline prompt state (new file / new dir / rename / chmod)
  const [promptMode, setPromptMode] = useState<
    | null
    | { kind: "new_dir" }
    | { kind: "new_file" }
    | { kind: "rename"; entry: SftpEntry }
    | { kind: "chmod"; entry: SftpEntry }
  >(null);
  const [promptValue, setPromptValue] = useState("");

  const loadDir = useCallback(
    async (targetPath: string | null) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await api.sftpListDir(tabId, targetPath);
        if (seq !== reqSeqRef.current) return;
        setCurrentPath(res.path);
        setPathInput(res.path);
        setEntries(res.entries);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        const msg =
          typeof err === "object" && err && "message" in err
            ? String((err as { message: unknown }).message)
            : String(err);
        setError(msg);
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [tabId]
  );

  // Load current CWD (when auto-follow is active) or home dir on tab switch
  useEffect(() => {
    reqSeqRef.current++;
    setEntries([]);
    setCurrentPath("");
    setPathInput("");
    setFilterText("");
    setContextMenu(null);
    setPendingDelete(null);
    const knownCwd = useAppStore.getState().tabCwds[tabId];
    const autoFollow = useAppStore.getState().sftpAutoFollow;
    void loadDir(autoFollow && knownCwd ? knownCwd : null);
  }, [tabId, loadDir]);

  // Auto-follow terminal CWD changes when enabled
  useEffect(() => {
    if (!sftpAutoFollow || !terminalCwd) return;
    if (terminalCwd !== currentPath) {
      void loadDir(terminalCwd);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalCwd, sftpAutoFollow]);

  // Auto-refresh when uploads finish
  useEffect(() => {
    if (sftpRefreshNonce > 0 && currentPath) {
      void loadDir(currentPath);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sftpRefreshNonce]);

  // Dismiss context menu on outside click / Escape
  useEffect(() => {
    if (!contextMenu) return;
    const onDown = (e: MouseEvent) => {
      if (!sectionRef.current?.closest("[inert]") && menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [contextMenu]);

  useLayoutEffect(() => {
    if (nativeDropBlocked) setDragOver(false);
  }, [nativeDropBlocked]);

  // Drag & drop files/folders from OS Explorer directly into SFTP panel (bounds-checked)
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    const isInsideSftpPanel = (pos?: { x: number; y: number }): boolean => {
      const el = sectionRef.current;
      if (!el || !pos) return false;
      const rect = el.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const lx = pos.x / dpr;
      const ly = pos.y / dpr;
      return lx >= rect.left && lx <= rect.right && ly >= rect.top && ly <= rect.bottom;
    };

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed) return;
        // Native webview events do not pass through the DOM's inert background.
        if (isNativeDropBlocked(useAppStore.getState())) {
          setDragOver(false);
          return;
        }
        if (event.payload.type === "over" || event.payload.type === "enter") {
          setDragOver(isInsideSftpPanel(event.payload.position));
        } else if (event.payload.type === "leave") {
          setDragOver(false);
        } else if (event.payload.type === "drop") {
          setDragOver(false);
          if (
            currentPath &&
            event.payload.paths &&
            event.payload.paths.length > 0 &&
            isInsideSftpPanel(event.payload.position)
          ) {
            void enqueueUpload(tabId, event.payload.paths, currentPath);
          }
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
  }, [tabId, currentPath, enqueueUpload]);

  const handleUploadFiles = async () => {
    if (!currentPath) return;
    try {
      const selected = await openDialog({
        multiple: true,
        directory: false,
        title: "选择要上传到服务器的文件",
      });
      if (!selected) return;
      const list = Array.isArray(selected) ? selected : [selected];
      void enqueueUpload(tabId, list, currentPath, false);
    } catch (err) {
      showToast("error", `打开文件选择器失败: ${String(err)}`);
    }
  };

  const handleUploadFolder = async () => {
    if (!currentPath) return;
    try {
      const selected = await openDialog({
        multiple: false,
        directory: true,
        title: "选择要上传到服务器的文件夹",
      });
      if (!selected || Array.isArray(selected)) return;
      void enqueueUpload(tabId, [selected], currentPath, true);
    } catch (err) {
      showToast("error", `打开文件夹选择器失败: ${String(err)}`);
    }
  };

  const handleDownload = async (entry: SftpEntry) => {
    try {
      if (entry.is_dir) {
        const destDir = await openDialog({
          multiple: false,
          directory: true,
          title: `选择保存文件夹「${entry.name}」的本地位置`,
        });
        if (!destDir || Array.isArray(destDir)) return;
        const sep = destDir.includes("\\") ? "\\" : "/";
        const targetLocal = `${destDir.replace(/[\\/]+$/, "")}${sep}${entry.name}`;
        void enqueueDownload(tabId, entry.path, targetLocal, entry.name, true);
      } else {
        const dest = await saveDialog({
          defaultPath: entry.name,
          title: `保存 ${entry.name}`,
        });
        if (!dest) return;
        // R01-P0-05: Never bypass backend path+content conflict verification with bare `true`.
        void enqueueDownload(tabId, entry.path, dest, entry.name, false);
      }
    } catch (err) {
      showToast("error", `打开保存对话框失败: ${String(err)}`);
    }
  };

  const requestDelete = (entry: SftpEntry) => {
    setPromptMode(null);
    setPendingDelete(entry);
  };

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const entry = pendingDelete;
    setPendingDelete(null);
    try {
      await api.sftpDelete(tabId, entry.path, entry.is_dir);
      showToast("info", `已删除 ${entry.name}`);
      await loadDir(currentPath);
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      showToast("error", `删除失败: ${msg}`);
    }
  };

  const handlePromptConfirm = async () => {
    if (!promptMode || !currentPath) return;
    const rawVal = promptValue;
    const val = promptValue.trim();
    if (promptMode.kind === "new_file") {
      const nameErr = validateRemoteEntryName(rawVal);
      if (nameErr) {
        showToast("error", nameErr);
        return;
      }
    } else if (!val) {
      return;
    }
    try {
      if (promptMode.kind === "new_dir") {
        await api.sftpCreateDir(tabId, joinPath(currentPath, val));
        showToast("success", `已创建目录 ${val}`);
      } else if (promptMode.kind === "new_file") {
        const createdPath = await api.sftpCreateFile(tabId, currentPath, rawVal);
        showToast("success", `已创建文件 ${rawVal}`);
        setPromptMode(null);
        setPromptValue("");
        await loadDir(currentPath);
        await openRemoteEditorFile(tabId, createdPath);
        return;
      } else if (promptMode.kind === "rename") {
        const nextPath = joinPath(parentPathOf(promptMode.entry.path), val);
        await api.sftpRename(tabId, promptMode.entry.path, nextPath);
        showToast("success", `已重命名为 ${val}`);
      } else if (promptMode.kind === "chmod") {
        const parsed = parseInt(val, 8);
        if (Number.isNaN(parsed) || parsed < 0 || parsed > 0o7777) {
          showToast("error", "请输入合法八进制权限（如 644 / 755）");
          return;
        }
        await api.sftpChmod(tabId, promptMode.entry.path, parsed);
        showToast("success", `已修改权限为 ${val}`);
      }
      setPromptMode(null);
      setPromptValue("");
      await loadDir(currentPath);
    } catch (err) {
      // A01-04: On failure, keep promptMode open and preserve the user's input for easy retry.
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      showToast("error", msg);
    }
  };

  const handleCdTerminal = async (targetDir: string) => {
    if (!targetDir) return;
    const escaped = targetDir.replace(/'/g, "'\\''");
    await api.terminalWrite(tabId, `cd '${escaped}'\r`);
    showToast("info", `终端已切换至 ${targetDir}`);
  };

  const handleCopyPath = async (p: string) => {
    await navigator.clipboard.writeText(p).catch(() => {});
    showToast("info", `已复制路径: ${p}`);
  };

  const openContextMenuAt = (e: React.MouseEvent, entry: SftpEntry | null) => {
    e.preventDefault();
    e.stopPropagation();
    const menuW = 188;
    const menuH = entry ? (entry.is_dir ? 245 : 235) : 255;
    const x = Math.min(e.clientX, window.innerWidth - menuW - 8);
    const y = Math.min(e.clientY, window.innerHeight - menuH - 8);
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), entry });
  };

  const handleResizeDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = sftpHeight;
    const onMove = (ev: MouseEvent) => {
      setSftpHeight(startH + (startY - ev.clientY));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const visibleEntries = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return entries.filter((e) => {
      if (!showHidden && e.name.startsWith(".")) return false;
      if (q && !e.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [entries, showHidden, filterText]);

  const activeTransfer = useMemo(
    () => transfers.find((t) => !isTransferTerminal(t.status)) ?? null,
    [transfers]
  );

  const activePct =
    activeTransfer && activeTransfer.totalBytes > 0
      ? Math.min(100, Math.round((activeTransfer.transferredBytes / activeTransfer.totalBytes) * 100))
      : 0;

  return (
    <section
      ref={sectionRef}
      style={{ height: sftpHeight }}
      className={`shrink-0 flex flex-col bg-white dark:bg-[#0f141e] border-t border-slate-200 dark:border-slate-800/90 relative select-none ${
        dragOver ? "ring-2 ring-inset ring-sky-500" : ""
      }`}
    >
      {/* Drag Resize Handle */}
      <div
        onMouseDown={handleResizeDrag}
        className="h-1 w-full cursor-row-resize hover:bg-sky-500/50 transition-colors shrink-0"
        title="拖拽调整 SFTP 面板高度"
      />

      {/* Toolbar */}
      <div className="h-9 px-2 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1.5 shrink-0 text-xs">
        <div className="flex items-center gap-1 text-sky-600 dark:text-sky-400 font-semibold pr-1 shrink-0">
          <FolderOpen className="w-3.5 h-3.5" />
          <span>SFTP</span>
        </div>

        <button
          onClick={() => void loadDir(parentPathOf(currentPath))}
          disabled={!currentPath || currentPath === "/"}
          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 disabled:opacity-35"
          title="上级目录"
        >
          <ArrowUp className="w-3.5 h-3.5" />
        </button>
        <button
          onClick={() => void loadDir("~")}
          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
          title="用户主目录 (~)"
        >
          <Home className="w-3.5 h-3.5" />
        </button>
        <button
          onClick={() => void loadDir(currentPath || null)}
          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
          title="刷新目录"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>

        {/* Editable Path Input */}
        <input
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void loadDir(pathInput);
          }}
          placeholder="/path/to/dir"
          className="flex-1 min-w-[120px] h-6 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded px-2 font-mono text-[11px] text-slate-800 dark:text-slate-200 outline-none focus:border-sky-500"
        />

        {/* Quick filter */}
        <div className="w-28 h-6 flex items-center gap-1 bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded px-1.5">
          <Search className="w-3 h-3 text-slate-400 shrink-0" />
          <input
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="过滤..."
            className="w-full bg-transparent text-[11px] text-slate-800 dark:text-slate-200 outline-none"
          />
        </div>

        {/* Auto Directory Follow Toggle */}
        <button
          onClick={() => setSftpAutoFollow(!sftpAutoFollow)}
          className={`px-1.5 py-1 rounded flex items-center gap-1 text-[11px] font-medium transition-colors border ${
            sftpAutoFollow
              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
              : "text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 border-transparent"
          }`}
          title="自动目录跟随：终端 cd 时 SFTP 自动切换到相同目录"
        >
          <Link className="w-3 h-3" />
          <span className="hidden xl:inline">目录跟随</span>
        </button>

        <button
          onClick={() => void handleCdTerminal(currentPath)}
          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
          title="在终端中 cd 到当前 SFTP 目录"
        >
          <Terminal className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
        </button>

        <button
          onClick={() => void handleUploadFiles()}
          className="px-2 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white flex items-center gap-1 text-[11px] font-medium"
          title="上传文件（也支持直接拖入窗口）"
        >
          <Upload className="w-3 h-3" />
          <span>上传</span>
        </button>

        <button
          onClick={() => void handleUploadFolder()}
          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
          title="上传文件夹"
        >
          <FolderUp className="w-3.5 h-3.5" />
        </button>

        <button
          onClick={() => {
            setPromptMode({ kind: "new_file" });
            setPromptValue("");
          }}
          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
          title="新建文本文件并编辑"
        >
          <FilePlus2 className="w-3.5 h-3.5" />
        </button>
        <button
          onClick={() => {
            setPromptMode({ kind: "new_dir" });
            setPromptValue("");
          }}
          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
          title="新建文件夹"
        >
          <FolderPlus className="w-3.5 h-3.5" />
        </button>
        <button
          onClick={() => setShowHidden((v) => !v)}
          className={`p-1 rounded ${
            showHidden
              ? "bg-slate-200 dark:bg-slate-800 text-sky-600 dark:text-sky-400"
              : "hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400"
          }`}
          title={showHidden ? "隐藏点文件" : "显示隐藏文件 (.*)"}
        >
          {showHidden ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
        </button>
        <button
          onClick={() => setSftpOpen(false)}
          className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400"
          title="收起 SFTP 面板"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Delete Confirmation Bar (prevents accidental remote rm -rf) */}
      {pendingDelete && (
        <div className="px-3 py-1.5 bg-rose-50 dark:bg-rose-950/60 border-b border-rose-200 dark:border-rose-800/60 flex items-center justify-between gap-2 text-xs shrink-0">
          <span className="text-rose-800 dark:text-rose-200 font-medium truncate">
            确认永久删除{pendingDelete.is_dir ? "目录及其全部子内容" : "文件"}「
            <span className="font-mono">{pendingDelete.name}</span>」？此操作不可恢复。
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => void confirmDelete()}
              className="px-2.5 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white font-medium"
            >
              确认删除
            </button>
            <button
              onClick={() => setPendingDelete(null)}
              className="px-2 py-0.5 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* Inline Action Prompt Bar */}
      {promptMode && (
        <div className="px-3 py-1.5 bg-sky-50 dark:bg-sky-950/40 border-b border-sky-200 dark:border-sky-800/60 flex items-center gap-2 text-xs shrink-0">
          <span className="text-sky-800 dark:text-sky-200 font-medium shrink-0">
            {promptMode.kind === "new_dir"
              ? "新建文件夹:"
              : promptMode.kind === "new_file"
              ? "新建文件:"
              : promptMode.kind === "rename"
              ? `重命名 ${promptMode.entry.name}:`
              : `修改 ${promptMode.entry.name} 权限 (八进制如 755):`}
          </span>
          <input
            autoFocus
            value={promptValue}
            onChange={(e) => setPromptValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handlePromptConfirm();
              else if (e.key === "Escape") setPromptMode(null);
            }}
            className="flex-1 max-w-xs h-6 bg-white dark:bg-slate-950 border border-sky-300 dark:border-sky-700 rounded px-2 font-mono text-xs text-slate-900 dark:text-slate-100 outline-none"
          />
          <button
            onClick={() => void handlePromptConfirm()}
            className="px-2.5 py-0.5 rounded bg-sky-600 hover:bg-sky-500 text-white font-medium"
          >
            确定
          </button>
          <button
            onClick={() => setPromptMode(null)}
            className="px-2 py-0.5 rounded text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800"
          >
            取消
          </button>
        </div>
      )}

      {/* File Table (right-click empty space opens directory context menu) */}
      <div
        className="flex-1 min-h-0 overflow-y-auto"
        onContextMenu={(e) => openContextMenuAt(e, null)}
      >
        {error ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-rose-500 dark:text-rose-400 p-4">
            <div>{error}</div>
            <button
              onClick={() => void loadDir(currentPath || null)}
              className="px-2.5 py-1 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200"
            >
              重试
            </button>
          </div>
        ) : (
          <table className="w-full text-xs border-collapse">
            <thead className="sticky top-0 bg-slate-50 dark:bg-[#0c111a] border-b border-slate-200 dark:border-slate-800 text-[11px] text-slate-500 dark:text-slate-400 z-10">
              <tr>
                <th className="text-left font-medium py-1.5 px-3">
                  名称（双击编辑/进入 · 右键更多操作）
                </th>
                <th className="text-right font-medium py-1.5 px-2 w-24">大小</th>
                <th className="text-left font-medium py-1.5 px-2 w-28">权限</th>
                <th className="text-left font-medium py-1.5 px-2 w-36">修改时间</th>
                <th className="text-right font-medium py-1.5 px-3 w-36">操作</th>
              </tr>
            </thead>
            <tbody>
              {visibleEntries.length === 0 && !loading && (
                <tr>
                  <td colSpan={5} className="text-center py-8 text-slate-400 dark:text-slate-500">
                    目录为空（右键新建或直接拖入本地文件上传）
                  </td>
                </tr>
              )}
              {visibleEntries.map((entry) => (
                <tr
                  key={entry.path}
                  onDoubleClick={() => {
                    if (entry.is_dir) void loadDir(entry.path);
                    else void openRemoteEditorFile(tabId, entry.path);
                  }}
                  onContextMenu={(e) => openContextMenuAt(e, entry)}
                  className="group border-b border-slate-100 dark:border-slate-800/50 hover:bg-slate-100/80 dark:hover:bg-slate-800/50 cursor-pointer transition-colors"
                >
                  <td className="py-1.5 px-3 flex items-center gap-2 min-w-0">
                    {entry.is_dir ? (
                      <Folder className="w-3.5 h-3.5 text-amber-500 dark:text-amber-400 shrink-0" />
                    ) : entry.is_symlink ? (
                      <Link2 className="w-3.5 h-3.5 text-cyan-600 dark:text-cyan-400 shrink-0" />
                    ) : (
                      <File className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    )}
                    <span className="truncate font-mono text-slate-800 dark:text-slate-200">
                      {entry.name}
                    </span>
                  </td>
                  <td className="py-1.5 px-2 text-right font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {entry.is_dir ? "-" : formatBytes(entry.size)}
                  </td>
                  <td className="py-1.5 px-2 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setPromptMode({ kind: "chmod", entry });
                        setPromptValue(entry.permissions_octal);
                      }}
                      className="hover:text-sky-600 dark:hover:text-sky-400 hover:underline"
                      title={`点击修改权限 (${entry.permissions})`}
                    >
                      {entry.permissions}
                    </button>
                  </td>
                  <td className="py-1.5 px-2 font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {formatMtime(entry.modified_secs)}
                  </td>
                  <td className="py-1.5 px-3 text-right">
                    <div className="inline-flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
                      {!entry.is_dir && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            void openRemoteEditorFile(tabId, entry.path);
                          }}
                          className="p-1 rounded hover:bg-sky-500/15 text-sky-600 dark:text-sky-400"
                          title="在线代码编辑"
                        >
                          <FileCode2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDownload(entry);
                        }}
                        className="p-1 rounded hover:bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                        title={entry.is_dir ? "下载整个文件夹" : "下载到本地"}
                      >
                        <Download className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setPromptMode({ kind: "rename", entry });
                          setPromptValue(entry.name);
                        }}
                        className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-500 dark:text-slate-400"
                        title="重命名"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          requestDelete(entry);
                        }}
                        className="p-1 rounded hover:bg-rose-500/15 text-slate-500 dark:text-slate-400 hover:text-rose-500 dark:hover:text-rose-400"
                        title="删除"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Live Transfer Progress Strip (clicks straight into Transfer Manager) */}
      {activeTransfer && (
        <div
          onClick={() => setTransferModalOpen(true)}
          className="h-7 px-3 bg-sky-50 dark:bg-sky-950/60 border-t border-sky-200 dark:border-sky-800/60 flex items-center gap-3 text-[11px] font-mono shrink-0 cursor-pointer hover:bg-sky-100/80 dark:hover:bg-sky-950/80 transition-colors"
          title="点击打开传输管理窗口"
        >
          <ArrowDownUp className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 animate-pulse shrink-0" />
          <span className="text-sky-700 dark:text-sky-300 font-semibold shrink-0">
            {activeTransfer.direction === "upload" ? "上传中" : "下载中"}
          </span>
          <span className="truncate text-slate-700 dark:text-slate-300 flex-1">
            {activeTransfer.fileName}
          </span>
          <div className="w-24 h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
            <div className="h-full bg-sky-500 transition-all" style={{ width: `${activePct}%` }} />
          </div>
          <span className="text-slate-600 dark:text-slate-300 shrink-0">
            {formatBytes(activeTransfer.speedBps)}/s · {activePct}%
          </span>
        </div>
      )}

      {/* Drag Overlay Hint */}
      {dragOver && (
        <div className="absolute inset-0 bg-sky-500/10 backdrop-blur-[1px] flex items-center justify-center pointer-events-none z-20">
          <div className="px-4 py-2 rounded-lg bg-sky-600 text-white text-xs font-medium shadow-lg">
            松开鼠标即可上传至 {currentPath || "当前目录"}
          </div>
        </div>
      )}

      {/* Right-Click Context Menu */}
      {contextMenu && (
        <div
          ref={menuRef}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="fixed z-50 w-48 py-1.5 rounded-lg bg-white dark:bg-[#151c2c] border border-slate-200 dark:border-slate-700/90 shadow-2xl text-xs text-slate-700 dark:text-slate-200"
        >
          {contextMenu.entry ? (
            <>
              {contextMenu.entry.is_dir ? (
                <>
                  <button
                    onClick={() => {
                      const p = contextMenu.entry!.path;
                      setContextMenu(null);
                      void loadDir(p);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
                  >
                    <FolderOpen className="w-3.5 h-3.5 text-amber-500" /> 打开目录
                  </button>
                  <button
                    onClick={() => {
                      const p = contextMenu.entry!.path;
                      setContextMenu(null);
                      void handleCdTerminal(p);
                    }}
                    className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
                  >
                    <Terminal className="w-3.5 h-3.5 text-emerald-500" /> 在终端中进入 (cd)
                  </button>
                </>
              ) : (
                <button
                  onClick={() => {
                    const p = contextMenu.entry!.path;
                    setContextMenu(null);
                    void openRemoteEditorFile(tabId, p);
                  }}
                  className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2 font-medium text-sky-600 dark:text-sky-400"
                >
                  <FileCode2 className="w-3.5 h-3.5" /> 在线代码编辑
                </button>
              )}

              <button
                onClick={() => {
                  const e = contextMenu.entry!;
                  setContextMenu(null);
                  void handleDownload(e);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <Download className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                {contextMenu.entry.is_dir ? "下载文件夹到本地..." : "下载到本地..."}
              </button>

              <button
                onClick={() => {
                  const p = contextMenu.entry!.path;
                  setContextMenu(null);
                  void handleCopyPath(p);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <Copy className="w-3.5 h-3.5 text-slate-400" /> 复制完整路径
              </button>

              <div className="my-1 border-t border-slate-200 dark:border-slate-800" />

              <button
                onClick={() => {
                  const e = contextMenu.entry!;
                  setContextMenu(null);
                  setPromptMode({ kind: "rename", entry: e });
                  setPromptValue(e.name);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <Pencil className="w-3.5 h-3.5 text-slate-400" /> 重命名
              </button>

              <button
                onClick={() => {
                  const e = contextMenu.entry!;
                  setContextMenu(null);
                  setPromptMode({ kind: "chmod", entry: e });
                  setPromptValue(e.permissions_octal);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <Shield className="w-3.5 h-3.5 text-slate-400" /> 修改权限 (chmod)
              </button>

              <div className="my-1 border-t border-slate-200 dark:border-slate-800" />

              <button
                onClick={() => {
                  const e = contextMenu.entry!;
                  setContextMenu(null);
                  requestDelete(e);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-rose-50 dark:hover:bg-rose-950/60 text-rose-600 dark:text-rose-400 flex items-center gap-2"
              >
                <Trash2 className="w-3.5 h-3.5" /> 删除{contextMenu.entry.is_dir ? "文件夹" : "文件"}
              </button>
            </>
          ) : (
            <>
              <button
                onClick={() => {
                  setContextMenu(null);
                  void loadDir(currentPath || null);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <RefreshCw className="w-3.5 h-3.5 text-slate-400" /> 刷新目录
              </button>
              <button
                onClick={() => {
                  setContextMenu(null);
                  void handleUploadFiles();
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <Upload className="w-3.5 h-3.5 text-sky-500" /> 上传文件...
              </button>
              <button
                onClick={() => {
                  setContextMenu(null);
                  void handleUploadFolder();
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <FolderUp className="w-3.5 h-3.5 text-sky-500" /> 上传文件夹...
              </button>

              <div className="my-1 border-t border-slate-200 dark:border-slate-800" />

              <button
                onClick={() => {
                  setContextMenu(null);
                  setPromptMode({ kind: "new_file" });
                  setPromptValue("");
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <FilePlus2 className="w-3.5 h-3.5 text-slate-400" /> 新建文件
              </button>
              <button
                onClick={() => {
                  setContextMenu(null);
                  setPromptMode({ kind: "new_dir" });
                  setPromptValue("");
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <FolderPlus className="w-3.5 h-3.5 text-slate-400" /> 新建文件夹
              </button>

              <div className="my-1 border-t border-slate-200 dark:border-slate-800" />

              <button
                onClick={() => {
                  setContextMenu(null);
                  void handleCdTerminal(currentPath);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <Terminal className="w-3.5 h-3.5 text-emerald-500" /> 终端 cd 到当前目录
              </button>
              <button
                onClick={() => {
                  setContextMenu(null);
                  void handleCopyPath(currentPath);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                <Copy className="w-3.5 h-3.5 text-slate-400" /> 复制当前路径
              </button>
              <button
                onClick={() => {
                  setContextMenu(null);
                  setShowHidden((v) => !v);
                }}
                className="w-full px-3 py-1.5 text-left hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-2"
              >
                {showHidden ? (
                  <EyeOff className="w-3.5 h-3.5 text-slate-400" />
                ) : (
                  <Eye className="w-3.5 h-3.5 text-slate-400" />
                )}
                {showHidden ? "隐藏点文件" : "显示隐藏文件"}
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
};
