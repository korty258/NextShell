import { create } from "zustand";
import { api } from "../lib/ipc";
import { clearOsc7Buffer, extractOsc7PathForTab } from "../lib/osc7";
import type {
  ApiErrorPayload,
  AppPreferences,
  EditorFileTab,
  HostKeyPrompt,
  LocalShellProfile,
  QuickCommand,
  ServerMetrics,
  SessionConfig,
  SessionGroup,
  SessionUpsertInput,
  TerminalEvent,
  TerminalTab,
  TransferTask,
  VaultStatus,
} from "../types";

// Lightweight pub/sub for high-frequency terminal output streams outside React render loop
type OutputListener = (data: Uint8Array) => void;
const outputListeners = new Map<string, Set<OutputListener>>();
const pendingOutputBuffers = new Map<string, Uint8Array[]>();

export function subscribeTerminalOutput(tabId: string, fn: OutputListener): () => void {
  let set = outputListeners.get(tabId);
  if (!set) {
    set = new Set();
    outputListeners.set(tabId, set);
  }
  set.add(fn);

  const buffered = pendingOutputBuffers.get(tabId);
  if (buffered && buffered.length > 0) {
    for (const chunk of buffered) {
      fn(chunk);
    }
    pendingOutputBuffers.delete(tabId);
  }

  return () => {
    const s = outputListeners.get(tabId);
    if (s) {
      s.delete(fn);
      if (s.size === 0) outputListeners.delete(tabId);
    }
  };
}

const osc7UpdatedAt = new Map<string, number>();
const cwdProbeTimers = new Map<string, number>();
let monitorEpoch = 0;

function emitTerminalBytes(tabId: string, bytes: Uint8Array) {
  const oscPath = extractOsc7PathForTab(tabId, bytes);
  if (oscPath) {
    osc7UpdatedAt.set(tabId, Date.now());
    useAppStore.getState().reportTerminalCwd(tabId, oscPath);
  }

  const listeners = outputListeners.get(tabId);
  if (listeners && listeners.size > 0) {
    listeners.forEach((fn) => fn(bytes));
  } else {
    const buf = pendingOutputBuffers.get(tabId) ?? [];
    buf.push(bytes);
    if (buf.length > 256) buf.shift();
    pendingOutputBuffers.set(tabId, buf);
  }
}

export interface MetricsPoint {
  ts: number;
  cpu: number;
  memPct: number;
  netRx: number;
  netTx: number;
}

interface PendingHostKeyVerify {
  sessionId: string;
  prompt: HostKeyPrompt;
}

interface AppState {
  initialized: boolean;
  systemDark: boolean;
  vaultStatus: VaultStatus;
  preferences: AppPreferences;
  groups: SessionGroup[];
  sessions: SessionConfig[];
  quickCommands: QuickCommand[];
  localShells: LocalShellProfile[];

  tabs: TerminalTab[];
  activeTabId: string | null;
  splitMode: "none" | "vertical" | "horizontal";
  secondaryTabId: string | null;

  sidebarOpen: boolean;
  sidebarTab: "sessions" | "commands";
  sftpOpen: boolean;
  sftpHeight: number;
  sftpAutoFollow: boolean;
  tabCwds: Record<string, string>;
  sftpRefreshNonce: number;
  monitorOpen: boolean;
  monitorPaused: boolean;
  monitorId: string | null;
  currentMetrics: ServerMetrics | null;
  metricsHistory: MetricsPoint[];

  editorOpen: boolean;
  editorFiles: EditorFileTab[];
  activeEditorKey: string | null;

  transfers: TransferTask[];
  transferModalOpen: boolean;

  sessionModalOpen: boolean;
  editingSession: SessionConfig | null;
  settingsModalOpen: boolean;
  netToolboxOpen: boolean;
  commandPaletteOpen: boolean;
  pendingHostKey: PendingHostKeyVerify | null;
  toast: { type: "info" | "error" | "success"; text: string } | null;

  bootstrap: () => Promise<void>;
  setSystemDark: (dark: boolean) => void;
  refreshVaultData: () => Promise<void>;
  unlockVault: (password: string) => Promise<void>;
  lockVault: () => Promise<void>;
  setMasterPassword: (password: string | null) => Promise<void>;
  updatePreferences: (prefs: Partial<AppPreferences>) => Promise<void>;

