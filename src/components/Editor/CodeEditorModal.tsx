import React, { useEffect, useMemo, useRef, useState } from "react";
import { basicSetup } from "codemirror";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { oneDark } from "@codemirror/theme-one-dark";
import {
  AlertTriangle,
  FileCode2,
  Minimize2,
  RefreshCw,
  Save,
  X,
} from "lucide-react";
import { detectLanguageByPath } from "../../lib/editorLang";
import { useAppStore } from "../../store/useAppStore";

const lightEditorTheme = EditorView.theme({
  "&": {
    backgroundColor: "#ffffff",
    color: "#1e293b",
    height: "100%",
    fontSize: "13px",
  },
  ".cm-scroller": {
    fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  },
  ".cm-gutters": {
    backgroundColor: "#f8fafc",
    color: "#94a3b8",
    borderRight: "1px solid #e2e8f0",
  },
});

const darkEditorOverride = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "13px",
  },
  ".cm-scroller": {
    fontFamily: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  },
});

export const CodeEditorModal: React.FC = () => {
  const editorOpen = useAppStore((s) => s.editorOpen);
  const editorFiles = useAppStore((s) => s.editorFiles);
  const activeEditorKey = useAppStore((s) => s.activeEditorKey);
  const uiTheme = useAppStore((s) => s.preferences.ui_theme);
  const systemDark = useAppStore((s) => s.systemDark);

  const setEditorOpen = useAppStore((s) => s.setEditorOpen);
  const setActiveEditorKey = useAppStore((s) => s.setActiveEditorKey);
  const saveEditorFile = useAppStore((s) => s.saveEditorFile);
  const clearEditorConflict = useAppStore((s) => s.clearEditorConflict);
  const reloadEditorFile = useAppStore((s) => s.reloadEditorFile);
  const closeEditorFile = useAppStore((s) => s.closeEditorFile);

  const [pendingCloseKey, setPendingCloseKey] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);

  const isDark = uiTheme === "dark" || (uiTheme === "system" && systemDark);
  const activeFile = editorFiles.find((f) => f.key === activeEditorKey) ?? null;
  const detectedLang = useMemo(
    () => (activeFile ? detectLanguageByPath(activeFile.path) : { label: "Text", extension: null }),
    [activeFile?.path]
  );

  // Recreate CodeMirror view when switching file, reloading, or changing theme
  useEffect(() => {
    const container = hostRef.current;
    if (!editorOpen || !activeFile || !container) return;

    const fileKey = activeFile.key;
    const extensions = [
      basicSetup,
      isDark ? oneDark : lightEditorTheme,
      ...(isDark ? [darkEditorOverride] : []),
      ...(detectedLang.extension ? [detectedLang.extension] : []),
      keymap.of([
        {
          key: "Mod-s",
          run: () => {
            void useAppStore.getState().saveEditorFile(fileKey);
            return true;
          },
        },
      ]),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          useAppStore.getState().updateEditorContent(fileKey, update.state.doc.toString());
        }
      }),
    ];

    const state = EditorState.create({
      doc: activeFile.content,
      extensions,
    });

    const view = new EditorView({
      state,
      parent: container,
    });
    viewRef.current = view;
    view.focus();

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Intentionally re-init on active file identity, explicit reloadSeq, or theme change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editorOpen, activeFile?.key, activeFile?.reloadSeq, isDark, detectedLang.label]);

  if (!editorOpen || editorFiles.length === 0 || !activeFile) return null;

  const isDirty = activeFile.content !== activeFile.originalContent;
  const pendingCloseFile = pendingCloseKey
    ? editorFiles.find((f) => f.key === pendingCloseKey) ?? null
    : null;

  const handleRequestCloseTab = (key: string) => {
    const target = editorFiles.find((f) => f.key === key);
    if (!target) return;
    if (target.content !== target.originalContent) {
      setPendingCloseKey(key);
    } else {
      closeEditorFile(key);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/55 dark:bg-black/70 backdrop-blur-xs p-5">
      <div className="w-full h-full max-w-6xl max-h-[88vh] rounded-xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700/90 shadow-2xl flex flex-col overflow-hidden">
        {/* Top Tab & Action Bar */}
        <div className="h-10 px-2 bg-slate-100 dark:bg-[#0d1320] border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 shrink-0">
          <div className="flex-1 flex items-center gap-1 overflow-x-auto no-scrollbar">
            {editorFiles.map((f) => {
              const active = f.key === activeFile.key;
              const dirty = f.content !== f.originalContent;
              return (
                <div
                  key={f.key}
                  onClick={() => setActiveEditorKey(f.key)}
                  className={`group flex items-center gap-1.5 h-7 px-2.5 rounded-md cursor-pointer text-xs border shrink-0 max-w-[220px] transition-colors ${
                    active
                      ? "bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border-slate-300 dark:border-slate-700"
                      : "text-slate-500 dark:text-slate-400 border-transparent hover:bg-slate-200/60 dark:hover:bg-slate-800/50"
                  }`}
                  title={`${f.hostLabel} · ${f.path}`}
                >
                  <FileCode2 className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0" />
                  <span className="truncate font-medium">{f.fileName}</span>
                  {dirty && (
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" title="未保存" />
                  )}
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      handleRequestCloseTab(f.key);
                    }}
                    className="p-0.5 rounded opacity-60 group-hover:opacity-100 hover:bg-slate-200 dark:hover:bg-slate-700"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => void reloadEditorFile(activeFile.key)}
              className="px-2 py-1 rounded-md text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center gap-1"
              title="从远端重新加载"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              重载
            </button>
            <button
              disabled={activeFile.saving || !isDirty}
              onClick={() => void saveEditorFile(activeFile.key)}
              className="px-3 py-1 rounded-md text-xs font-medium bg-sky-600 hover:bg-sky-500 text-white disabled:opacity-40 flex items-center gap-1.5 transition-colors"
              title="保存回远端服务器 (Ctrl+S)"
            >
              <Save className="w-3.5 h-3.5" />
              {activeFile.saving ? "保存中..." : "保存 (Ctrl+S)"}
            </button>
            <button
              onClick={() => setEditorOpen(false)}
              className="p-1.5 rounded-md text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800"
              title="最小化编辑器（保留已打开文件）"
            >
              <Minimize2 className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* File Path Subheader */}
        <div className="h-7 px-3 bg-slate-50 dark:bg-slate-900/70 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-[11px] font-mono text-slate-500 dark:text-slate-400 shrink-0">
          <div className="truncate">
            <span className="text-sky-600 dark:text-sky-400 font-semibold">
              {activeFile.hostLabel}
            </span>
            <span className="mx-1.5">:</span>
            <span className="text-slate-700 dark:text-slate-300">{activeFile.path}</span>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            <span>{detectedLang.label}</span>
            <span>Ctrl+F 搜索替换</span>
            <span>UTF-8</span>
          </div>
        </div>

        {/* Remote mtime Conflict Warning Banner */}
        {activeFile.conflictMtime !== undefined && (
          <div className="px-3 py-2 bg-amber-50 dark:bg-amber-950/60 border-b border-amber-200 dark:border-amber-800/70 flex items-center justify-between gap-2 text-xs shrink-0">
            <div className="flex items-center gap-2 text-amber-800 dark:text-amber-200 min-w-0">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="truncate">
                远端文件自打开后已被其他进程修改，直接覆盖可能会丢失远端更改。
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={() => void saveEditorFile(activeFile.key, true)}
                className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-500 text-white font-medium"
              >
                强制覆盖保存
              </button>
              <button
                onClick={() => void reloadEditorFile(activeFile.key)}
                className="px-2.5 py-1 rounded bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100"
              >
                重新加载远端版本
              </button>
              <button
                onClick={() => clearEditorConflict(activeFile.key)}
                className="px-2 py-1 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
              >
                取消
              </button>
            </div>
          </div>
        )}

        {/* Unsaved Dirty Tab Close Confirmation Banner */}
        {pendingCloseFile && (
          <div className="px-3 py-2 bg-rose-50 dark:bg-rose-950/60 border-b border-rose-200 dark:border-rose-800/70 flex items-center justify-between gap-2 text-xs shrink-0">
            <span className="text-rose-800 dark:text-rose-200 truncate">
              文件「<span className="font-mono font-medium">{pendingCloseFile.fileName}</span>」有未保存的修改，是否先保存？
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                onClick={async () => {
                  const k = pendingCloseFile.key;
                  setPendingCloseKey(null);
                  await saveEditorFile(k);
                  const latest = useAppStore.getState().editorFiles.find((f) => f.key === k);
                  if (latest && latest.content === latest.originalContent) {
                    closeEditorFile(k);
                  }
                }}
                className="px-2.5 py-1 rounded bg-sky-600 hover:bg-sky-500 text-white font-medium"
              >
                保存并关闭
              </button>
              <button
                onClick={() => {
                  const k = pendingCloseFile.key;
                  setPendingCloseKey(null);
                  closeEditorFile(k);
                }}
                className="px-2.5 py-1 rounded bg-rose-600 hover:bg-rose-500 text-white font-medium"
              >
                放弃修改
              </button>
              <button
                onClick={() => setPendingCloseKey(null)}
                className="px-2 py-1 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
              >
                取消
              </button>
            </div>
          </div>
        )}

        {/* CodeMirror 6 Mount Area */}
        <div ref={hostRef} className="flex-1 min-h-0 overflow-hidden" />
      </div>
    </div>
  );
};
