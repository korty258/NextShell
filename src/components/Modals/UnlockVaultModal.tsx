import React, { useId, useRef, useState } from "react";
import { Lock } from "lucide-react";
import { useAppStore } from "../../store/useAppStore";
import { isComposingKey } from "./useDialogIsolation";

export const UnlockVaultModal: React.FC = () => {
  const vaultStatus = useAppStore((s) => s.vaultStatus);
  const unlockVault = useAppStore((s) => s.unlockVault);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const unlocking = useRef(false);
  const titleId = useId();
  const descriptionId = useId();

  if (!vaultStatus.locked) return null;

  const handleUnlock = async () => {
    if (!password || unlocking.current) return;
    unlocking.current = true;
    setLoading(true);
    setError("");
    try {
      await unlockVault(password);
      setPassword("");
    } catch {
      setError("主密码错误，请重试");
    } finally {
      unlocking.current = false;
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 flex items-center justify-center bg-slate-900/40 dark:bg-[#080c14]/90 backdrop-blur-md p-4">
      <div
        data-dialog-request="vault"
        role="dialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        aria-busy={loading}
        tabIndex={-1}
        className="w-full max-w-sm max-h-full overflow-y-auto rounded-2xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700/80 p-6 shadow-2xl space-y-4 focus:outline-2 focus:outline-offset-2 focus:outline-sky-500"
      >
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="w-12 h-12 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center">
            <Lock className="w-6 h-6 text-sky-600 dark:text-sky-400" />
          </div>
          <h2 id={titleId} className="text-base font-semibold text-slate-900 dark:text-slate-100">
            解锁 NextShell 凭证库
          </h2>
          <p id={descriptionId} className="text-xs text-slate-500 dark:text-slate-400">
            请输入主密码以解密已保存的 SSH 凭据
          </p>
        </div>

        <div className="space-y-2">
          <input
            data-dialog-initial-focus
            aria-label="主密码"
            type="password"
            disabled={loading}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.repeat && !isComposingKey(e.nativeEvent)) {
                e.preventDefault();
                void handleUnlock();
              }
            }}
            placeholder="输入主密码..."
            className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg px-3 py-2 text-sm text-slate-900 dark:text-slate-100 outline-none focus:border-sky-500"
          />
          {error && <div role="status" className="text-xs text-rose-500 dark:text-rose-400">{error}</div>}
          <button
            type="button"
            disabled={loading || !password}
            onClick={() => void handleUnlock()}
            className="w-full py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-sm font-medium disabled:opacity-40 transition-colors"
          >
            {loading ? "正在解密..." : "解锁"}
          </button>
        </div>
      </div>
    </div>
  );
};