  upsertGroup: (group: SessionGroup) => Promise<void>;
  deleteGroup: (id: string) => Promise<void>;
  upsertSession: (input: SessionUpsertInput) => Promise<SessionConfig>;
  deleteSession: (id: string) => Promise<void>;
  upsertQuickCommand: (cmd: QuickCommand) => Promise<void>;
  deleteQuickCommand: (id: string) => Promise<void>;

  openLocalTab: (shell?: LocalShellProfile) => Promise<void>;
  openSshTab: (sessionId: string, acceptUntrustedKey?: boolean) => Promise<void>;
  reconnectTab: (tabId: string) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  setActiveTab: (tabId: string) => void;
  setSplitMode: (mode: "none" | "vertical" | "horizontal") => void;
  setSecondaryTab: (tabId: string | null) => void;
  updateTabSize: (tabId: string, cols: number, rows: number) => void;
  sendQuickCommand: (cmd: QuickCommand, broadcast?: boolean) => Promise<void>;

  setSidebarOpen: (open: boolean) => void;
  setSidebarTab: (tab: "sessions" | "commands") => void;
  setSftpOpen: (open: boolean) => void;
  setSftpHeight: (height: number) => void;
  setSftpAutoFollow: (enabled: boolean) => void;
  reportTerminalCwd: (tabId: string, cwd: string) => void;
  scheduleProbeTerminalCwd: (tabId: string) => void;
  setMonitorOpen: (open: boolean) => void;
  setMonitorPaused: (paused: boolean) => void;
  restartMonitorForActiveTab: () => Promise<void>;

  setTransferModalOpen: (open: boolean) => void;
  enqueueUpload: (tabId: string, localPaths: string[], remoteDir: string, isDir?: boolean) => Promise<void>;
  enqueueDownload: (
    tabId: string,
    remotePath: string,
    localPath: string,
    fileName: string,
    isDir?: boolean
  ) => Promise<void>;
  cancelTransfer: (id: string) => Promise<void>;
  retryTransfer: (id: string) => Promise<void>;
  removeTransfer: (id: string) => void;
  clearCompletedTransfers: () => void;
  clearAllTransfers: () => void;

  openRemoteEditorFile: (tabId: string, path: string) => Promise<void>;
  updateEditorContent: (key: string, content: string) => void;
  saveEditorFile: (key: string, force?: boolean) => Promise<void>;
  clearEditorConflict: (key: string) => void;
  reloadEditorFile: (key: string) => Promise<void>;
  closeEditorFile: (key: string) => void;
  setActiveEditorKey: (key: string | null) => void;
  setEditorOpen: (open: boolean) => void;

  openSessionModal: (session?: SessionConfig | null) => void;
  closeSessionModal: () => void;
  setSettingsModalOpen: (open: boolean) => void;
  setNetToolboxOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  confirmHostKeyAndConnect: () => Promise<void>;
  cancelHostKeyPrompt: () => void;
  showToast: (type: "info" | "error" | "success", text: string) => void;
  clearToast: () => void;
}

const DEFAULT_PREFS: AppPreferences = {
  ui_theme: "system",
  theme_id: "system",
  font_family: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  font_size: 14,
  line_height: 1.25,
  cursor_style: "bar",
  monitor_interval_ms: 2000,
  copy_on_select: true,
  right_click_paste: true,
  ipdata_path: null,
  ipdata_global_path: null,
};

function parseApiError(err: unknown): ApiErrorPayload {
  if (typeof err === "object" && err !== null && "code" in err && "message" in err) {
    return err as ApiErrorPayload;
  }
  if (typeof err === "string") {
    try {
      const parsed = JSON.parse(err);
      if (parsed && parsed.code) return parsed;
    } catch {
      // fallthrough
    }
    return { code: "general", message: err };
  }
  return { code: "general", message: err instanceof Error ? err.message : String(err) };
}

