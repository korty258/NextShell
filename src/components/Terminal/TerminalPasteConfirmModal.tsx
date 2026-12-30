import React, { useId } from "react";
import type { TerminalPasteRequest } from "./terminalClipboard";

export const TerminalPasteConfirmModal: React.FC<{ request: TerminalPasteRequest }> = ({ request }) => {
  const titleId = useId();
  const descriptionId = useId();

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-black/55 dark:bg-black/70 backdrop-blur-xs p-4">
      <section
        data-dialog-request={request.id}
        data-terminal-paste-dialog
        data-dialog-protect-space
        role="dialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        className="w-full max-w-xl max-h-full overflow-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111827] shadow-2xl"
      >
        <header className="border-b border-slate-200 dark:border-slate-800 px-5 py-3">
          <h2 id={titleId} className="text-sm font-semibold">确认粘贴</h2>
        </header>
        <div className="space-y-2.5 p-5 text-xs">
          <p className="break-all">
            目标会话 <strong>{request.title}</strong>
            {!request.copyFailed && ` · ${request.lineCount} 行（含空行）`}
          </p>
          {request.copyFailed ? (
            <p id={descriptionId} className="text-amber-700 dark:text-amber-300">
              上次终端复制失败，系统剪贴板可能仍有旧内容。请确认是否继续使用剪贴板。
            </p>
          ) : (
            <>
              <p id={descriptionId} className="text-amber-700 dark:text-amber-300">
                此内容包含换行，粘贴后 Shell 可能立即执行命令。请先检查内容。
              </p>
              <pre
                aria-label="粘贴内容预览"
                tabIndex={0}
                className="max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-3 font-mono"
              >{request.preview}</pre>
              {request.truncated && <p className="text-slate-500 dark:text-slate-400">预览已截断，确认后将粘贴完整内容。</p>}
            </>
          )}
        </div>
        <footer className="flex justify-end gap-2 border-t border-slate-200 dark:border-slate-800 px-5 py-3 text-xs">
          <button
            type="button"
            data-dialog-initial-focus
            data-dialog-escape
            onClick={request.cancel}
            className="rounded-md border border-slate-300 dark:border-slate-700 px-3.5 py-1.5 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            取消
          </button>
          <button
            type="button"
            onClick={request.confirm}
            className="rounded-md bg-sky-700 hover:bg-sky-600 px-3.5 py-1.5 font-medium text-white"
          >
            {request.copyFailed ? "继续使用剪贴板" : "确认粘贴"}
          </button>
        </footer>
      </section>
    </div>
  );
};
