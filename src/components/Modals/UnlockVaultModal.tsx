import React, { useState } from "react";
import { Lock } from "lucide-react";
import { useAppStore } from "../../store/useAppStore";

export const UnlockVaultModal: React.FC = () => {
  const vaultStatus = useAppStore((s) => s.vaultStatus);
  const unlockVault = useAppStore((s) => s.unlockVault);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  if (!vaultStatus.locked) return null;

  const handleUnlock = async () => {
    if (!password) return;
    setLoading(true);
    setError("");
    try {
      await unlockVault(password);
      setPassword("");
    } catch {
      setError("主密码错误，请重试");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 dark:bg-[#080c14]/90 backdrop-blur-md p-4">
      <div className="w-full max-w-sm rounded-2xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700/80 p-6 shadow-2xl space-y-4">
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="w-12 h-12 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center">
            <Lock className="w-6 h-6 text-sky-600 dark:text-sky-400" />
          </div>
          <h2 className="text-base font-semibold text-slate-900 dark:text-slate-100">
            解锁 NextShell 凭证库
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            请输入主密码以解密已保存的 SSH 凭据
          </p>
        </div>

        <div className="space-y-2">
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void handleUnlock()}
            autoFocus
            placeholder="输入主密码..."
            className="w-full bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-lg px-3 py-2 text-sm text-slate-900 dark:text-slate-100 outline-none focus:border-sky-500"
          />
          {error && <div className="text-xs text-rose-500 dark:text-rose-400">{error}</div>}
          <button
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
