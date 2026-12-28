import React, { useId } from "react";
import { AlertTriangle, ShieldCheck } from "lucide-react";
import { useAppStore } from "../../store/useAppStore";

export const HostKeyModal: React.FC = () => {
  const pending = useAppStore((s) => s.pendingHostKey);
  const confirm = useAppStore((s) => s.confirmHostKeyAndConnect);
  const cancel = useAppStore((s) => s.cancelHostKeyPrompt);
  const titleId = useId();
  const descriptionId = useId();

  if (!pending) return null;
  const { prompt } = pending;
  const isMismatch = !!prompt.previous_fingerprint;

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-black/55 dark:bg-black/70 backdrop-blur-sm p-4">
      <div
        data-dialog-request={`${pending.sessionId}:${prompt.fingerprint}`}
        role="alertdialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        className="w-full max-w-md max-h-full overflow-y-auto rounded-xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700 shadow-2xl focus:outline-2 focus:outline-offset-2 focus:outline-sky-500"
      >
        <div
          className={`px-5 py-3.5 border-b flex items-center gap-2.5 ${
            isMismatch
              ? "bg-rose-50 dark:bg-rose-950/50 border-rose-200 dark:border-rose-500/40 text-rose-800 dark:text-rose-200"
              : "bg-slate-50 dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-slate-900 dark:text-slate-100"
          }`}
        >
          {isMismatch ? (
            <AlertTriangle className="w-5 h-5 text-rose-500 dark:text-rose-400 shrink-0" />
          ) : (
            <ShieldCheck className="w-5 h-5 text-sky-600 dark:text-sky-400 shrink-0" />
          )}
          <h2 id={titleId} className="text-sm font-semibold">
            {isMismatch ? "警告：远程主机密钥指纹已变化" : "首次连接主机指纹确认 (TOFU)"}
          </h2>
        </div>

        <div className="p-5 space-y-3 text-xs text-slate-700 dark:text-slate-300">
          <p id={descriptionId} className="leading-relaxed">
            {isMismatch
              ? "检测到目标服务器的 SSH 公钥与此前信任的指纹不一致！这可能是服务器重装，也可能是中间人攻击，请务必核对后再继续。"
              : "即将连接一台尚未记录的 SSH 服务器，请确认以下公钥指纹无误："}
          </p>

          <div className="rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 p-3 space-y-1.5 font-mono text-[11px]">
            <div>
              <span className="text-slate-500">主机: </span>
              <span className="text-slate-900 dark:text-slate-100">
                {prompt.host}:{prompt.port}
              </span>
            </div>
            <div>
              <span className="text-slate-500">算法: </span>
              <span className="text-sky-600 dark:text-sky-300">{prompt.algorithm}</span>
            </div>
            <div className="break-all">
              <span className="text-slate-500">当前指纹: </span>
              <span className="text-emerald-700 dark:text-emerald-300">{prompt.fingerprint}</span>
            </div>
            {prompt.previous_fingerprint && (
              <div className="break-all">
                <span className="text-slate-500">原指纹: </span>
                <span className="text-rose-600 dark:text-rose-400">
                  {prompt.previous_fingerprint}
                </span>
              </div>
            )}
          </div>
        </div>

        <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900/80 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2">
          <button
            data-dialog-initial-focus
            type="button"
            onClick={cancel}
            className="px-3.5 py-1.5 rounded-md text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-800"
          >
            拒绝连接
          </button>
          <button
            type="button"
            onClick={() => void confirm()}
            className={`px-4 py-1.5 rounded-md text-xs font-medium text-white ${
              isMismatch ? "bg-rose-600 hover:bg-rose-500" : "bg-sky-600 hover:bg-sky-500"
            }`}
          >
            信任并继续连接
          </button>
        </div>
      </div>
    </div>
  );
};
