import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, FileWarning, X } from "lucide-react";
import { formatBytes, formatMtime } from "../../lib/ipc";
import { validateRemoteEntryName } from "../../lib/editorGuard";
import { useAppStore } from "../../store/useAppStore";
import type { TransferConflictPayload } from "../../types";
import { isComposingKey } from "../Modals/useDialogIsolation";

export const TransferConflictModal: React.FC = () => {
  const pendingConflicts = useAppStore((s) => s.pendingConflicts);
  const conflict = pendingConflicts[0];
  if (!conflict) return null;
  return <TransferConflict key={conflict.conflict_id} conflict={conflict} queueLength={pendingConflicts.length} />;
};

interface TransferConflictProps {
  conflict: TransferConflictPayload;
  queueLength: number;
}

const TransferConflict: React.FC<TransferConflictProps> = ({ conflict, queueLength }) => {
  const isSubmitting = useAppStore((s) => Boolean(s.submittingConflictIds[conflict.conflict_id]));
  const transfers = useAppStore((s) => s.transfers);
  const tabs = useAppStore((s) => s.tabs);
  const resolveTransferConflict = useAppStore((s) => s.resolveTransferConflict);
  const [saveAsMode, setSaveAsMode] = useState(false);
  const [newName, setNewName] = useState(conflict.file_name);
  const [nameError, setNameError] = useState<string | null>(null);
  const [applyRemaining, setApplyRemaining] = useState(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const composing = useRef(false);
  const titleId = useId();
  const descriptionId = useId();
  const nameId = useId();

  useLayoutEffect(() => {
    if (saveAsMode) nameInputRef.current?.focus();
  }, [saveAsMode]);

  const isUpload = conflict.direction === "upload";

  // R01-P1-03: Bind host identity strictly from the owning transfer / tab_id (NEVER activeTabId!).
  const ownerTask = transfers.find(
    (t) => t.id === conflict.transfer_id && t.tabId === conflict.tab_id
  );
  const ownerTab = tabs.find((t) => t.id === conflict.tab_id);
  const hostLabel = conflict.host_label || ownerTask?.hostLabel || ownerTab?.title || "";
  const hostEndpoint = conflict.host_endpoint || ownerTask?.hostEndpoint || ownerTab?.subtitle || "";
  const identityValid =
    Boolean(hostLabel.trim()) &&
    Boolean(hostEndpoint.trim()) &&
    (!ownerTask || ownerTask.tabId === conflict.tab_id);
  const overwriteAllowed = identityValid && conflict.allow_overwrite !== false;

  const handleConfirmSaveAs = () => {
    const err = validateRemoteEntryName(newName);
    if (err) {
      setNameError(err);
      return;
    }
    if (newName === conflict.file_name) {
      setNameError("请输入与原文件不同的新名称");
      return;
    }
    void resolveTransferConflict(conflict, { action: "save_as", new_name: newName });
  };

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-black/55 dark:bg-black/70 backdrop-blur-xs p-4">
      <div
        data-dialog-request={conflict.conflict_id}
        role="alertdialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        aria-busy={isSubmitting}
        tabIndex={-1}
        className="w-full max-w-lg max-h-full overflow-y-auto rounded-xl bg-white dark:bg-[#111827] border border-amber-300 dark:border-amber-700/70 shadow-2xl focus:outline-2 focus:outline-offset-2 focus:outline-sky-500"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-amber-600 dark:text-amber-400">
            {conflict.target_changed ? (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            ) : (
              <FileWarning className="w-4 h-4 shrink-0" />
            )}
            <h3 id={titleId} className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              {conflict.target_changed
                ? isUpload
                  ? "远端文件已变化，需要重新确认"
                  : "本地目标已变化，需要重新确认"
                : isUpload
                ? "远端文件已存在"
                : "本地文件已存在"}
            </h3>
            {queueLength > 1 && (
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-700 dark:text-amber-300">
                1 / {queueLength}
              </span>
            )}
          </div>
          <button
            disabled={isSubmitting}
            onClick={() => void resolveTransferConflict(conflict, { action: "cancel" })}
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 disabled:opacity-40"
            title="取消传输 (Esc)"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-3 text-xs text-slate-700 dark:text-slate-300">
          <p id={descriptionId} className="leading-relaxed">
            {conflict.reason ||
              (isUpload
                ? "远端文件已存在，覆盖操作将替换原有内容。请选择处理方式。"
                : "本地文件已存在，覆盖操作将替换原有内容。请选择处理方式。")}
          </p>

          <div className="rounded-lg bg-slate-50 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3 space-y-1.5 font-mono text-[11px]">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-1.5 border-b border-slate-200 dark:border-slate-800">
              <div>
                <span className="text-slate-400">目标会话: </span>
                <span className="text-slate-900 dark:text-slate-100 font-semibold">
                  {hostLabel || "未知会话"}
                </span>
                {hostEndpoint && (
                  <span className="ml-1.5 text-sky-600 dark:text-sky-400">
                    ({hostEndpoint})
                  </span>
                )}
              </div>
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                {isUpload ? "上传" : "下载"} · {conflict.transfer_id.slice(-8)}
              </span>
            </div>
            <div className="break-all">
              <span className="text-slate-400">{isUpload ? "远端路径: " : "本地路径: "}</span>
              <span className="text-slate-900 dark:text-slate-100">
                {isUpload ? conflict.remote_path : conflict.local_path}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-200 dark:border-slate-800">
              <div>
                <div className="text-slate-400">原有文件</div>
                <div className="text-slate-800 dark:text-slate-200">
                  {formatBytes(conflict.existing_size)}
                </div>
                <div className="text-slate-500 text-[10px]">
                  {formatMtime(conflict.existing_mtime)}
                </div>
              </div>
              <div>
                <div className="text-slate-400">待写入文件</div>
                <div className="text-sky-600 dark:text-sky-400">
                  {formatBytes(conflict.new_size)}
                </div>
              </div>
            </div>
          </div>

          {!identityValid && (
            <p className="text-[11px] text-rose-600 dark:text-rose-400">
              无法核实此冲突所属的目标主机身份，为安全起见已禁用“确认覆盖”。请选择跳过、另存为或取消。
            </p>
          )}

          {isUpload && (
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              说明：确认覆盖将先独立暂存并校验 SHA-256、建立可验证恢复副本，再执行受保护原位写入。如远端不支持所需保护能力或空间不足，将拒绝覆盖并保留原文件。
            </p>
          )}

          {saveAsMode && (
            <div className="space-y-1.5 pt-1">
              <label htmlFor={nameId} className="block text-[11px] font-medium text-slate-600 dark:text-slate-300">
                输入新文件名（另存为）
              </label>
              <div className="flex items-center gap-2">
                <input
                  id={nameId}
                  ref={nameInputRef}
                  disabled={isSubmitting}
                  value={newName}
                  onCompositionStart={() => { composing.current = true; }}
                  onCompositionEnd={() => { composing.current = false; }}
                  onBlur={() => { composing.current = false; }}
                  onChange={(e) => {
                    setNewName(e.target.value);
                    setNameError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.repeat && !composing.current && !isComposingKey(e.nativeEvent)) {
                      e.preventDefault();
                      handleConfirmSaveAs();
                    }
                  }}
                  className="flex-1 h-8 px-2.5 rounded-md bg-white dark:bg-slate-950 border border-sky-400 dark:border-sky-600 font-mono text-xs outline-none disabled:opacity-50"
                />
                <button
                  disabled={isSubmitting}
                  type="button"
                  onClick={handleConfirmSaveAs}
                  className="h-8 px-3 rounded-md bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium disabled:opacity-45"
                >
                  确定另存
                </button>
              </div>
              {nameError && <div role="status" className="text-[11px] text-rose-500">{nameError}</div>}
            </div>
          )}
          {isSubmitting && <p role="status" className="text-slate-500">正在提交处理选择…</p>}

          {conflict.can_apply_remaining && !saveAsMode && (
            <label className="flex items-center gap-2 pt-1 text-[11px] text-slate-600 dark:text-slate-400 cursor-pointer select-none">
              <input
                type="checkbox"
                disabled={isSubmitting}
                checked={applyRemaining}
                onChange={(e) => setApplyRemaining(e.target.checked)}
                className="accent-sky-500"
              />
              对本次传输任务中剩余的同名冲突应用相同选择（跳过/覆盖；目标变化时仍会重新确认）
            </label>
          )}
        </div>

        {/* Footer — Cancel focused by default */}
        <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900/80 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 text-xs">
          <button
            data-dialog-initial-focus
            data-dialog-escape
            disabled={isSubmitting}
            type="button"
            onClick={() => void resolveTransferConflict(conflict, { action: "cancel" })}
            className="px-3.5 py-1.5 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 font-medium disabled:opacity-45"
          >
            取消传输
          </button>

          <div className="flex items-center gap-2">
            <button
              disabled={isSubmitting}
              type="button"
              onClick={() =>
                void resolveTransferConflict(conflict, {
                  action: "skip",
                  apply_to_remaining: applyRemaining,
                })
              }
              className="px-3 py-1.5 rounded-md bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 text-slate-800 dark:text-slate-100 font-medium disabled:opacity-45"
            >
              跳过
            </button>
            <button
              disabled={isSubmitting}
              type="button"
              onClick={() => setSaveAsMode((v) => !v)}
              className="px-3 py-1.5 rounded-md bg-sky-500/15 hover:bg-sky-500/25 text-sky-700 dark:text-sky-300 border border-sky-500/30 font-medium disabled:opacity-45"
            >
              另存为
            </button>
            <button
              disabled={isSubmitting || !overwriteAllowed}
              type="button"
              onClick={() =>
                void resolveTransferConflict(conflict, {
                  action: "overwrite",
                  apply_to_remaining: applyRemaining,
                })
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                }
              }}
              className="px-3.5 py-1.5 rounded-md bg-rose-600 hover:bg-rose-500 text-white font-medium disabled:opacity-40 disabled:cursor-not-allowed"
            >
              确认覆盖
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
