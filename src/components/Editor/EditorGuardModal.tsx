import React, { useEffect, useRef } from "react";
import { AlertTriangle, FileCode2, X } from "lucide-react";
import { allowedGuardDecisions } from "../../lib/editorGuard";
import { useAppStore } from "../../store/useAppStore";
import type { EditorSaveResult } from "../../types";

function describeSaveResult(res: EditorSaveResult): string {
  switch (res.status) {
    case "saved":
      return "已保存";
    case "unchanged":
      return "无改动";
    case "conflict":
      return "远端已修改（冲突）";
    case "disconnected":
      return "会话已断开，无法直接保存";
    case "busy":
      return "正在保存中";
    case "failed":
      return `失败: ${res.message}`;
  }
}

export const EditorGuardModal: React.FC = () => {
  const req = useAppStore((s) => s.editorGuardRequest);
  const editorFiles = useAppStore((s) => s.editorFiles);
  const resolveEditorGuard = useAppStore((s) => s.resolveEditorGuard);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!req) return;
    const t = window.setTimeout(() => cancelBtnRef.current?.focus(), 20);
    return () => window.clearTimeout(t);
  }, [req?.id]);

  useEffect(() => {
    if (!req) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !req.busy) {
        e.preventDefault();
        e.stopPropagation();
        void resolveEditorGuard("cancel", req.id);
      } else if (e.key === "Enter" && document.activeElement !== cancelBtnRef.current) {
        // Prevent accidental Enter from discarding edits or triggering overwrite.
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag !== "BUTTON") {
          e.preventDefault();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [req, resolveEditorGuard]);

  if (!req) return null;

  const affected = req.affectedKeys
    .map((k) => editorFiles.find((f) => f.key === k))
    .filter((f): f is NonNullable<typeof f> => Boolean(f));
  const decisions = allowedGuardDecisions(req.action);
  const hasOffline = affected.some((f) => f.connectionState !== "connected");
  const hasOnlyOffline = affected.length > 0 && affected.every((f) => f.connectionState !== "connected");

  const title = (() => {
    switch (req.action) {
      case "close-editor-file":
        return "存在未保存的编辑修改";
      case "reload-editor-file":
        return "确认重新加载远端文件";
      case "close-terminal":
        return `当前 SSH 会话还有 ${affected.length} 个文件未保存`;
      case "reconnect-terminal":
        return `重连前请处理 ${affected.length} 个未保存文件`;
      case "exit-application":
        return `退出前请处理 ${affected.length} 个未保存文件`;
    }
  })();

  const description = (() => {
    switch (req.action) {
      case "close-editor-file":
        return "关闭前请选择如何处理当前未保存的修改。";
      case "reload-editor-file":
        return "重新加载将使用远端版本替换当前未保存的内容，是否继续？";
      case "close-terminal":
        return "关闭连接前请选择如何处理以下文件。选择「保留为内存草稿」后内容仍可查看/编辑/复制，但退出应用后不会保留。";
      case "reconnect-terminal":
        return "重新连接将断开当前会话，不会自动向新连接写回草稿。请选择如何处理以下文件。";
      case "exit-application":
        return "退出应用后内存草稿不会保留。请保存或确认放弃以下未保存修改。";
    }
  })();

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/55 dark:bg-black/70 backdrop-blur-xs p-4">
      <div
        role="alertdialog"
        aria-modal="true"
        className="w-full max-w-xl rounded-xl bg-white dark:bg-[#111827] border border-rose-300 dark:border-rose-700/70 shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-rose-600 dark:text-rose-400">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">{title}</h3>
          </div>
          <button
            disabled={req.busy}
            onClick={() => void resolveEditorGuard("cancel", req.id)}
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 disabled:opacity-40"
            title="取消 (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-3 text-xs text-slate-700 dark:text-slate-300">
          <p className="leading-relaxed">{description}</p>

          {hasOffline && req.action !== "reload-editor-file" && (
            <div className="rounded-md bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
              检测到已断开/分离的内存草稿：无法直接保存回远端服务器，请先复制需要的内容或返回查看。
            </div>
          )}

          {req.errorMessage && (
            <div className="rounded-md bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800/70 px-3 py-2 text-[11px] text-rose-800 dark:text-rose-200">
              {req.errorMessage}
            </div>
          )}

          <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 divide-y divide-slate-200 dark:divide-slate-800">
            {affected.map((f) => {
              const res = req.saveResults?.[f.key];
              const isOffline = f.connectionState !== "connected";
              return (
                <div key={f.key} className="px-3 py-2 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <FileCode2 className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400 shrink-0" />
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] text-slate-900 dark:text-slate-100 truncate">
                        {f.hostLabel}:{f.path}
                      </div>
                      <div className="text-[10px] text-slate-500">
                        {f.saving
                          ? "正在保存中..."
                          : isOffline
                          ? f.connectionState === "detached"
                            ? "已分离内存草稿（无法直接保存）"
                            : "会话已断开（无法直接保存）"
                          : f.conflictMtime !== undefined
                          ? "存在远端冲突"
                          : "未保存修改"}
                      </div>
                    </div>
                  </div>
                  {res && (
                    <span
                      className={`text-[10px] font-medium shrink-0 ${
                        res.status === "saved" || res.status === "unchanged"
                          ? "text-emerald-600 dark:text-emerald-400"
                          : "text-rose-600 dark:text-rose-400"
                      }`}
                    >
                      {describeSaveResult(res)}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900/80 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2 text-xs">
          <button
            ref={cancelBtnRef}
            type="button"
            disabled={req.busy}
            onClick={() => void resolveEditorGuard("cancel", req.id)}
            className="px-3.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 font-medium disabled:opacity-40"
          >
            取消
          </button>

          <div className="flex flex-wrap items-center gap-2">
            {decisions.includes("keep-draft") && (
              <button
                type="button"
                disabled={req.busy}
                onClick={() => void resolveEditorGuard("keep-draft", req.id)}
                className="px-3 py-1.5 rounded-md bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-800 dark:text-amber-300 font-medium disabled:opacity-40"
              >
                保留为内存草稿
              </button>
            )}

            {decisions.includes("discard") && (
              <button
                type="button"
                disabled={req.busy}
                onClick={() => void resolveEditorGuard("discard", req.id)}
                className="px-3 py-1.5 rounded-md bg-rose-600 hover:bg-rose-500 text-white font-medium disabled:opacity-40"
              >
                {req.action === "reload-editor-file"
                  ? "放弃修改并重载"
                  : req.action === "exit-application"
                  ? "放弃修改并退出"
                  : "放弃修改并继续"}
              </button>
            )}

            {decisions.includes("save") && (
              <button
                type="button"
                disabled={req.busy || hasOnlyOffline}
                onClick={() => void resolveEditorGuard("save", req.id)}
                className="px-3.5 py-1.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white font-medium disabled:opacity-40"
                title={hasOnlyOffline ? "所有受影响文件均为离线草稿，无法直接保存" : undefined}
              >
                {req.busy
                  ? "保存中..."
                  : req.action === "exit-application"
                  ? "全部保存并退出"
                  : affected.length > 1
                  ? "全部保存并继续"
                  : "保存并关闭"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