export const useAppStore = create<AppState>((set, get) => ({
  initialized: false,
  systemDark:
    typeof window !== "undefined"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : true,
  vaultStatus: { locked: false, master_password_enabled: false },
  preferences: DEFAULT_PREFS,
  groups: [],
  sessions: [],
  quickCommands: [],
  localShells: [],

  tabs: [],
  activeTabId: null,
  splitMode: "none",
  secondaryTabId: null,

  sidebarOpen: true,
  sidebarTab: "sessions",
  sftpOpen: true,
  sftpHeight: 260,
  sftpAutoFollow: true,
  tabCwds: {},
  sftpRefreshNonce: 0,
  monitorOpen: true,
  monitorPaused: false,
  monitorId: null,
  currentMetrics: null,
  metricsHistory: [],

  editorOpen: false,
  editorFiles: [],
  activeEditorKey: null,

  transfers: [],
  transferModalOpen: false,

  sessionModalOpen: false,
  editingSession: null,
  settingsModalOpen: false,
  netToolboxOpen: false,
  commandPaletteOpen: false,
  pendingHostKey: null,
  toast: null,

  setSystemDark: (dark) => set({ systemDark: dark }),

  bootstrap: async () => {
    try {
      const [vaultStatus, preferences, localShells] = await Promise.all([
        api.vaultStatus(),
        api.getPreferences(),
        api.detectLocalShells(),
      ]);
      set({ vaultStatus, preferences, localShells });
      await get().refreshVaultData();
      set({ initialized: true });
      await get().restartMonitorForActiveTab();
    } catch (err) {
      const e = parseApiError(err);
      set({ initialized: true });
      get().showToast("error", `初始化失败: ${e.message}`);
    }
  },

  refreshVaultData: async () => {
    const [groups, sessions, quickCommands, vaultStatus] = await Promise.all([
      api.listGroups(),
      api.listSessions(),
      api.listQuickCommands(),
      api.vaultStatus(),
    ]);
    set({ groups, sessions, quickCommands, vaultStatus });
  },

  unlockVault: async (password) => {
    await api.vaultUnlock(password);
    await get().refreshVaultData();
    get().showToast("success", "凭证库已解锁");
  },

  lockVault: async () => {
    await api.vaultLock();
    const vaultStatus = await api.vaultStatus();
    set({ vaultStatus });
    get().showToast("info", "凭证库已锁定");
  },

  setMasterPassword: async (password) => {
    await api.vaultSetMasterPassword(password);
    const vaultStatus = await api.vaultStatus();
    set({ vaultStatus });
    get().showToast("success", password ? "主密码保护已启用" : "已关闭主密码保护");
  },

  updatePreferences: async (partial) => {
    const next = { ...get().preferences, ...partial };
    set({ preferences: next });
    try {
      const saved = await api.savePreferences(next);
      set({ preferences: saved });
      if (partial.monitor_interval_ms !== undefined) {
        await get().restartMonitorForActiveTab();
      }
    } catch (err) {
      const e = parseApiError(err);
      get().showToast("error", `保存偏好失败: ${e.message}`);
    }
  },

  upsertGroup: async (group) => {
    await api.upsertGroup(group);
    await get().refreshVaultData();
  },

  deleteGroup: async (id) => {
    await api.deleteGroup(id);
    await get().refreshVaultData();
  },

  upsertSession: async (input) => {
    const saved = await api.upsertSession(input);
    await get().refreshVaultData();
    get().showToast("success", `已保存会话「${saved.name}」`);
    return saved;
  },

  deleteSession: async (id) => {
    await api.deleteSession(id);
    await get().refreshVaultData();
    get().showToast("info", "已删除会话");
  },

  upsertQuickCommand: async (cmd) => {
    await api.upsertQuickCommand(cmd);
    await get().refreshVaultData();
    get().showToast("success", `已保存快捷指令「${cmd.name}」`);
  },

  deleteQuickCommand: async (id) => {
    await api.deleteQuickCommand(id);
    await get().refreshVaultData();
  },

  openLocalTab: async (shell) => {
    const label = shell?.name ?? "本地终端";
    const program = shell?.program ?? null;
    const args = shell?.args ?? [];
    const dispatchEvent = (targetId: string, evt: TerminalEvent) => {
      if (evt.kind === "output") {
        emitTerminalBytes(targetId, new Uint8Array(evt.data));
      } else if (evt.kind === "exit") {
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === targetId ? { ...t, status: "closed", errorMessage: evt.reason } : t
          ),
        }));
      } else if (evt.kind === "error") {
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === targetId ? { ...t, status: "error", errorMessage: evt.message } : t
          ),
        }));
      }
    };
    try {
      let resolvedTabId = "";
      const earlyEvents: TerminalEvent[] = [];
      const { tab_id } = await api.openLocalTerminal(program, args, 110, 32, (evt: TerminalEvent) => {
        if (!resolvedTabId) {
          earlyEvents.push(evt);
          return;
        }
        dispatchEvent(resolvedTabId, evt);
      });

      const newTab: TerminalTab = {
        id: tab_id,
        title: label,
        subtitle: program ?? "Local Shell",
        protocol: "local",
        shellProgram: program,
        shellArgs: args,
        status: "connected",
        cols: 110,
        rows: 32,
      };
      set((s) => ({
        tabs: [...s.tabs, newTab],
        activeTabId: tab_id,
      }));
      resolvedTabId = tab_id;
      for (const evt of earlyEvents) {
        dispatchEvent(tab_id, evt);
      }
      await get().restartMonitorForActiveTab();
    } catch (err) {
      const e = parseApiError(err);
      get().showToast("error", `打开本地终端失败: ${e.message}`);
    }
  },

  openSshTab: async (sessionId, acceptUntrustedKey = false) => {
    const cfg = get().sessions.find((s) => s.id === sessionId);
    if (!cfg) return;

    const tempId = `connecting-${Date.now()}`;
    const placeholder: TerminalTab = {
      id: tempId,
      title: cfg.name,
      subtitle: `${cfg.username}@${cfg.host}:${cfg.port}`,
      protocol: "ssh",
      sessionConfigId: cfg.id,
      status: "connecting",
      cols: 110,
      rows: 32,
    };
    set((s) => ({ tabs: [...s.tabs, placeholder], activeTabId: tempId }));

    const dispatchEvent = (targetId: string, evt: TerminalEvent) => {
      if (evt.kind === "output") {
        emitTerminalBytes(targetId, new Uint8Array(evt.data));
      } else if (evt.kind === "exit") {
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === targetId ? { ...t, status: "closed", errorMessage: evt.reason } : t
          ),
        }));
      } else if (evt.kind === "error") {
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === targetId ? { ...t, status: "error", errorMessage: evt.message } : t
          ),
        }));
      }
    };

    try {
      let resolvedTabId = "";
      const earlyEvents: TerminalEvent[] = [];
      const { tab_id } = await api.openSshTerminal(
        sessionId,
        110,
        32,
        acceptUntrustedKey,
        (evt: TerminalEvent) => {
          if (!resolvedTabId) {
            earlyEvents.push(evt);
            return;
          }
          dispatchEvent(resolvedTabId, evt);
        }
      );

      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tempId ? { ...t, id: tab_id, status: "connected", errorMessage: undefined } : t
        ),
        activeTabId: s.activeTabId === tempId ? tab_id : s.activeTabId,
      }));
      resolvedTabId = tab_id;
      for (const evt of earlyEvents) {
        dispatchEvent(tab_id, evt);
      }
      await get().refreshVaultData();
      await get().restartMonitorForActiveTab();
    } catch (err) {
      const e = parseApiError(err);
      if (e.code === "host_key_untrusted" && e.prompt) {
        set((s) => ({
          tabs: s.tabs.filter((t) => t.id !== tempId),
          activeTabId:
            s.activeTabId === tempId ? (s.tabs.find((t) => t.id !== tempId)?.id ?? null) : s.activeTabId,
          pendingHostKey: { sessionId, prompt: e.prompt! },
        }));
        return;
      }
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.id === tempId ? { ...t, status: "error", errorMessage: e.message } : t
        ),
      }));
      get().showToast("error", `连接 ${cfg.name} 失败: ${e.message}`);
    }
  },

  reconnectTab: async (tabId) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab) return;
    await get().closeTab(tabId);
    if (tab.protocol === "ssh" && tab.sessionConfigId) {
      await get().openSshTab(tab.sessionConfigId);
    } else {
      await get().openLocalTab(
        tab.shellProgram
          ? { name: tab.title, program: tab.shellProgram, args: tab.shellArgs ?? [] }
          : undefined
      );
    }
  },

  closeTab: async (tabId) => {
    if (!tabId.startsWith("connecting-")) {
      await api.terminalClose(tabId).catch(() => {});
    }
    outputListeners.delete(tabId);
    pendingOutputBuffers.delete(tabId);
    osc7UpdatedAt.delete(tabId);
    clearOsc7Buffer(tabId);
    const probeTimer = cwdProbeTimers.get(tabId);
    if (probeTimer) {
      window.clearTimeout(probeTimer);
      cwdProbeTimers.delete(tabId);
    }

    set((s) => {
      const remaining = s.tabs.filter((t) => t.id !== tabId);
      const nextActive =
        s.activeTabId === tabId ? (remaining[remaining.length - 1]?.id ?? null) : s.activeTabId;
      const nextSecondary = s.secondaryTabId === tabId ? null : s.secondaryTabId;
      const nextTabCwds = { ...s.tabCwds };
      delete nextTabCwds[tabId];
      const nextEditorFiles = s.editorFiles.filter((f) => f.tabId !== tabId);
      const activeEditorStillExists = nextEditorFiles.some((f) => f.key === s.activeEditorKey);
      const nextActiveEditorKey = activeEditorStillExists
        ? s.activeEditorKey
        : (nextEditorFiles[nextEditorFiles.length - 1]?.key ?? null);
      return {
        tabs: remaining,
        activeTabId: nextActive,
        secondaryTabId: nextSecondary,
        splitMode: nextSecondary === null && remaining.length < 2 ? "none" : s.splitMode,
        tabCwds: nextTabCwds,
        editorFiles: nextEditorFiles,
        activeEditorKey: nextActiveEditorKey,
        editorOpen: nextEditorFiles.length > 0 ? s.editorOpen : false,
      };
    });
    await get().restartMonitorForActiveTab();
  },

  setActiveTab: (tabId) => {
    const { activeTabId, secondaryTabId, splitMode, tabs } = get();
    if (activeTabId === tabId) return;
    if (splitMode !== "none" && secondaryTabId === tabId) {
      const swapped =
        activeTabId && activeTabId !== tabId
          ? activeTabId
          : (tabs.find((t) => t.id !== tabId)?.id ?? null);
      set({ activeTabId: tabId, secondaryTabId: swapped });
    } else {
      set({ activeTabId: tabId });
    }
    void get().restartMonitorForActiveTab();
  },

  setSplitMode: (mode) => {
    const { tabs, activeTabId, secondaryTabId } = get();
    if (mode === "none") {
      set({ splitMode: "none", secondaryTabId: null });
      return;
    }
    const candidate =
      secondaryTabId && secondaryTabId !== activeTabId
        ? secondaryTabId
        : (tabs.find((t) => t.id !== activeTabId)?.id ?? null);
    set({ splitMode: mode, secondaryTabId: candidate });
  },

  setSecondaryTab: (tabId) => set({ secondaryTabId: tabId }),

  updateTabSize: (tabId, cols, rows) => {
    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, cols, rows } : t)),
    }));
  },

  sendQuickCommand: async (cmd, broadcast = false) => {
    const { activeTabId, secondaryTabId, splitMode, tabs } = get();
    const targets: string[] = [];
    if (broadcast && splitMode !== "none") {
      if (activeTabId) targets.push(activeTabId);
      if (secondaryTabId && secondaryTabId !== activeTabId) targets.push(secondaryTabId);
    } else if (activeTabId) {
      targets.push(activeTabId);
    }
    const payload = cmd.auto_enter ? `${cmd.command}\r` : cmd.command;
    let sent = 0;
    for (const id of targets) {
      const t = tabs.find((x) => x.id === id);
      if (t && t.status === "connected") {
        await api.terminalWrite(id, payload);
        sent++;
      }
    }
    if (sent === 0) {
      get().showToast("error", "没有已连接的活动终端标签");
    }
  },

  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  setSidebarTab: (tab) => set({ sidebarTab: tab }),
  setSftpOpen: (open) => set({ sftpOpen: open }),
  setSftpHeight: (height) => set({ sftpHeight: Math.min(540, Math.max(150, height)) }),
  setSftpAutoFollow: (enabled) => set({ sftpAutoFollow: enabled }),
  reportTerminalCwd: (tabId, cwd) => {
    const clean = cwd.trim();
    if (!clean.startsWith("/")) return;
    if (get().tabCwds[tabId] === clean) return;
    set((s) => ({ tabCwds: { ...s.tabCwds, [tabId]: clean } }));
  },
  scheduleProbeTerminalCwd: (tabId) => {
    if (!get().sftpAutoFollow || !get().sftpOpen) return;
    const prevTimer = cwdProbeTimers.get(tabId);
    if (prevTimer) window.clearTimeout(prevTimer);

    const timer = window.setTimeout(async () => {
      cwdProbeTimers.delete(tabId);
      const lastOsc = osc7UpdatedAt.get(tabId) ?? 0;
      if (Date.now() - lastOsc < 450) return;
      const tab = get().tabs.find((t) => t.id === tabId);
      if (!tab || tab.protocol !== "ssh" || tab.status !== "connected") return;
      try {
        const cwd = await api.sftpProbeCwd(tabId);
        if (cwd) {
          get().reportTerminalCwd(tabId, cwd);
        }
      } catch {
        // Ignore transient probe errors
      }
    }, 360);
    cwdProbeTimers.set(tabId, timer);
  },

  setTransferModalOpen: (open) => set({ transferModalOpen: open }),

  enqueueUpload: async (tabId, localPaths, remoteDir, isDir = false) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    const hostLabel = tab?.title ?? "SSH";

    for (const localPath of localPaths) {
      const fileName = localPath.split(/[\\/]/).filter(Boolean).pop() || localPath;
      const transferId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const remoteTarget =
        remoteDir === "/" ? `/${fileName}` : `${remoteDir.replace(/\/+$/, "")}/${fileName}`;

      const task: TransferTask = {
        id: transferId,
        tabId,
        hostLabel,
        direction: "upload",
        fileName,
        isDir,
        remotePath: remoteTarget,
        localPath,
        transferredBytes: 0,
        totalBytes: 0,
        speedBps: 0,
        status: "running",
        startedAt: Date.now(),
      };
      set((s) => ({ transfers: [task, ...s.transfers].slice(0, 100) }));

      try {
        await api.sftpUpload(tabId, transferId, localPath, remoteDir, (p) => {
          set((s) => ({
            transfers: s.transfers.map((t) =>
              t.id === transferId
                ? {
                    ...t,
                    remotePath: p.remote_path || t.remotePath,
                    transferredBytes: p.transferred_bytes,
                    totalBytes: p.total_bytes,
                    speedBps: p.speed_bps,
                    status: p.cancelled ? "cancelled" : p.done ? "completed" : "running",
                    error: p.error ?? undefined,
                    finishedAt: p.done ? Date.now() : undefined,
                  }
                : t
            ),
          }));
        });
        set((s) => ({
          sftpRefreshNonce: s.sftpRefreshNonce + 1,
          transfers: s.transfers.map((t) =>
            t.id === transferId && t.status === "running"
              ? { ...t, status: "completed", finishedAt: Date.now() }
              : t
          ),
        }));
        get().showToast("success", `上传完成: ${fileName}`);
      } catch (err) {
        const e = parseApiError(err);
        const wasCancelled = e.message.toLowerCase().includes("cancel");
        set((s) => ({
          transfers: s.transfers.map((t) =>
            t.id === transferId
              ? {
                  ...t,
                  status: wasCancelled ? "cancelled" : "failed",
                  error: wasCancelled ? "已取消传输" : e.message,
                  finishedAt: Date.now(),
                }
              : t
          ),
        }));
        if (!wasCancelled) {
          get().showToast("error", `上传 ${fileName} 失败: ${e.message}`);
        }
      }
    }
  },

  enqueueDownload: async (tabId, remotePath, localPath, fileName, isDir = false) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    const hostLabel = tab?.title ?? "SSH";
    const transferId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const task: TransferTask = {
      id: transferId,
      tabId,
      hostLabel,
      direction: "download",
      fileName,
      isDir,
      remotePath,
      localPath,
      transferredBytes: 0,
      totalBytes: 0,
      speedBps: 0,
      status: "running",
      startedAt: Date.now(),
    };
    set((s) => ({ transfers: [task, ...s.transfers].slice(0, 100) }));

    try {
      await api.sftpDownload(tabId, transferId, remotePath, localPath, (p) => {
        set((s) => ({
          transfers: s.transfers.map((t) =>
            t.id === transferId
              ? {
                  ...t,
                  transferredBytes: p.transferred_bytes,
                  totalBytes: p.total_bytes,
                  speedBps: p.speed_bps,
                  status: p.cancelled ? "cancelled" : p.done ? "completed" : "running",
                  error: p.error ?? undefined,
                  finishedAt: p.done ? Date.now() : undefined,
                }
              : t
          ),
        }));
      });
      set((s) => ({
        transfers: s.transfers.map((t) =>
          t.id === transferId && t.status === "running"
            ? { ...t, status: "completed", finishedAt: Date.now() }
            : t
        ),
      }));
      get().showToast("success", `下载完成: ${fileName}`);
    } catch (err) {
      const e = parseApiError(err);
      const wasCancelled = e.message.toLowerCase().includes("cancel");
      set((s) => ({
        transfers: s.transfers.map((t) =>
          t.id === transferId
            ? {
                ...t,
                status: wasCancelled ? "cancelled" : "failed",
                error: wasCancelled ? "已取消传输" : e.message,
                finishedAt: Date.now(),
              }
            : t
        ),
      }));
      if (!wasCancelled) {
        get().showToast("error", `下载 ${fileName} 失败: ${e.message}`);
      }
    }
  },

  cancelTransfer: async (id) => {
    await api.sftpCancelTransfer(id).catch(() => {});
    set((s) => ({
      transfers: s.transfers.map((t) =>
        t.id === id && t.status === "running"
          ? { ...t, status: "cancelled", error: "已取消传输", finishedAt: Date.now() }
          : t
      ),
    }));
  },

  retryTransfer: async (id) => {
    const task = get().transfers.find((t) => t.id === id);
    if (!task) return;
    get().removeTransfer(id);
    if (task.direction === "upload") {
      const remoteDir = task.remotePath.slice(0, task.remotePath.lastIndexOf("/")) || "/";
      await get().enqueueUpload(task.tabId, [task.localPath], remoteDir, task.isDir);
    } else {
      await get().enqueueDownload(
        task.tabId,
        task.remotePath,
        task.localPath,
        task.fileName,
        task.isDir
      );
    }
  },

  removeTransfer: (id) => {
    set((s) => ({ transfers: s.transfers.filter((t) => t.id !== id) }));
  },

  clearCompletedTransfers: () => {
    set((s) => ({
      transfers: s.transfers.filter((t) => t.status === "running"),
    }));
  },

  clearAllTransfers: () => {
    set((s) => ({
      transfers: s.transfers.filter((t) => t.status === "running"),
    }));
  },

  setMonitorOpen: (open) => {
    set({ monitorOpen: open });
    if (open) {
      void get().restartMonitorForActiveTab();
    } else {
      monitorEpoch++;
      const id = get().monitorId;
      if (id) {
        set({ monitorId: null });
        void api.stopMonitor(id).catch(() => {});
      }
    }
  },
  setMonitorPaused: (paused) => set({ monitorPaused: paused }),

  restartMonitorForActiveTab: async () => {
    const epoch = ++monitorEpoch;
    const { monitorId, monitorOpen, activeTabId, tabs, sessions, preferences } = get();
    if (monitorId) {
      set({ monitorId: null });
      await api.stopMonitor(monitorId).catch(() => {});
    }
    if (epoch !== monitorEpoch || !monitorOpen) return;

    const active = tabs.find((t) => t.id === activeTabId);
    const activeSessionCfg = active?.sessionConfigId
      ? sessions.find((s) => s.id === active.sessionConfigId)
      : null;

    if (
      active &&
      active.protocol === "ssh" &&
      active.status === "connected" &&
      activeSessionCfg &&
      activeSessionCfg.enable_monitor === false
    ) {
      set({ currentMetrics: null, metricsHistory: [] });
      return;
    }

    const targetTabId =
      active && active.status === "connected" && active.protocol === "ssh" ? active.id : null;

    set({ currentMetrics: null, metricsHistory: [] });
    try {
      const newMonId = await api.startMonitor(
        targetTabId,
        preferences.monitor_interval_ms,
        (metrics) => {
          if (epoch !== monitorEpoch || get().monitorPaused) return;
          const memPct =
            metrics.mem_total_bytes > 0
              ? (metrics.mem_used_bytes / metrics.mem_total_bytes) * 100
              : 0;
          set((s) => ({
            currentMetrics: metrics,
            metricsHistory: [
              ...s.metricsHistory.slice(-59),
              {
                ts: metrics.timestamp_ms,
                cpu: metrics.cpu_total_percent,
                memPct,
                netRx: metrics.net_rx_bytes_per_sec,
                netTx: metrics.net_tx_bytes_per_sec,
              },
            ],
          }));
        }
      );
      if (epoch !== monitorEpoch || !get().monitorOpen) {
        void api.stopMonitor(newMonId).catch(() => {});
        return;
      }
      set({ monitorId: newMonId });
    } catch {
      // Ignore transient monitor start error
    }
  },

  openRemoteEditorFile: async (tabId, path) => {
    const key = `${tabId}:${path}`;
    const existing = get().editorFiles.find((f) => f.key === key);
    if (existing) {
      set({ activeEditorKey: key, editorOpen: true });
      return;
    }
    const tab = get().tabs.find((t) => t.id === tabId);
    try {
      const res = await api.sftpReadText(tabId, path);
      const fileName = path.split("/").pop() || path;
      const newFile: EditorFileTab = {
        key,
        tabId,
        hostLabel: tab?.title ?? "SSH",
        path: res.path,
        fileName,
        content: res.content,
        originalContent: res.content,
        modifiedSecs: res.modified_secs,
        reloadSeq: 0,
        saving: false,
      };
      set((s) => ({
        editorFiles: [...s.editorFiles, newFile],
        activeEditorKey: key,
        editorOpen: true,
      }));
    } catch (err) {
      const e = parseApiError(err);
      get().showToast("error", `打开文件失败: ${e.message}`);
    }
  },

  updateEditorContent: (key, content) => {
    set((s) => ({
      editorFiles: s.editorFiles.map((f) => (f.key === key ? { ...f, content } : f)),
    }));
  },

  clearEditorConflict: (key) => {
    set((s) => ({
      editorFiles: s.editorFiles.map((f) =>
        f.key === key ? { ...f, conflictMtime: undefined } : f
      ),
    }));
  },

  saveEditorFile: async (key, force = false) => {
    const file = get().editorFiles.find((f) => f.key === key);
    if (!file || file.saving) return;
    set((s) => ({
      editorFiles: s.editorFiles.map((f) =>
        f.key === key ? { ...f, saving: true, conflictMtime: undefined } : f
      ),
    }));
    try {
      const res = await api.sftpWriteText(
        file.tabId,
        file.path,
        file.content,
        force ? null : file.modifiedSecs
      );
      set((s) => ({
        editorFiles: s.editorFiles.map((f) =>
          f.key === key
            ? {
                ...f,
                saving: false,
                originalContent: file.content,
                modifiedSecs: res.modified_secs ?? f.modifiedSecs,
                conflictMtime: undefined,
                lastSavedAt: Date.now(),
              }
            : f
        ),
      }));
      get().showToast("success", `已保存 ${file.fileName} 至远端服务器`);
    } catch (err) {
      const e = parseApiError(err);
      const conflictMatch = e.message.match(/REMOTE_CONFLICT:(\d+)/);
      if (conflictMatch) {
        const remoteMtime = Number(conflictMatch[1]);
        set((s) => ({
          editorFiles: s.editorFiles.map((f) =>
            f.key === key ? { ...f, saving: false, conflictMtime: remoteMtime } : f
          ),
        }));
        get().showToast("error", "远端文件已被外部修改，请确认是否强制覆盖或重新加载");
        return;
      }
      set((s) => ({
        editorFiles: s.editorFiles.map((f) => (f.key === key ? { ...f, saving: false } : f)),
      }));
      get().showToast("error", `保存失败: ${e.message}`);
    }
  },

  reloadEditorFile: async (key) => {
    const file = get().editorFiles.find((f) => f.key === key);
    if (!file) return;
    try {
      const res = await api.sftpReadText(file.tabId, file.path);
      set((s) => ({
        editorFiles: s.editorFiles.map((f) =>
          f.key === key
            ? {
                ...f,
                content: res.content,
                originalContent: res.content,
                modifiedSecs: res.modified_secs,
                conflictMtime: undefined,
                reloadSeq: f.reloadSeq + 1,
              }
            : f
        ),
      }));
      get().showToast("info", `已从远端重新加载 ${file.fileName}`);
    } catch (err) {
      const e = parseApiError(err);
      get().showToast("error", `重新加载失败: ${e.message}`);
    }
  },

  closeEditorFile: (key) => {
    set((s) => {
      const remaining = s.editorFiles.filter((f) => f.key !== key);
      const nextActive =
        s.activeEditorKey === key ? (remaining[remaining.length - 1]?.key ?? null) : s.activeEditorKey;
      return {
        editorFiles: remaining,
        activeEditorKey: nextActive,
        editorOpen: remaining.length > 0 ? s.editorOpen : false,
      };
    });
  },

  setActiveEditorKey: (key) => set({ activeEditorKey: key }),
  setEditorOpen: (open) => set({ editorOpen: open }),

  openSessionModal: (session = null) =>
    set({ sessionModalOpen: true, editingSession: session ?? null }),
  closeSessionModal: () => set({ sessionModalOpen: false, editingSession: null }),
  setSettingsModalOpen: (open) => set({ settingsModalOpen: open }),
  setNetToolboxOpen: (open) => set({ netToolboxOpen: open }),
  setCommandPaletteOpen: (open) => set({ commandPaletteOpen: open }),

  confirmHostKeyAndConnect: async () => {
    const pending = get().pendingHostKey;
    if (!pending) return;
    set({ pendingHostKey: null });
    await get().openSshTab(pending.sessionId, true);
  },

  cancelHostKeyPrompt: () => set({ pendingHostKey: null }),

  showToast: (type, text) => {
    set({ toast: { type, text } });
    window.setTimeout(() => {
      if (get().toast?.text === text) {
        set({ toast: null });
      }
    }, 3600);
  },
  clearToast: () => set({ toast: null }),
}));
