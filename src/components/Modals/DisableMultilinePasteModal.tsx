import React, { useId } from "react";

export const DisableMultilinePasteModal: React.FC<{
  requestId: number;
  onResolve: (approved: boolean) => void;
}> = ({ requestId, onResolve }) => {
  const title = useId();
  const warning = useId();
  return (
    <div className="fixed inset-0 flex items-center justify-center bg-black/55 dark:bg-black/70 backdrop-blur-xs p-4">
      <section
        role="alertdialog"
        tabIndex={-1}
        aria-labelledby={title}
        aria-describedby={warning}
        data-dialog-request={String(requestId)}
        data-dialog-protect-space
        className="w-full max-w-md max-h-full overflow-auto rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-[#111827] shadow-2xl"
      >
        <header className="border-b border-slate-200 dark:border-slate-800 px-5 py-3">
          <h2 id={title} className="text-sm font-semibold">关闭多行粘贴确认？</h2>
        </header>
        <p id={warning} className="p-5 text-xs leading-relaxed text-amber-700 dark:text-amber-300">
          关闭后，粘贴包含换行的内容可能直接执行命令，请仅粘贴可信内容。
        </p>
        <footer className="flex justify-end gap-2 border-t border-slate-200 dark:border-slate-800 px-5 py-3 text-xs">
          <button
            type="button"
            data-dialog-initial-focus
            data-dialog-escape
            onClick={() => onResolve(false)}
            className="rounded-md border border-slate-300 dark:border-slate-700 px-3.5 py-1.5 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => onResolve(true)}
            className="rounded-md bg-amber-700 hover:bg-amber-600 px-3.5 py-1.5 font-medium text-white"
          >
            确认关闭
          </button>
        </footer>
      </section>
    </div>
  );
};
