import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  Folder,
  File,
  Loader2,
  RotateCcw,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { isTransferTerminal } from "../../lib/editorGuard";
import { formatBytes } from "../../lib/ipc";
import { useAppStore } from "../../store/useAppStore";
import type { TransferPhase } from "../../types";

const PHASE_LABELS: Record<TransferPhase, string> = {
  preparing: "准备中",
  awaiting_decision: "等待冲突确认",
  transferring: "传输中",
  verifying: "校验中",
  committing: "正在提交",
  recovering: "正在恢复",
  cancelling: "正在取消...",
  completed: "已完成",
  skipped: "已跳过",
  cancelled: "已取消",
  failed: "失败",
  recovery_required: "需要手动恢复",
};

export const TransferManagerModal: React.FC = () => {
  const open = useAppStore((s) => s.transferModalOpen);
  const setOpen = useAppStore((s) => s.setTransferModalOpen);
  const transfers = useAppStore((s) => s.transfers);
  const cancelTransfer = useAppStore((s) => s.cancelTransfer);
  const retryTransfer = useAppStore((s) => s.retryTransfer);
  const removeTransfer = useAppStore((s) => s.removeTransfer);
  const clearCompletedTransfers = useAppStore((s) => s.clearCompletedTransfers);

  const [filter, setFilter] = useState<"all" | "active" | "completed" | "failed">("all");

  const counts = useMemo(() => {
    let active = 0;
    let completed = 0;
    let failed = 0;
    for (const t of transfers) {
      if (!isTransferTerminal(t.status)) active++;
      else if (t.status === "completed" || t.status === "skipped") completed++;
      else failed++;
    }
    return { all: transfers.length, active, completed, failed };
  }, [transfers]);

  const filtered = useMemo(() => {
    if (filter === "all") return transfers;
    if (filter === "active") return transfers.filter((t) => !isTransferTerminal(t.status));
    if (filter === "completed") {
      return transfers.filter((t) => t.status === "completed" || t.status === "skipped");
    }
    return transfers.filter(
      (t) =>
        t.status === "failed" ||
        t.status === "cancelled" ||
        t.status === "recovery_required"
    );
  }, [transfers, filter]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/65 backdrop-blur-xs p-4">
      <div className="w-full max-w-3xl max-h-[82vh] rounded-xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700/80 shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              上下载传输管理
            </h3>
            <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-900 rounded-lg p-0.5 border border-slate-200 dark:border-slate-800 text-xs">
              {(
                [
                  { id: "all", label: `全部 (${counts.all})` },
                  { id: "active", label: `进行中 (${counts.active})` },
                  { id: "completed", label: `已完成 (${counts.completed})` },
                  { id: "failed", label: `失败/取消 (${counts.failed})` },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  onClick={() => setFilter(t.id)}
                  className={`px-2.5 py-1 rounded-md transition-colors ${
                    filter === t.id
                      ? "bg-white dark:bg-slate-800 text-sky-600 dark:text-sky-300 font-medium shadow-xs"
                      : "text-slate-500 dark:text-slate-400 hover:text-slate-800 dark:hover:text-slate-200"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {counts.completed + counts.failed > 0 && (
              <button
                onClick={clearCompletedTransfers}
                className="px-2.5 py-1 rounded-md text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 flex items-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                清理已完成
              </button>
            )}
            <button
              onClick={() => setOpen(false)}
              className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* List */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
          {filtered.length === 0 ? (
            <div className="py-16 text-center text-xs text-slate-400 dark:text-slate-500">
              暂无符合条件的传输任务
            </div>
          ) : (
            filtered.map((task) => {
              const terminal = isTransferTerminal(task.status);
              const pct =
                task.status === "completed"
                  ? 100
                  : task.totalBytes > 0
                  ? Math.min(100, Math.round((task.transferredBytes / task.totalBytes) * 100))
                  : 0;
              return (
                <div
                  key={task.id}
                  className={`p-3 rounded-lg bg-slate-50 dark:bg-slate-900/70 border space-y-2 text-xs ${
                    task.status === "recovery_required"
                      ? "border-amber-400 dark:border-amber-600"
                      : "border-slate-200 dark:border-slate-800"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`p-1.5 rounded-md shrink-0 ${
                          task.direction === "upload"
                            ? "bg-sky-500/15 text-sky-600 dark:text-sky-400"
                            : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                        }`}
                        title={task.direction === "upload" ? "上传" : "下载"}
                      >
                        {task.direction === "upload" ? (
                          <ArrowUpFromLine className="w-3.5 h-3.5" />
                        ) : (
                          <ArrowDownToLine className="w-3.5 h-3.5" />
                        )}
                      </span>
                      {task.isDir ? (
                        <Folder className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      ) : (
                        <File className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      )}
                      <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                        {task.fileName}
                      </span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300 font-mono shrink-0">
                        {task.hostLabel}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {!terminal && (
                        <>
                          {task.status === "transferring" && (
                            <span className="font-mono text-[11px] text-sky-600 dark:text-sky-400">
                              {formatBytes(task.speedBps)}/s
                            </span>
                          )}
                          <span className="flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400 font-medium">
                            <Loader2 className="w-3 h-3 animate-spin" />
                            {PHASE_LABELS[task.status]}
                          </span>
                          <button
                            disabled={task.status === "cancelling"}
                            onClick={() => void cancelTransfer(task.id)}
                            className="px-2 py-0.5 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-600 dark:text-rose-400 text-[11px] font-medium disabled:opacity-45"
                            title={
                              task.status === "committing"
                                ? "正在完成当前文件提交，点击后将停止后续文件"
                                : "取消传输"
                            }
                          >
                            {task.status === "cancelling" ? "取消中" : "取消"}
                          </button>
                        </>
                      )}
                      {(task.status === "completed" || task.status === "skipped") && (
                        <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400 text-[11px] font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" /> {PHASE_LABELS[task.status]}
                        </span>
                      )}
                      {task.status === "recovery_required" && (
                        <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400 text-[11px] font-semibold">
                          <AlertTriangle className="w-3.5 h-3.5" /> {PHASE_LABELS[task.status]}
                        </span>
                      )}
                      {(task.status === "failed" || task.status === "cancelled") && (
                        <>
                          <span className="flex items-center gap-1 text-rose-600 dark:text-rose-400 text-[11px] font-medium">
                            <XCircle className="w-3.5 h-3.5" />
                            {PHASE_LABELS[task.status]}
                          </span>
                          <button
                            onClick={() => void retryTransfer(task.id)}
                            className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300"
                            title="重试"
                          >
                            <RotateCcw className="w-3.5 h-3.5" />
                          </button>
                        </>
                      )}
                      {terminal && (
                        <button
                          onClick={() => removeTransfer(task.id)}
                          className="p-1 rounded hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-400 hover:text-rose-500"
                          title="移除记录"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Progress bar */}
                  <div className="flex items-center gap-2.5">
                    <div className="flex-1 h-1.5 bg-slate-200 dark:bg-slate-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-150 ${
                          task.status === "recovery_required"
                            ? "bg-amber-500"
                            : task.status === "failed" || task.status === "cancelled"
                            ? "bg-rose-500"
                            : task.status === "completed"
                            ? "bg-emerald-500"
                            : task.status === "skipped"
                            ? "bg-slate-400"
                            : task.direction === "upload"
                            ? "bg-sky-500"
                            : "bg-emerald-500"
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 shrink-0 w-36 text-right">
                      {formatBytes(task.transferredBytes)} / {formatBytes(task.totalBytes)} ({pct}%)
                    </span>
                  </div>

                  {/* Path Details */}
                  <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-slate-500 dark:text-slate-400">
                    <span className="truncate" title={task.localPath}>
                      本地: {task.localPath}
                    </span>
                    <span className="shrink-0">
                      {task.direction === "upload" ? "→" : "←"}
                    </span>
                    <span className="truncate" title={task.remotePath}>
                      远端: {task.remotePath}
                    </span>
                  </div>

                  {task.stats && task.stats.total_files > 1 && (
                    <div className="text-[10px] font-mono text-slate-500 dark:text-slate-400 flex items-center gap-3">
                      <span>总计: {task.stats.total_files}</span>
                      <span className="text-emerald-600 dark:text-emerald-400">
                        成功: {task.stats.succeeded}
                      </span>
                      <span>跳过: {task.stats.skipped}</span>
                      {task.stats.failed > 0 && (
                        <span className="text-rose-500">失败: {task.stats.failed}</span>
                      )}
                      {task.stats.cancelled > 0 && (
                        <span className="text-amber-500">取消: {task.stats.cancelled}</span>
                      )}
                    </div>
                  )}

                  {task.backupPath && task.backupStatus !== "cleaned" && (
                    <div
                      className={`text-[11px] font-mono border rounded px-2 py-1 break-all ${
                        task.backupStatus === "unverified"
                          ? "text-rose-700 dark:text-rose-300 bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-800/60"
                          : "text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800/60"
                      }`}
                    >
                      {task.backupStatus === "unverified"
                        ? "未核实残留文件（不可作为已验证恢复副本）: "
                        : task.backupStatus === "active"
                        ? "临时恢复副本处理中: "
                        : "已保留恢复副本: "}
                      {task.backupPath}
                    </div>
                  )}

                  {task.cleanupWarning && (
                    <div className="text-[11px] text-amber-700 dark:text-amber-300">
                      清理提示: {task.cleanupWarning}
                    </div>
                  )}

                  {task.error && (
                    <div
                      className={`text-[11px] ${
                        task.status === "recovery_required"
                          ? "text-amber-700 dark:text-amber-300"
                          : "text-rose-600 dark:text-rose-400"
                      }`}
                    >
                      {task.error}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
