import React, { useEffect, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FolderOpen, KeyRound, Lock, Server, X } from "lucide-react";
import { api } from "../../lib/ipc";
import { useAppStore } from "../../store/useAppStore";
import type { AuthKind, SessionUpsertInput } from "../../types";

export const SessionModal: React.FC = () => {
  const open = useAppStore((s) => s.sessionModalOpen);
  const editing = useAppStore((s) => s.editingSession);
  const groups = useAppStore((s) => s.groups);
  const close = useAppStore((s) => s.closeSessionModal);
  const upsertSession = useAppStore((s) => s.upsertSession);
  const openSshTab = useAppStore((s) => s.openSshTab);
  const showToast = useAppStore((s) => s.showToast);

  const [name, setName] = useState("");
  const [groupId, setGroupId] = useState<string>("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState(22);
  const [username, setUsername] = useState("root");
  const [authKind, setAuthKind] = useState<AuthKind>("password");
  const [privateKeyPath, setPrivateKeyPath] = useState("");
  const [secret, setSecret] = useState("");
  const [keepaliveSecs, setKeepaliveSecs] = useState(30);
  const [enableMonitor, setEnableMonitor] = useState(true);
  const [tagsText, setTagsText] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setName(editing.name);
      setGroupId(editing.group_id ?? "");
      setHost(editing.host);
      setPort(editing.port || 22);
      setUsername(editing.username || "root");
      setAuthKind(editing.auth_kind);
      setPrivateKeyPath(editing.private_key_path ?? "");
      setSecret("");
      setKeepaliveSecs(editing.keepalive_secs ?? 30);
      setEnableMonitor(editing.enable_monitor ?? true);
      setTagsText(editing.tags.join(", "));
      setNotes(editing.notes ?? "");
    } else {
      setName("");
      setGroupId(groups[0]?.id ?? "");
      setHost("");
      setPort(22);
      setUsername("root");
      setAuthKind("password");
      setPrivateKeyPath("");
      setSecret("");
      setKeepaliveSecs(30);
      setEnableMonitor(true);
      setTagsText("");
      setNotes("");
    }
  }, [open, editing, groups]);

  if (!open) return null;

  const handleSubmit = async (connectAfter: boolean) => {
    if (!host.trim() || !username.trim()) return;
    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      showToast("error", "端口号必须是 1 ~ 65535 之间的整数");
      return;
    }
    const parsedKeepalive = Number(keepaliveSecs);
    if (!Number.isFinite(parsedKeepalive) || parsedKeepalive < 0 || parsedKeepalive > 3600) {
      showToast("error", "KeepAlive 心跳间隔必须在 0 ~ 3600 秒之间");
      return;
    }
    setSaving(true);
    try {
      const payload: SessionUpsertInput = {
        id: editing?.id ?? null,
        name: name.trim() || `${username.trim()}@${host.trim()}`,
        group_id: groupId || null,
        protocol: "ssh",
        host: host.trim(),
        port: parsedPort,
        username: username.trim(),
        auth_kind: authKind,
        shell_program: null,
        private_key_path: authKind === "private_key" ? privateKeyPath.trim() || null : null,
        secret: secret.length > 0 ? secret : editing ? null : "",
        tags: tagsText
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
        notes,
        keepalive_secs: Math.round(parsedKeepalive),
        enable_monitor: enableMonitor,
      };
      const saved = await upsertSession(payload);
      close();
      if (connectAfter) {
        await openSshTab(saved.id);
      }
    } catch (err) {
      const msg =
        typeof err === "object" && err && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      showToast("error", `保存会话失败: ${msg}`);
    } finally {
      setSaving(false);
    }
  };

  const inputCls =
    "w-full bg-white dark:bg-slate-950 border border-slate-300 dark:border-slate-700 rounded-md px-2.5 py-1.5 text-slate-900 dark:text-slate-100 outline-none focus:border-sky-500";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 dark:bg-black/65 backdrop-blur-sm p-4">
      <div className="w-full max-w-lg rounded-xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-700/80 shadow-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-sky-600 dark:text-sky-400" />
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              {editing ? "编辑 SSH 主机" : "新建 SSH 主机"}
            </h3>
          </div>
          <button
            onClick={close}
            className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-3.5 text-xs max-h-[75vh] overflow-y-auto">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 dark:text-slate-400 mb-1">显示名称</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：生产 API-01"
                className={inputCls}
              />
            </div>
            <div>
              <label className="block text-slate-500 dark:text-slate-400 mb-1">所属分组</label>
              <select
                value={groupId}
                onChange={(e) => setGroupId(e.target.value)}
                className={inputCls}
              >
                <option value="">未分组</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="grid grid-cols-4 gap-3">
            <div className="col-span-3">
              <label className="block text-slate-500 dark:text-slate-400 mb-1">
                主机地址 (Host / IP) *
              </label>
              <input
                value={host}
                onChange={(e) => setHost(e.target.value)}
                placeholder="192.168.1.10 或 server.example.com"
                className={`${inputCls} font-mono`}
              />
            </div>
            <div>
              <label className="block text-slate-500 dark:text-slate-400 mb-1">端口</label>
              <input
                type="number"
                value={port}
                onChange={(e) => setPort(Number(e.target.value))}
                className={`${inputCls} font-mono`}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 dark:text-slate-400 mb-1">用户名 *</label>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="root"
                className={`${inputCls} font-mono`}
              />
            </div>
            <div>
              <label className="block text-slate-500 dark:text-slate-400 mb-1">认证方式</label>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  onClick={() => setAuthKind("password")}
                  className={`py-1.5 rounded-md border flex items-center justify-center gap-1 ${
                    authKind === "password"
                      ? "bg-sky-500/15 border-sky-500 text-sky-700 dark:text-sky-300"
                      : "bg-slate-50 dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-500 dark:text-slate-400"
                  }`}
                >
                  <Lock className="w-3 h-3" /> 密码
                </button>
                <button
                  type="button"
                  onClick={() => setAuthKind("private_key")}
                  className={`py-1.5 rounded-md border flex items-center justify-center gap-1 ${
                    authKind === "private_key"
                      ? "bg-sky-500/15 border-sky-500 text-sky-700 dark:text-sky-300"
                      : "bg-slate-50 dark:bg-slate-950 border-slate-300 dark:border-slate-700 text-slate-500 dark:text-slate-400"
                  }`}
                >
                  <KeyRound className="w-3 h-3" /> 私钥
                </button>
              </div>
            </div>
          </div>

          {authKind === "private_key" && (
            <div>
              <label className="block text-slate-500 dark:text-slate-400 mb-1">
                私钥路径 (OpenSSH Ed25519 / RSA)
              </label>
              <div className="flex items-center gap-2">
                <input
                  value={privateKeyPath}
                  onChange={(e) => setPrivateKeyPath(e.target.value)}
                  placeholder="C:\Users\you\.ssh\id_ed25519"
                  className={`${inputCls} font-mono flex-1`}
                />
                <button
                  type="button"
                  onClick={async () => {
                    const defaultDir = await api.getDefaultSshDir().catch(() => null);
                    const picked = await openDialog({
                      multiple: false,
                      directory: false,
                      defaultPath: defaultDir ?? undefined,
                      title: "选择 SSH 私钥文件",
                    });
                    if (picked && !Array.isArray(picked)) {
                      setPrivateKeyPath(picked);
                    }
                  }}
                  className="px-2.5 py-1.5 rounded-md bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 flex items-center gap-1.5 shrink-0 transition-colors"
                  title="浏览本地私钥文件"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                  <span>选择文件</span>
                </button>
              </div>
            </div>
          )}

          <div>
            <label className="block text-slate-500 dark:text-slate-400 mb-1">
              {authKind === "password" ? "登录密码" : "私钥口令（如未加密可留空）"}
              {editing?.has_secret && (
                <span className="ml-2 text-emerald-600 dark:text-emerald-400 text-[10px]">
                  已加密保存（留空则保持原凭证不变）
                </span>
              )}
            </label>
            <input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="AES-256-GCM 加密存储"
              className={inputCls}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-slate-500 dark:text-slate-400 mb-1">
                标签（逗号分隔）
              </label>
              <input
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="prod, web, beijing"
                className={inputCls}
              />
            </div>
            <div>
              <label className="block text-slate-500 dark:text-slate-400 mb-1">
                KeepAlive 心跳（秒）
              </label>
              <input
                type="number"
                value={keepaliveSecs}
                onChange={(e) => setKeepaliveSecs(Number(e.target.value))}
                className={`${inputCls} font-mono`}
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-slate-700 dark:text-slate-300 cursor-pointer pt-1">
            <input
              type="checkbox"
              checked={enableMonitor}
              onChange={(e) => setEnableMonitor(e.target.checked)}
              className="accent-sky-500"
            />
            连接后自动启用无 Agent 实时监控面板
          </label>

          <div>
            <label className="block text-slate-500 dark:text-slate-400 mb-1">备注</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              className={inputCls}
            />
          </div>
        </div>

        <div className="px-5 py-3 bg-slate-50 dark:bg-slate-900/80 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end gap-2">
          <button
            onClick={close}
            className="px-3.5 py-1.5 rounded-md text-xs text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-800"
          >
            取消
          </button>
          <button
            disabled={saving || !host.trim()}
            onClick={() => void handleSubmit(false)}
            className="px-3.5 py-1.5 rounded-md text-xs bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 text-slate-800 dark:text-slate-100 font-medium disabled:opacity-40"
          >
            仅保存
          </button>
          <button
            disabled={saving || !host.trim()}
            onClick={() => void handleSubmit(true)}
            className="px-4 py-1.5 rounded-md text-xs bg-sky-600 hover:bg-sky-500 text-white font-medium disabled:opacity-40"
          >
            保存并连接
          </button>
        </div>
      </div>
    </div>
  );
};
