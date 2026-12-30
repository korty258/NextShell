import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  Archive,
  Download,
  FileInput,
  Keyboard,
  Lock,
  Monitor,
  Moon,
  Palette,
  Shield,
  Sun,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api } from "../../lib/ipc";
import { resolveTerminalTheme, TERMINAL_THEMES } from "../../lib/themes";
import { useAppStore } from "../../store/useAppStore";
import type { KnownHostEntry } from "../../types";
import { TerminalBehaviorSettings } from "./TerminalBehaviorSettings";

export const SettingsModal: React.FC = () => {
  const open = useAppStore((s) => s.settingsModalOpen);
  const setOpen = useAppStore((s) => s.setSettingsModalOpen);
  const preferences = useAppStore((s) => s.preferences);
  const systemDark = useAppStore((s) => s.systemDark);
  const updatePreferences = useAppStore((s) => s.updatePreferences);
  const vaultStatus = useAppStore((s) => s.vaultStatus);
  const setMasterPassword = useAppStore((s) => s.setMasterPassword);
  const lockVault = useAppStore((s) => s.lockVault);
  const refreshVaultData = useAppStore((s) => s.refreshVaultData);
  const showToast = useAppStore((s) => s.showToast);
  const tab = useAppStore((s) => s.settingsPage);
  const setTab = useAppStore((s) => s.setSettingsPage);
  const requestDisableMultilinePaste = useAppStore((s) => s.requestDisableMultilinePaste);
  const multilinePastePreferenceSaving = useAppStore((s) => s.multilinePastePreferenceSaving);

  const [newPwd, setNewPwd] = useState("");
  const [backupPwd, setBackupPwd] = useState("");
  const [busyBackup, setBusyBackup] = useState(false);
  const [knownHosts, setKnownHosts] = useState<KnownHostEntry[]>([]);
  const navigation = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    if (open) navigation.current?.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (open && tab === "security") {
      void api.listKnownHosts().then(setKnownHosts).catch(() => {});
    }
  }, [open, tab]);

  if (!open) return null;

  const isDark =
    preferences.ui_theme === "dark" || (preferences.ui_theme === "system" && systemDark);

  const handleExportBackup = async () => {
    if (!backupPwd.trim()) {
      showToast("error", "请先输入备份加密密码");
      return;
    }
    const dest = await saveDialog({
      defaultPath: `nextshell-backup-${new Date().toISOString().slice(0, 10)}.nsbackup`,
      filters: [{ name: "NextShell 加密备份", extensions: ["nsbackup"] }],
      title: "导出加密备份文件",
    });
    if (!dest) return;
    setBusyBackup(true);
    try {
      const res = await api.vaultExportBackup(backupPwd, dest);
      showToast(
        "success",
        `导出成功：${res.sessions_added} 台主机、${res.quick_commands_added} 条快捷指令`
      );
      setBackupPwd("");
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      showToast("error", `导出失败: ${msg}`);
    } finally {
      setBusyBackup(false);
    }
  };

  const handleImportBackup = async () => {
    if (!backupPwd.trim()) {
      showToast("error", "请先输入该备份文件对应的解密密码");
      return;
    }
    const src = await openDialog({
      multiple: false,
      directory: false,
      filters: [{ name: "NextShell 加密备份", extensions: ["nsbackup"] }],
      title: "选择加密备份文件",
    });
    if (!src || Array.isArray(src)) return;
    setBusyBackup(true);
    try {
      const res = await api.vaultImportBackup(backupPwd, src);
      await refreshVaultData();
      showToast(
        "success",
        `导入完成：新增 ${res.sessions_added} 台主机（跳过重复 ${res.sessions_skipped}），${res.quick_commands_added} 条指令`
      );
      setBackupPwd("");
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      showToast("error", `导入失败: ${msg}`);
    } finally {
      setBusyBackup(false);
    }
  };

  const handleImportOpenSsh = async (pickCustom: boolean) => {
    let customPath: string | null = null;
    if (pickCustom) {
      const defaultDir = await api.getDefaultSshDir().catch(() => null);
      const picked = await openDialog({
        multiple: false,
        directory: false,
        defaultPath: defaultDir ?? undefined,
        title: "选择 OpenSSH 配置文件 (config)",
      });
      if (!picked || Array.isArray(picked)) return;
      customPath = picked;
    }
    setBusyBackup(true);
    try {
      const res = await api.vaultImportOpensshConfig(customPath);
      await refreshVaultData();
      if (res.sessions_added === 0 && res.sessions_skipped === 0) {
        showToast("info", "配置文件中未发现可导入的独立 Host 条目");
      } else {
        showToast(
          "success",
          `OpenSSH 导入完成：新增 ${res.sessions_added} 台主机（跳过重复 ${res.sessions_skipped}）`
        );
      }
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      showToast("error", `导入失败: ${msg}`);
    } finally {
      setBusyBackup(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/65 backdrop-blur-sm p-4">
      <div className="w-full max-w-2xl rounded-xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700/80 shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        <div className="shrink-0 px-4 sm:px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-2">
          <div className="min-w-0 flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              偏好设置与安全中心
            </h3>
            <nav ref={navigation} aria-label="设置页面" className="flex flex-wrap items-center gap-1 bg-slate-100 dark:bg-slate-900 rounded-lg p-0.5 border border-slate-200 dark:border-slate-800">
              <button
                onClick={() => setTab("appearance")}
                aria-current={tab === "appearance" ? "page" : undefined}
                className={`px-2.5 py-1 rounded-md text-xs flex items-center gap-1.5 ${
                  tab === "appearance"
                    ? "bg-white dark:bg-slate-800 text-sky-600 dark:text-sky-300 shadow-xs"
                    : "text-slate-500 dark:text-slate-400"
                }`}
              >
                <Palette className="w-3.5 h-3.5" /> 外观与终端
              </button>
              <button
                onClick={() => setTab("terminal")}
                aria-current={tab === "terminal" ? "page" : undefined}
                className={`px-2.5 py-1 rounded-md text-xs flex items-center gap-1.5 ${
                  tab === "terminal"
                    ? "bg-white dark:bg-slate-800 text-sky-600 dark:text-sky-300 shadow-xs"
                    : "text-slate-500 dark:text-slate-400"
                }`}
              >
                <Keyboard className="w-3.5 h-3.5" /> 终端行为
              </button>
              <button
                onClick={() => setTab("security")}
                aria-current={tab === "security" ? "page" : undefined}
                className={`px-2.5 py-1 rounded-md text-xs flex items-center gap-1.5 ${
                  tab === "security"
                    ? "bg-white dark:bg-slate-800 text-emerald-600 dark:text-emerald-300 shadow-xs"
                    : "text-slate-500 dark:text-slate-400"
                }`}
              >
                <Shield className="w-3.5 h-3.5" /> 安全设置
              </button>
              <button
                onClick={() => setTab("backup")}
                aria-current={tab === "backup" ? "page" : undefined}
                className={`px-2.5 py-1 rounded-md text-xs flex items-center gap-1.5 ${
                  tab === "backup"
                    ? "bg-white dark:bg-slate-800 text-indigo-600 dark:text-indigo-300 shadow-xs"
                    : "text-slate-500 dark:text-slate-400"
                }`}
              >
                <Archive className="w-3.5 h-3.5" /> 备份与恢复
              </button>
            </nav>
          </div>
          <button
            onClick={() => setOpen(false)}
            aria-label="关闭设置"
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div key={tab} className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-5 text-xs space-y-5">
          {tab === "appearance" && (
            <>
              <div>
                <div className="text-slate-700 dark:text-slate-300 font-medium mb-2">
                  界面外观主题
                </div>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: "system", label: "跟随系统", icon: Monitor },
                    { id: "light", label: "浅色模式", icon: Sun },
                    { id: "dark", label: "深色模式", icon: Moon },
                  ].map((item) => {
                    const Icon = item.icon;
                    const active = preferences.ui_theme === item.id;
                    return (
                      <button
                        key={item.id}
                        onClick={() => void updatePreferences({ ui_theme: item.id })}
                        className={`py-2 px-3 rounded-lg border flex items-center justify-center gap-2 font-medium transition-all ${
                          active
                            ? "border-sky-500 bg-sky-500/10 text-sky-700 dark:text-sky-300 ring-1 ring-sky-500/30"
                            : "border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/60 text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-slate-700"
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        <span>{item.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="text-slate-700 dark:text-slate-300 font-medium mb-2">
                  终端配色主题
                </div>
                <div className="grid grid-cols-4 gap-2">
                  {TERMINAL_THEMES.map((t) => {
                    const selected = preferences.theme_id === t.id;
                    const preview = t.id === "system" ? resolveTerminalTheme("system", isDark) : t;
                    return (
                      <button
                        key={t.id}
                        onClick={() => void updatePreferences({ theme_id: t.id })}
                        className={`p-2 rounded-lg border text-left transition-all ${
                          selected
                            ? "border-sky-500 ring-1 ring-sky-500/40 bg-sky-50/70 dark:bg-slate-800/80"
                            : "border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-600 bg-slate-50 dark:bg-slate-900/60"
                        }`}
                      >
                        <div
                          className="h-9 rounded mb-1.5 p-1.5 flex items-end gap-1 font-mono text-[10px] border border-black/10"
                          style={{
                            backgroundColor: preview.xterm.background,
                            color: preview.xterm.foreground,
                          }}
                        >
                          <span style={{ color: preview.xterm.green }}>$</span>
                          <span>ssh</span>
                          <span style={{ color: preview.accent }}>_</span>
                        </div>
                        <div className="text-[11px] font-medium text-slate-800 dark:text-slate-200 truncate">
                          {t.name}
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-4">
                <div>
                  <label className="block text-slate-500 dark:text-slate-400 mb-1">
                    字号 ({preferences.font_size}px)
                  </label>
                  <input
                    type="range"
                    min={11}
                    max={22}
                    value={preferences.font_size}
                    onChange={(e) =>
                      void updatePreferences({ font_size: Number(e.target.value) })
                    }
                    className="w-full accent-sky-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 dark:text-slate-400 mb-1">光标样式</label>
                  <select
                    value={preferences.cursor_style}
                    onChange={(e) => void updatePreferences({ cursor_style: e.target.value })}
                    className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md px-2 py-1.5 text-slate-900 dark:text-slate-100"
                  >
                    <option value="bar">竖线 (Bar)</option>
                    <option value="block">方块 (Block)</option>
                    <option value="underline">下划线 (Underline)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-500 dark:text-slate-400 mb-1">
                    监控刷新周期
                  </label>
                  <select
                    value={preferences.monitor_interval_ms}
                    onChange={(e) =>
                      void updatePreferences({ monitor_interval_ms: Number(e.target.value) })
                    }
                    className="w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md px-2 py-1.5 text-slate-900 dark:text-slate-100"
                  >
                    <option value={1000}>1 秒（高频）</option>
                    <option value={2000}>2 秒（推荐）</option>
                    <option value={5000}>5 秒（低负载）</option>
                  </select>
                </div>
              </div>

            </>
          )}

          {tab === "terminal" && (
            <TerminalBehaviorSettings
              preferences={preferences}
              multilinePastePreferenceSaving={multilinePastePreferenceSaving}
              updatePreferences={updatePreferences}
              requestDisableMultilinePaste={requestDisableMultilinePaste}
            />
          )}

          {tab === "security" && (
            <>
              <div className="p-3.5 rounded-lg bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-slate-800 dark:text-slate-200 font-medium">
                    <Lock className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                    <span>Argon2id + AES-256-GCM 主密码保护</span>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-medium ${
                      vaultStatus.master_password_enabled
                        ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-300"
                        : "bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400"
                    }`}
                  >
                    {vaultStatus.master_password_enabled ? "已启用" : "设备密钥自动解锁"}
                  </span>
                </div>
                <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                  设置主密码后，所有主机登录密码与私钥口令将立即使用新主密码重新加密，启动时需解锁后方可连接 SSH。
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    value={newPwd}
                    onChange={(e) => setNewPwd(e.target.value)}
                    placeholder="输入新主密码..."
                    className="flex-1 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md px-2.5 py-1.5 text-slate-900 dark:text-slate-100 outline-none focus:border-emerald-500"
                  />
                  <button
                    disabled={!newPwd}
                    onClick={async () => {
                      await setMasterPassword(newPwd);
                      setNewPwd("");
                    }}
                    className="px-3 py-1.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white font-medium disabled:opacity-40"
                  >
                    设置/更新主密码
                  </button>
                  {vaultStatus.master_password_enabled && (
                    <>
                      <button
                        onClick={() => void setMasterPassword(null)}
                        className="px-3 py-1.5 rounded-md bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300"
                      >
                        关闭
                      </button>
                      <button
                        onClick={() => {
                          void lockVault();
                          setOpen(false);
                        }}
                        className="px-3 py-1.5 rounded-md bg-amber-600 hover:bg-amber-500 text-white"
                      >
                        立即锁定
                      </button>
                    </>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-slate-700 dark:text-slate-300 font-medium">
                  已信任的 SSH 主机指纹 ({knownHosts.length})
                </div>
                {knownHosts.length === 0 ? (
                  <div className="text-slate-500 py-4 text-center border border-slate-200 dark:border-slate-800 rounded-lg">
                    暂无已记录的 SSH 主机指纹
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {knownHosts.map((kh) => (
                      <div
                        key={`${kh.host}:${kh.port}`}
                        className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 font-mono text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="text-slate-800 dark:text-slate-200">
                            {kh.host}:{kh.port}{" "}
                            <span className="text-sky-600 dark:text-sky-400">({kh.algorithm})</span>
                          </div>
                          <div className="text-slate-500 truncate">{kh.fingerprint}</div>
                        </div>
                        <button
                          onClick={async () => {
                            await api.removeKnownHost(kh.host, kh.port);
                            setKnownHosts((prev) =>
                              prev.filter((x) => !(x.host === kh.host && x.port === kh.port))
                            );
                          }}
                          className="p-1.5 rounded hover:bg-rose-500/15 text-slate-400 hover:text-rose-500 dark:hover:text-rose-400 shrink-0"
                          title="移除信任"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}

          {tab === "backup" && (
            <>
              {/* Encrypted Backup Export / Import */}
              <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 space-y-3">
                <div className="flex items-center gap-2 text-slate-800 dark:text-slate-100 font-medium">
                  <Archive className="w-4 h-4 text-indigo-500" />
                  <span>加密配置备份与跨设备迁移 (.nsbackup)</span>
                </div>
                <p className="text-slate-500 dark:text-slate-400 leading-relaxed">
                  使用独立备份密码（Argon2id + AES-256-GCM）加密导出全部分组、SSH 主机、凭据密码、快捷指令与信任指纹；导入时自动去重合并。
                </p>
                <div className="flex items-center gap-2">
                  <input
                    type="password"
                    value={backupPwd}
                    onChange={(e) => setBackupPwd(e.target.value)}
                    placeholder="输入备份加/解密密码..."
                    className="flex-1 bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md px-2.5 py-1.5 text-slate-900 dark:text-slate-100 outline-none focus:border-indigo-500"
                  />
                  <button
                    disabled={busyBackup || !backupPwd.trim()}
                    onClick={() => void handleExportBackup()}
                    className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white font-medium flex items-center gap-1.5 disabled:opacity-40"
                  >
                    <Download className="w-3.5 h-3.5" /> 导出备份
                  </button>
                  <button
                    disabled={busyBackup || !backupPwd.trim()}
                    onClick={() => void handleImportBackup()}
                    className="px-3 py-1.5 rounded-md bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 font-medium flex items-center gap-1.5 disabled:opacity-40"
                  >
                    <Upload className="w-3.5 h-3.5" /> 导入恢复
                  </button>
                </div>
              </div>

              {/* OpenSSH Config Importer */}
              <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 space-y-2.5">
                <div className="flex items-center gap-2 text-slate-800 dark:text-slate-100 font-medium">
                  <FileInput className="w-4 h-4 text-sky-500" />
                  <span>一键导入 OpenSSH 配置 (~/.ssh/config)</span>
                </div>
                <p className="text-slate-500 dark:text-slate-400">
                  自动解析 Host / HostName / Port / User / IdentityFile 字段，跳过通配符规则并自动归入「OpenSSH 导入」分组。
                </p>
                <div className="flex items-center gap-2">
                  <button
                    disabled={busyBackup}
                    onClick={() => void handleImportOpenSsh(false)}
                    className="px-3.5 py-1.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white font-medium disabled:opacity-40"
                  >
                    自动导入 ~/.ssh/config
                  </button>
                  <button
                    disabled={busyBackup}
                    onClick={() => void handleImportOpenSsh(true)}
                    className="px-3 py-1.5 rounded-md bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200"
                  >
                    选择自定义配置文件...
                  </button>
                </div>
              </div>

              {/* Shortcuts Cheat Sheet */}
              <div className="p-4 rounded-lg bg-slate-50 dark:bg-slate-900/80 border border-slate-200 dark:border-slate-800 space-y-2">
                <div className="flex items-center gap-2 text-slate-800 dark:text-slate-100 font-medium">
                  <Keyboard className="w-4 h-4 text-amber-500" />
                  <span>全局快捷键速查</span>
                </div>
                <div className="grid grid-cols-2 gap-2 text-[11px] font-mono">
                  {[
                    ["Ctrl + Shift + P", "全局快速连接 / 命令面板"],
                    ["Ctrl + Shift + F", "搜索当前终端输出"],
                    ["Ctrl + S", "在线编辑器保存至远端"],
                    ["Ctrl + Shift + B", "展开 / 收起左侧边栏"],
                    ["Ctrl + Shift + J", "展开 / 收起底部 SFTP"],
                    ["Ctrl + Shift + M", "展开 / 收起右侧监控"],
                  ].map(([k, desc]) => (
                    <div
                      key={k}
                      className="flex items-center justify-between px-2.5 py-1.5 rounded bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-800"
                    >
                      <span className="text-slate-600 dark:text-slate-400 font-sans">{desc}</span>
                      <kbd className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-sky-600 dark:text-sky-300">
                        {k}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
