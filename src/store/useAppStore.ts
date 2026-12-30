import { create } from "zustand";
import { api } from "../lib/ipc";
import { clearOsc7Buffer, extractOsc7PathForTab } from "../lib/osc7";
import type { TerminalPasteRequest } from "../components/Terminal/terminalClipboard";
import { createPreferenceSaveQueue } from "./preferenceSaveQueue";
import {
  editorFileNeedsGuard,
  getAffectedEditorFiles,
  hasUnsavedChangesAfterSave,
  isTransferTerminal,
} from "../lib/editorGuard";
import type {
  ApiErrorPayload,
  AppPreferences,
  BackupStatus,
  EditorFileTab,
  EditorGuardAction,
  EditorGuardDecision,
  EditorSaveResult,
  HostKeyPrompt,
  LocalShellProfile,
  QuickCommand,
  ServerMetrics,
  SessionConfig,
  SessionGroup,
  SessionUpsertInput,
  SettingsPage,
  TerminalEvent,
  TerminalTab,
  TransferConflictPayload,
  TransferConflictResolution,
  TransferPhase,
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

export interface GuardBaselineEntry {
  instanceId: string;
  contentRev: number;
}

export interface GuardApproval {
  requestId: string;
  approvedRevs: Record<string, GuardBaselineEntry>;
}

export interface EditorGuardRequest {
  id: string;
  action: EditorGuardAction;
  targetId: string | null;
  affectedKeys: string[];
  baselineRevs: Record<string, GuardBaselineEntry>;
  busy: boolean;
  errorMessage?: string;
  saveResults?: Record<string, EditorSaveResult>;
}

let appExitCallback: (() => void) | null = null;
let guardSeq = 1;
let editorInstanceSeq = 1;
let reloadReqSeq = 1;
const activeReloadReqIds = new Map<string, number>();
let saveReqSeq = 1;
const activeSaveReqIds = new Map<string, number>();

function backupStatusRank(s?: BackupStatus | null): number {
  switch (s) {
    case "preserved":
      return 4;
    case "unverified":
      return 3;
    case "active":
      return 2;
    case "cleaned":
      return 1;
    default:
      return 0;
  }
}

function mergeBackupStatus(
  a?: BackupStatus | null,
  b?: BackupStatus | null
): BackupStatus | undefined {
  if (!a && !b) return undefined;
  // R03-N02: Residual statuses (preserved/unverified) are sticky and never downgraded by cleaned/active/none.
  if (isResidualBackupStatus(a) && !isResidualBackupStatus(b)) return a ?? undefined;
  if (isResidualBackupStatus(b) && !isResidualBackupStatus(a)) return b ?? undefined;
  if (isResidualBackupStatus(a) && isResidualBackupStatus(b)) {
    return backupStatusRank(b) >= backupStatusRank(a) ? (b ?? a ?? undefined) : (a ?? undefined);
  }
  // Normal protected overwrite converges cleanly from active/none -> cleaned.
  if (b === "cleaned") return "cleaned";
  if (a === "cleaned" && b === "active") return "active";
  return backupStatusRank(b) >= backupStatusRank(a) ? (b ?? a ?? undefined) : (a ?? undefined);
}

function isResidualBackupStatus(s?: BackupStatus | null): boolean {
  return s === "unverified" || s === "preserved";
}

function mergeCleanupWarning(a?: string | null, b?: string | null): string | undefined {
  if (a && b) {
    if (a.includes(b)) return a;
    if (b.includes(a)) return b;
    return `${a}；${b}`;
  }
  return a ?? b ?? undefined;
}

function fileInstanceId(f: EditorFileTab): string {
  return f.instanceId ?? f.key;
}

function captureGuardBaselines(files: EditorFileTab[]): Record<string, GuardBaselineEntry> {
  const out: Record<string, GuardBaselineEntry> = {};
  for (const f of files) {
    out[f.key] = { instanceId: fileInstanceId(f), contentRev: f.contentRev };
  }
  return out;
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
  closingTabIds: Record<string, boolean>;
  terminalPasteRequest: TerminalPasteRequest | null;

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
  editorGuardRequest: EditorGuardRequest | null;

  transfers: TransferTask[];
  transferModalOpen: boolean;
  pendingConflicts: TransferConflictPayload[];
  submittingConflictIds: Record<string, boolean>;

  sessionModalOpen: boolean;
  editingSession: SessionConfig | null;
  settingsModalOpen: boolean;
  settingsPage: SettingsPage;
  disableMultilinePasteRequest: number | null;
  multilinePastePreferenceSaving: boolean;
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
  reconnectTab: (tabId: string, approval?: GuardApproval) => Promise<void>;
  closeTab: (tabId: string, approval?: GuardApproval) => Promise<void>;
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
  resolveTransferConflict: (
    conflict: TransferConflictPayload,
    resolution: TransferConflictResolution
  ) => Promise<void>;
  cancelTransfer: (id: string) => Promise<void>;
  retryTransfer: (id: string) => Promise<void>;
  removeTransfer: (id: string) => void;
  clearCompletedTransfers: () => void;
  clearAllTransfers: () => void;

  openRemoteEditorFile: (tabId: string, path: string) => Promise<void>;
  updateEditorContent: (key: string, content: string) => void;
  saveEditorFile: (key: string, force?: boolean) => Promise<EditorSaveResult>;
  clearEditorConflict: (key: string) => void;
  reloadEditorFile: (key: string, approval?: GuardApproval) => Promise<boolean>;
  closeEditorFile: (key: string, skipGuard?: boolean) => void;
  requestEditorGuard: (action: EditorGuardAction, targetId: string | null) => boolean;
  requestAppExit: (onApproved: () => void) => boolean;
  resolveEditorGuard: (
    decision: EditorGuardDecision,
    expectedRequestId?: string
  ) => Promise<void>;
  setActiveEditorKey: (key: string | null) => void;
  setEditorOpen: (open: boolean) => void;

  openSessionModal: (session?: SessionConfig | null) => void;
  closeSessionModal: () => void;
  setSettingsModalOpen: (open: boolean, page?: SettingsPage) => void;
  setSettingsPage: (page: SettingsPage) => void;
  requestDisableMultilinePaste: () => void;
  resolveDisableMultilinePaste: (requestId: number, approved: boolean) => Promise<void>;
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
  right_click_paste: false,
  smart_ctrl_c: true,
  ctrl_v_paste: true,
  confirm_multiline_paste: true,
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

let nextSettingsRequestId = 0;
const preferenceSaves = createPreferenceSaveQueue({
  current: () => useAppStore.getState().preferences,
  publish: (preferences) => useAppStore.setState({ preferences }),
  read: async () => ({ ...DEFAULT_PREFS, ...await api.getPreferences() }),
  write: (preferences) => api.savePreferences(preferences),
  onFailure: (error) => useAppStore.getState().showToast("error", `保存偏好失败: ${parseApiError(error).message}`),
  onMonitorIntervalChanged: () => useAppStore.getState().restartMonitorForActiveTab(),
});

async function saveMultilinePastePreference(patch: Partial<AppPreferences>) {
  try {
    useAppStore.setState({ multilinePastePreferenceSaving: true, disableMultilinePasteRequest: null });
    await preferenceSaves.save(patch);
  } finally {
    useAppStore.setState({ multilinePastePreferenceSaving: false });
  }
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
  closingTabIds: {},
  terminalPasteRequest: null,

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
  editorGuardRequest: null,

  transfers: [],
  transferModalOpen: false,
  pendingConflicts: [],
  submittingConflictIds: {},

  sessionModalOpen: false,
  editingSession: null,
  settingsModalOpen: false,
  settingsPage: "appearance",
  disableMultilinePasteRequest: null,
  multilinePastePreferenceSaving: false,
  netToolboxOpen: false,
  commandPaletteOpen: false,
  pendingHostKey: null,
  toast: null,

  setSystemDark: (dark) => set({ systemDark: dark }),

  bootstrap: async () => {
    try {
      const [vaultStatus, , localShells] = await Promise.all([
        api.vaultStatus(),
        preferenceSaves.load(),
        api.detectLocalShells(),
      ]);
      set({ vaultStatus, localShells });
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
    const { confirm_multiline_paste: enable, ...ordinary } = partial;
    const state = get();
    if (enable === true && !state.preferences.confirm_multiline_paste &&
        !state.multilinePastePreferenceSaving && state.disableMultilinePasteRequest === null) {
      await saveMultilinePastePreference(partial);
    } else if (Object.keys(ordinary).length) {
      // Turning protection off requires a live risk confirmation request.
      await preferenceSaves.save(ordinary);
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
        // A04-07: On unexpected SSH disconnect, keep unsaved editor buffers in memory
        // and mark them disconnected so users can still view/edit/copy safely.
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === targetId ? { ...t, status: "closed", errorMessage: evt.reason } : t
          ),
          editorFiles: s.editorFiles.map((f) =>
            f.tabId === targetId && f.connectionState === "connected"
              ? { ...f, connectionState: "disconnected" }
              : f
          ),
          pendingConflicts: s.pendingConflicts.filter((c) => c.tab_id !== targetId),
        }));
      } else if (evt.kind === "error") {
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === targetId ? { ...t, status: "error", errorMessage: evt.message } : t
          ),
          editorFiles: s.editorFiles.map((f) =>
            f.tabId === targetId && f.connectionState === "connected"
              ? { ...f, connectionState: "disconnected" }
              : f
          ),
          pendingConflicts: s.pendingConflicts.filter((c) => c.tab_id !== targetId),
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
        // A04-07: On unexpected SSH disconnect, keep unsaved editor buffers in memory
        // and mark them disconnected so users can still view/edit/copy safely.
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === targetId ? { ...t, status: "closed", errorMessage: evt.reason } : t
          ),
          editorFiles: s.editorFiles.map((f) =>
            f.tabId === targetId && f.connectionState === "connected"
              ? { ...f, connectionState: "disconnected" }
              : f
          ),
          pendingConflicts: s.pendingConflicts.filter((c) => c.tab_id !== targetId),
        }));
      } else if (evt.kind === "error") {
        set((s) => ({
          tabs: s.tabs.map((t) =>
            t.id === targetId ? { ...t, status: "error", errorMessage: evt.message } : t
          ),
          editorFiles: s.editorFiles.map((f) =>
            f.tabId === targetId && f.connectionState === "connected"
              ? { ...f, connectionState: "disconnected" }
              : f
          ),
          pendingConflicts: s.pendingConflicts.filter((c) => c.tab_id !== targetId),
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

  reconnectTab: async (tabId, approval) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (!approval && tab.protocol === "ssh") {
      if (get().requestEditorGuard("reconnect-terminal", tabId)) {
        return;
      }
    }
    await get().closeTab(tabId, approval);
    // If closeTab aborted due to unapproved new edits, do NOT reconnect yet.
    if (get().tabs.some((t) => t.id === tabId)) {
      return;
    }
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

  closeTab: async (tabId, approval) => {
    const affectedBefore = getAffectedEditorFiles(get().editorFiles, "close-terminal", tabId);
    const snapshotBefore = approval?.approvedRevs ?? captureGuardBaselines(affectedBefore);

    // Pre-close check: block if any file needs guard outside an exact approved snapshot.
    if (!approval) {
      if (get().requestEditorGuard("close-terminal", tabId)) {
        return;
      }
    } else {
      const unapproved = affectedBefore.filter((f) => {
        if (!editorFileNeedsGuard(f)) return false;
        const exp = approval.approvedRevs[f.key];
        return (
          !exp ||
          exp.instanceId !== fileInstanceId(f) ||
          exp.contentRev !== f.contentRev
        );
      });
      if (unapproved.length > 0) {
        get().requestEditorGuard("close-terminal", tabId);
        return;
      }
    }

    if (!tabId.startsWith("connecting-")) {
      set((s) => ({ closingTabIds: { ...s.closingTabIds, [tabId]: true } }));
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

    let preservedAsOffline = 0;
    set((s) => {
      const remaining = s.tabs.filter((t) => t.id !== tabId);
      const nextActive =
        s.activeTabId === tabId ? (remaining[remaining.length - 1]?.id ?? null) : s.activeTabId;
      const nextSecondary = s.secondaryTabId === tabId ? null : s.secondaryTabId;
      const nextTabCwds = { ...s.tabCwds };
      delete nextTabCwds[tabId];
      const closingTabIds = { ...s.closingTabIds };
      delete closingTabIds[tabId];

      // R01-P0-06 (F01-T08): Atomic post-close preservation.
      // Any file that is already detached, OR was newly opened/reopened while `terminalClose`
      // was in flight, OR received new edits beyond the approved snapshot MUST be preserved
      // as a visible, editable offline draft instead of being dropped!
      const nextEditorFiles: EditorFileTab[] = [];
      for (const f of s.editorFiles) {
        if (f.tabId !== tabId || f.connectionState === "detached") {
          nextEditorFiles.push(f);
          continue;
        }
        const snap = snapshotBefore[f.key];
        const changedDuringClose =
          !snap ||
          snap.instanceId !== fileInstanceId(f) ||
          f.contentRev > snap.contentRev;
        if (changedDuringClose && editorFileNeedsGuard(f)) {
          preservedAsOffline++;
          nextEditorFiles.push({
            ...f,
            connectionState: "disconnected",
            detachedAt: Date.now(),
          });
        } else if (changedDuringClose && !snap) {
          // Newly opened clean buffer during close IPC: keep visible as disconnected.
          preservedAsOffline++;
          nextEditorFiles.push({
            ...f,
            connectionState: "disconnected",
            detachedAt: Date.now(),
          });
        }
      }

      const activeEditorStillExists = nextEditorFiles.some((f) => f.key === s.activeEditorKey);
      const nextActiveEditorKey = activeEditorStillExists
        ? s.activeEditorKey
        : (nextEditorFiles[nextEditorFiles.length - 1]?.key ?? null);
      return {
        tabs: remaining,
        closingTabIds,
        activeTabId: nextActive,
        secondaryTabId: nextSecondary,
        splitMode: nextSecondary === null && remaining.length < 2 ? "none" : s.splitMode,
        tabCwds: nextTabCwds,
        editorFiles: nextEditorFiles,
        activeEditorKey: nextActiveEditorKey,
        editorOpen: nextEditorFiles.length > 0 ? s.editorOpen : false,
        pendingConflicts: s.pendingConflicts.filter((c) => c.tab_id !== tabId),
      };
    });
    if (preservedAsOffline > 0) {
      get().showToast(
        "info",
        `关闭连接期间检测到 ${preservedAsOffline} 个文件有新内容或新打开，已保留为离线内存草稿`
      );
    }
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
    const hostEndpoint = tab?.subtitle ?? "";

    for (const localPath of localPaths) {
      const fileName = localPath.split(/[\\/]/).filter(Boolean).pop() || localPath;
      const transferId = `up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const remoteTarget =
        remoteDir === "/" ? `/${fileName}` : `${remoteDir.replace(/\/+$/, "")}/${fileName}`;

      const task: TransferTask = {
        id: transferId,
        tabId,
        hostLabel,
        hostEndpoint,
        direction: "upload",
        fileName,
        isDir,
        remotePath: remoteTarget,
        localPath,
        transferredBytes: 0,
        totalBytes: 0,
        speedBps: 0,
        status: "preparing",
        startedAt: Date.now(),
      };
      set((s) => ({ transfers: [task, ...s.transfers].slice(0, 100) }));

      try {
        const res = await api.sftpUpload(tabId, transferId, localPath, remoteDir, (p) => {
          set((s) => {
            const existingTask = s.transfers.find((t) => t.id === transferId);
            // R01-P1-02: Ignore ALL late progress events once the task reached a terminal state.
            if (existingTask && isTransferTerminal(existingTask.status)) {
              return {};
            }

            const stampedConflict = p.conflict
              ? {
                  ...p.conflict,
                  host_label: existingTask?.hostLabel ?? hostLabel,
                  host_endpoint: existingTask?.hostEndpoint ?? hostEndpoint,
                }
              : null;

            const nextConflicts = stampedConflict
              ? [
                  ...s.pendingConflicts.filter(
                    (c) => c.conflict_id !== stampedConflict.conflict_id
                  ),
                  stampedConflict,
                ]
              : p.done
              ? s.pendingConflicts.filter((c) => c.transfer_id !== transferId)
              : s.pendingConflicts;

            return {
              pendingConflicts: nextConflicts,
              transfers: s.transfers.map((t) => {
                if (t.id !== transferId) return t;
                if (isTransferTerminal(t.status)) return t;
                const nextPhase: TransferPhase = p.phase
                  ? p.phase
                  : p.cancelled
                  ? "cancelled"
                  : p.done
                  ? "completed"
                  : t.status === "cancelling"
                  ? "cancelling"
                  : "transferring";
                // While cancelling, keep showing "cancelling" during non-terminal phases
                // until the backend reports the authoritative terminal result.
                const effectiveStatus: TransferPhase =
                  t.status === "cancelling" && !p.done && nextPhase !== "committing"
                    ? "cancelling"
                    : nextPhase;
                const mergedBackupStatus = mergeBackupStatus(t.backupStatus, p.backup_status);
                const nextBackupPath =
                  p.backup_path !== undefined
                    ? p.backup_path !== null
                      ? p.backup_path
                      : isResidualBackupStatus(mergedBackupStatus)
                      ? t.backupPath
                      : undefined
                    : isResidualBackupStatus(mergedBackupStatus)
                    ? t.backupPath
                    : p.backup_status === "cleaned" || p.done
                    ? undefined
                    : t.backupPath;
                return {
                  ...t,
                  remotePath: p.remote_path || t.remotePath,
                  transferredBytes: p.transferred_bytes,
                  totalBytes: p.total_bytes,
                  speedBps: p.speed_bps,
                  status: effectiveStatus,
                  error: p.error ?? (p.done ? undefined : t.error),
                  errorCode: p.error_code ?? (p.done ? undefined : t.errorCode),
                  backupPath: nextBackupPath,
                  backupStatus: mergedBackupStatus,
                  cleanupWarning: mergeCleanupWarning(t.cleanupWarning, p.cleanup_warning),
                  stats: p.stats ?? t.stats,
                  finishedAt: p.done ? Date.now() : t.finishedAt,
                };
              }),
            };
          });
        });

        set((s) => ({
          sftpRefreshNonce: s.sftpRefreshNonce + 1,
          pendingConflicts: s.pendingConflicts.filter((c) => c.transfer_id !== transferId),
          transfers: s.transfers.map((t) => {
            if (t.id !== transferId) return t;
            const mergedStatus = mergeBackupStatus(
              t.backupStatus,
              res.backup_status ?? (res.backup_path ? "preserved" : "cleaned")
            );
            const nextBackupPath =
              res.backup_path ?? (isResidualBackupStatus(mergedStatus) ? t.backupPath : undefined);
            return {
              ...t,
              remotePath: res.root_path || t.remotePath,
              status: res.status,
              stats: res.stats,
              // R01-P1-02 / R02-N06: Never clear residual backupPath/status/warning on batch completion.
              backupPath: nextBackupPath,
              backupStatus: mergedStatus,
              cleanupWarning: mergeCleanupWarning(t.cleanupWarning, res.cleanup_warning),
              error: res.message ?? undefined,
              errorCode: res.error_code ?? undefined,
              finishedAt: Date.now(),
            };
          }),
        }));
        if (res.status === "skipped") {
          get().showToast("info", `已跳过: ${fileName}`);
        } else {
          get().showToast("success", `上传完成: ${fileName}`);
        }
      } catch (err) {
        const e = parseApiError(err);
        const finalStatus: TransferPhase =
          e.code === "transfer_cancelled"
            ? "cancelled"
            : e.code === "recovery_required"
            ? "recovery_required"
            : "failed";
        set((s) => ({
          pendingConflicts: s.pendingConflicts.filter((c) => c.transfer_id !== transferId),
          transfers: s.transfers.map((t) => {
            if (t.id !== transferId) return t;
            const mergedStatus = mergeBackupStatus(
              t.backupStatus,
              e.backup_status ?? (e.backup_path ? "preserved" : undefined)
            ) ?? (e.backup_path ? "preserved" : "cleaned");
            const nextBackupPath =
              e.backup_path ?? (isResidualBackupStatus(mergedStatus) ? t.backupPath : undefined);
            return {
              ...t,
              status: finalStatus,
              error: e.message,
              errorCode: e.code,
              backupPath: nextBackupPath,
              backupStatus: mergedStatus,
              cleanupWarning: mergeCleanupWarning(t.cleanupWarning, e.cleanup_warning),
              finishedAt: Date.now(),
            };
          }),
        }));
        if (finalStatus === "recovery_required") {
          get().showToast("error", `需要恢复: ${e.message}`);
        } else if (finalStatus === "failed") {
          get().showToast("error", `上传 ${fileName} 失败: ${e.message}`);
        }
      }
    }
  },

  enqueueDownload: async (tabId, remotePath, localPath, fileName, isDir = false) => {
    const tab = get().tabs.find((t) => t.id === tabId);
    const hostLabel = tab?.title ?? "SSH";
    const hostEndpoint = tab?.subtitle ?? "";
    const transferId = `dl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const task: TransferTask = {
      id: transferId,
      tabId,
      hostLabel,
      hostEndpoint,
      direction: "download",
      fileName,
      isDir,
      remotePath,
      localPath,
      transferredBytes: 0,
      totalBytes: 0,
      speedBps: 0,
      status: "preparing",
      startedAt: Date.now(),
    };
    set((s) => ({ transfers: [task, ...s.transfers].slice(0, 100) }));

    try {
      const res = await api.sftpDownload(
        tabId,
        transferId,
        remotePath,
        localPath,
        (p) => {
          set((s) => {
            const existingTask = s.transfers.find((t) => t.id === transferId);
            if (existingTask && isTransferTerminal(existingTask.status)) {
              return {};
            }

            const stampedConflict = p.conflict
              ? {
                  ...p.conflict,
                  host_label: existingTask?.hostLabel ?? hostLabel,
                  host_endpoint: existingTask?.hostEndpoint ?? hostEndpoint,
                }
              : null;

            const nextConflicts = stampedConflict
              ? [
                  ...s.pendingConflicts.filter(
                    (c) => c.conflict_id !== stampedConflict.conflict_id
                  ),
                  stampedConflict,
                ]
              : p.done
              ? s.pendingConflicts.filter((c) => c.transfer_id !== transferId)
              : s.pendingConflicts;

            return {
              pendingConflicts: nextConflicts,
              transfers: s.transfers.map((t) => {
                if (t.id !== transferId) return t;
                if (isTransferTerminal(t.status)) return t;
                const nextPhase: TransferPhase = p.phase
                  ? p.phase
                  : p.cancelled
                  ? "cancelled"
                  : p.done
                  ? "completed"
                  : "transferring";
                const effectiveStatus: TransferPhase =
                  t.status === "cancelling" && !p.done && nextPhase !== "committing"
                    ? "cancelling"
                    : nextPhase;
                return {
                  ...t,
                  transferredBytes: p.transferred_bytes,
                  totalBytes: p.total_bytes,
                  speedBps: p.speed_bps,
                  status: effectiveStatus,
                  error: p.error ?? (p.done ? undefined : t.error),
                  errorCode: p.error_code ?? (p.done ? undefined : t.errorCode),
                  backupPath: p.backup_path ?? undefined,
                  backupStatus: p.backup_status ?? t.backupStatus,
                  cleanupWarning: p.cleanup_warning ?? t.cleanupWarning,
                  stats: p.stats ?? t.stats,
                  finishedAt: p.done ? Date.now() : t.finishedAt,
                };
              }),
            };
          });
        }
      );

      set((s) => ({
        pendingConflicts: s.pendingConflicts.filter((c) => c.transfer_id !== transferId),
        transfers: s.transfers.map((t) =>
          t.id === transferId
            ? {
                ...t,
                status: res.status,
                stats: res.stats,
                backupPath: res.backup_path ?? undefined,
                backupStatus: res.backup_status ?? "none",
                cleanupWarning: res.cleanup_warning ?? t.cleanupWarning,
                error: res.message ?? undefined,
                errorCode: res.error_code ?? undefined,
                finishedAt: Date.now(),
              }
            : t
        ),
      }));
      if (res.status === "skipped") {
        get().showToast("info", `已跳过: ${fileName}`);
      } else {
        get().showToast("success", `下载完成: ${fileName}`);
      }
    } catch (err) {
      const e = parseApiError(err);
      const finalStatus: TransferPhase =
        e.code === "transfer_cancelled" ? "cancelled" : "failed";
      set((s) => ({
        pendingConflicts: s.pendingConflicts.filter((c) => c.transfer_id !== transferId),
        transfers: s.transfers.map((t) =>
          t.id === transferId
            ? {
                ...t,
                status: finalStatus,
                error: e.message,
                errorCode: e.code,
                backupPath: undefined,
                backupStatus: "none",
                cleanupWarning: e.cleanup_warning ?? t.cleanupWarning,
                finishedAt: Date.now(),
              }
            : t
        ),
      }));
      if (finalStatus === "failed") {
        get().showToast("error", `下载 ${fileName} 失败: ${e.message}`);
      }
    }
  },

  resolveTransferConflict: async (conflict, resolution) => {
    const cid = conflict.conflict_id;
    // R01-P1-01: Prevent duplicate decision submission before IPC returns.
    if (get().submittingConflictIds[cid]) return;
    if (!get().pendingConflicts.some((c) => c.conflict_id === cid)) return;

    set((s) => ({
      submittingConflictIds: { ...s.submittingConflictIds, [cid]: true },
    }));

    try {
      const accepted = await api.sftpResolveTransferConflict(
        conflict.tab_id,
        conflict.transfer_id,
        cid,
        resolution
      );
      set((s) => {
        const nextSubmitting = { ...s.submittingConflictIds };
        delete nextSubmitting[cid];
        const stillPresent = s.pendingConflicts.some((c) => c.conflict_id === cid);
        if (!accepted) {
          // R02-N05 (F02-V06) / R03-N03 (F03-V03): ALWAYS remove the stale conflict_id so
          // subsequent conflicts are never deadlocked. If this was the LAST pending conflict
          // for a task still sitting in `awaiting_decision`, move it out of modal-less
          // `awaiting_decision` into a safe cancellable state without clobbering any newer conflict
          // or terminal event (nor auto-cancelling a backend task that may already be healthy).
          const nextPendingConflicts = s.pendingConflicts.filter((c) => c.conflict_id !== cid);
          const hasRemainingConflict = nextPendingConflicts.some(
            (c) => c.transfer_id === conflict.transfer_id
          );
          return {
            submittingConflictIds: nextSubmitting,
            pendingConflicts: nextPendingConflicts,
            transfers: s.transfers.map((t) =>
              t.id === conflict.transfer_id &&
              t.status === "awaiting_decision" &&
              !hasRemainingConflict
                ? {
                    ...t,
                    status: resolution.action === "cancel" ? "cancelling" : "preparing",
                    error: "原冲突决策已失效，正在同步任务状态（若无响应可手动取消）",
                  }
                : t
            ),
          };
        }
        const nextPendingConflicts = stillPresent
          ? s.pendingConflicts.filter((c) => c.conflict_id !== cid)
          : s.pendingConflicts;
        const hasNewerConflictForTask = nextPendingConflicts.some(
          (c) => c.transfer_id === conflict.transfer_id
        );
        // R02-N05 (F02-V07): Remove ONLY this exact conflict_id, and advance task status ONLY if
        // it is still `awaiting_decision` with no newer conflict pending for the same transfer!
        return {
          submittingConflictIds: nextSubmitting,
          pendingConflicts: nextPendingConflicts,
          transfers: s.transfers.map((t) =>
            t.id === conflict.transfer_id &&
            t.status === "awaiting_decision" &&
            !hasNewerConflictForTask
              ? {
                  ...t,
                  status: resolution.action === "cancel" ? "cancelling" : "preparing",
                }
              : t
          ),
        };
      });
      if (!accepted) {
        get().showToast("error", "该冲突决策未生效（冲突可能已过期或任务状态已变化）");
      }
    } catch (err) {
      // Keep the conflict open and actionable so the user can retry or cancel!
      set((s) => {
        const nextSubmitting = { ...s.submittingConflictIds };
        delete nextSubmitting[cid];
        return { submittingConflictIds: nextSubmitting };
      });
      get().showToast("error", `提交冲突决策失败，请重试或取消传输: ${String(err)}`);
    }
  },

  cancelTransfer: async (id) => {
    const task = get().transfers.find((t) => t.id === id);
    if (!task || isTransferTerminal(task.status)) {
      return;
    }
    // Never mark a transfer as "cancelled" locally before backend confirms the real outcome.
    set((s) => ({
      pendingConflicts: s.pendingConflicts.filter((c) => c.transfer_id !== id),
      transfers: s.transfers.map((t) =>
        t.id === id && !isTransferTerminal(t.status) && t.status !== "committing"
          ? { ...t, status: "cancelling", error: "正在取消传输..." }
          : t
      ),
    }));
    await api.sftpCancelTransfer(id).catch(() => {});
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
    set((s) => ({
      transfers: s.transfers.filter((t) => t.id !== id),
      pendingConflicts: s.pendingConflicts.filter((c) => c.transfer_id !== id),
    }));
  },

  clearCompletedTransfers: () => {
    set((s) => ({
      transfers: s.transfers.filter((t) => !isTransferTerminal(t.status)),
    }));
  },

  clearAllTransfers: () => {
    set((s) => ({
      transfers: s.transfers.filter((t) => !isTransferTerminal(t.status)),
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
    const { monitorId, monitorOpen, activeTabId, tabs, sessions } = get();
    const interval = preferenceSaves.monitorInterval();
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
        interval,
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
    const existing = get().editorFiles.find((f) => f.key === key && f.connectionState === "connected");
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
        instanceId: `ed-${editorInstanceSeq++}`,
        tabId,
        hostLabel: tab?.title ?? "SSH",
        path: res.path,
        fileName,
        content: res.content,
        originalContent: res.content,
        contentRev: 0,
        savedRev: 0,
        connectionState: "connected",
        modifiedSecs: res.modified_secs,
        reloadSeq: 0,
        saving: false,
      };
      // If a stale disconnected/detached draft had the exact same key, never overwrite it silently.
      const clash = get().editorFiles.some((f) => f.key === key);
      const safeKey = clash ? `${key}:reopen-${Date.now()}` : key;
      const finalFile = clash ? { ...newFile, key: safeKey } : newFile;
      set((s) => ({
        editorFiles: [...s.editorFiles, finalFile],
        activeEditorKey: safeKey,
        editorOpen: true,
      }));
    } catch (err) {
      const e = parseApiError(err);
      get().showToast("error", `打开文件失败: ${e.message}`);
    }
  },

  updateEditorContent: (key, content) => {
    set((s) => ({
      editorFiles: s.editorFiles.map((f) =>
        f.key === key ? { ...f, content, contentRev: f.contentRev + 1 } : f
      ),
    }));
  },

  clearEditorConflict: (key) => {
    set((s) => ({
      editorFiles: s.editorFiles.map((f) =>
        f.key === key ? { ...f, conflictMtime: undefined } : f
      ),
    }));
  },

  saveEditorFile: async (key, force = false): Promise<EditorSaveResult> => {
    const file = get().editorFiles.find((f) => f.key === key);
    if (!file) return { status: "failed", message: "文件已不存在" };
    if (file.saving) return { status: "busy" };
    const startInstanceId = fileInstanceId(file);

    const parentTab = get().tabs.find((t) => t.id === file.tabId);
    if (
      file.connectionState !== "connected" ||
      !parentTab ||
      parentTab.protocol !== "ssh" ||
      parentTab.status !== "connected"
    ) {
      if (file.connectionState === "connected") {
        set((s) => ({
          editorFiles: s.editorFiles.map((f) =>
            f.key === key && fileInstanceId(f) === startInstanceId
              ? { ...f, connectionState: "disconnected" }
              : f
          ),
        }));
      }
      get().showToast("error", `「${file.fileName}」所属 SSH 会话已断开，无法直接保存（已保留内存草稿）`);
      return { status: "disconnected" };
    }

    if (!force && file.content === file.originalContent) {
      return { status: "unchanged" };
    }

    const snapshotContent = file.content;
    const snapshotRev = file.contentRev;
    // R04-N03 (F04-V03): Bind every save completion/error/cleanup strictly to (key, instanceId, saveReqId).
    const saveReqId = saveReqSeq++;
    activeSaveReqIds.set(key, saveReqId);
    const isSameSaveTarget = (f: EditorFileTab) =>
      f.key === key &&
      fileInstanceId(f) === startInstanceId &&
      activeSaveReqIds.get(key) === saveReqId;

    set((s) => ({
      editorFiles: s.editorFiles.map((f) =>
        isSameSaveTarget(f) ? { ...f, saving: true, conflictMtime: undefined } : f
      ),
    }));
    try {
      const res = await api.sftpWriteText(
        file.tabId,
        file.path,
        snapshotContent,
        force ? null : file.modifiedSecs
      );
      let applied = false;
      set((s) => {
        if (activeSaveReqIds.get(key) !== saveReqId) return {};
        const nextFiles = s.editorFiles.map((f) => {
          if (!isSameSaveTarget(f)) return f;
          applied = true;
          return {
            ...f,
            saving: false,
            // Preserve any newer edits typed while the save IPC was in flight (A04-T15)!
            originalContent: snapshotContent,
            savedRev: Math.max(f.savedRev, snapshotRev),
            modifiedSecs: res.modified_secs ?? f.modifiedSecs,
            conflictMtime: undefined,
            lastSavedAt: Date.now(),
          };
        });
        if (activeSaveReqIds.get(key) === saveReqId) activeSaveReqIds.delete(key);
        return applied ? { editorFiles: nextFiles } : {};
      });
      if (!applied) {
        return { status: "failed", message: "保存请求已过期（文件已关闭或重新打开）" };
      }
      get().showToast("success", `已保存 ${file.fileName} 至远端服务器`);
      return { status: "saved" };
    } catch (err) {
      const e = parseApiError(err);
      const isStale = () => activeSaveReqIds.get(key) !== saveReqId;
      if (isStale()) {
        return { status: "failed", message: "保存请求已过期（文件已关闭或重新打开）" };
      }
      if (e.code === "remote_conflict") {
        const remoteMtime = e.remote_mtime ?? 0;
        let applied = false;
        set((s) => {
          if (isStale()) return {};
          const nextFiles = s.editorFiles.map((f) => {
            if (!isSameSaveTarget(f)) return f;
            applied = true;
            return { ...f, saving: false, conflictMtime: remoteMtime };
          });
          if (activeSaveReqIds.get(key) === saveReqId) activeSaveReqIds.delete(key);
          return applied ? { editorFiles: nextFiles } : {};
        });
        if (!applied) {
          return { status: "failed", message: "保存请求已过期（文件已关闭或重新打开）" };
        }
        get().showToast("error", "远端文件已被外部修改，请确认是否强制覆盖或重新加载");
        return { status: "conflict" };
      }
      const legacyConflict = e.message.match(/REMOTE_CONFLICT:(\d+)/);
      if (legacyConflict) {
        const remoteMtime = Number(legacyConflict[1]);
        let applied = false;
        set((s) => {
          if (isStale()) return {};
          const nextFiles = s.editorFiles.map((f) => {
            if (!isSameSaveTarget(f)) return f;
            applied = true;
            return { ...f, saving: false, conflictMtime: remoteMtime };
          });
          if (activeSaveReqIds.get(key) === saveReqId) activeSaveReqIds.delete(key);
          return applied ? { editorFiles: nextFiles } : {};
        });
        if (!applied) {
          return { status: "failed", message: "保存请求已过期（文件已关闭或重新打开）" };
        }
        get().showToast("error", "远端文件已被外部修改，请确认是否强制覆盖或重新加载");
        return { status: "conflict" };
      }
      if (e.code === "editor_disconnected") {
        let applied = false;
        set((s) => {
          if (isStale()) return {};
          const nextFiles = s.editorFiles.map((f) => {
            if (!isSameSaveTarget(f)) return f;
            applied = true;
            return { ...f, saving: false, connectionState: "disconnected" as const };
          });
          if (activeSaveReqIds.get(key) === saveReqId) activeSaveReqIds.delete(key);
          return applied ? { editorFiles: nextFiles } : {};
        });
        if (!applied) {
          return { status: "failed", message: "保存请求已过期（文件已关闭或重新打开）" };
        }
        return { status: "disconnected" };
      }
      let applied = false;
      set((s) => {
        if (isStale()) return {};
        const nextFiles = s.editorFiles.map((f) => {
          if (!isSameSaveTarget(f)) return f;
          applied = true;
          return { ...f, saving: false };
        });
        if (activeSaveReqIds.get(key) === saveReqId) activeSaveReqIds.delete(key);
        return applied ? { editorFiles: nextFiles } : {};
      });
      if (!applied) {
        return { status: "failed", message: "保存请求已过期（文件已关闭或重新打开）" };
      }
      get().showToast("error", `保存失败: ${e.message}`);
      return { status: "failed", message: e.message };
    }
  },

  reloadEditorFile: async (key, approval): Promise<boolean> => {
    const file = get().editorFiles.find((f) => f.key === key);
    if (!file) return false;
    const startInstanceId = fileInstanceId(file);
    const startRev = file.contentRev;
    const startTabId = file.tabId;

    // R02-N03 (F02-V02): Eliminate bare boolean skipGuard bypass!
    // Dirty reload MUST present a GuardApproval bound to exact (instanceId, contentRev).
    if (approval) {
      const snap = approval.approvedRevs[key];
      if (!snap || snap.instanceId !== startInstanceId || snap.contentRev !== startRev) {
        if (editorFileNeedsGuard(file)) {
          get().requestEditorGuard("reload-editor-file", key);
        }
        return false;
      }
    } else if (get().requestEditorGuard("reload-editor-file", key)) {
      return false;
    }

    const parentTab = get().tabs.find((t) => t.id === startTabId);
    if (file.connectionState !== "connected" || !parentTab || parentTab.status !== "connected") {
      get().showToast("error", "所属 SSH 会话已断开，无法从远端重载（已保留当前内容）");
      return false;
    }

    const reqId = reloadReqSeq++;
    activeReloadReqIds.set(key, reqId);
    try {
      const res = await api.sftpReadText(startTabId, file.path);
      let applied = false;
      let rejectedReason: "stale-req" | "edited" | "gone" | null = null;
      set((s) => {
        if (activeReloadReqIds.get(key) !== reqId) {
          rejectedReason = "stale-req";
          return {};
        }
        const cur = s.editorFiles.find((f) => f.key === key);
        const curTab = s.tabs.find((t) => t.id === startTabId);
        if (
          !cur ||
          fileInstanceId(cur) !== startInstanceId ||
          cur.tabId !== startTabId ||
          cur.connectionState !== "connected" ||
          !curTab ||
          curTab.status !== "connected"
        ) {
          rejectedReason = "gone";
          return {};
        }
        // A04-T14 / R02-N03 (F02-V02b): Never overwrite newer edits or a replaced instance.
        if (cur.contentRev !== startRev) {
          rejectedReason = "edited";
          return {
            editorFiles: s.editorFiles.map((f) =>
              f.key === key ? { ...f, conflictMtime: res.modified_secs ?? f.conflictMtime } : f
            ),
          };
        }
        applied = true;
        return {
          editorFiles: s.editorFiles.map((f) =>
            f.key === key
              ? {
                  ...f,
                  content: res.content,
                  originalContent: res.content,
                  savedRev: f.contentRev,
                  modifiedSecs: res.modified_secs,
                  conflictMtime: undefined,
                  reloadSeq: f.reloadSeq + 1,
                }
              : f
          ),
        };
      });
      if (applied) {
        get().showToast("info", `已从远端重新加载 ${file.fileName}`);
      } else if (rejectedReason === "edited") {
        get().showToast("error", "重载期间检测到新的本地修改，已保留您的最新输入");
      }
      return applied;
    } catch (err) {
      if (activeReloadReqIds.get(key) === reqId) {
        const e = parseApiError(err);
        get().showToast("error", `重新加载失败: ${e.message}`);
      }
      return false;
    }
  },

  closeEditorFile: (key, skipGuard = false) => {
    if (!skipGuard && get().requestEditorGuard("close-editor-file", key)) {
      return;
    }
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

  requestEditorGuard: (action, targetId) => {
    const affected = getAffectedEditorFiles(get().editorFiles, action, targetId).filter(
      editorFileNeedsGuard
    );
    if (affected.length === 0) return false;

    const existing = get().editorGuardRequest;
    // Deduplicate concurrent requests for the same action/target (e.g. repeated Alt+F4).
    if (existing && existing.action === action && existing.targetId === targetId) {
      return true;
    }
    if (existing) {
      return true;
    }
    const allInScope = getAffectedEditorFiles(get().editorFiles, action, targetId);
    set({
      editorGuardRequest: {
        id: `guard-${guardSeq++}`,
        action,
        targetId,
        affectedKeys: affected.map((f) => f.key),
        baselineRevs: captureGuardBaselines(allInScope),
        busy: false,
      },
    });
    return true;
  },

  requestAppExit: (onApproved) => {
    const allInScope = getAffectedEditorFiles(get().editorFiles, "exit-application", null);
    const affected = allInScope.filter(editorFileNeedsGuard);
    if (affected.length === 0) {
      onApproved();
      return false;
    }
    const existing = get().editorGuardRequest;
    // R02-N04 (F02-V05): NEVER clobber an active non-exit guard request (especially busy=true!).
    if (existing) {
      if (existing.action !== "exit-application") {
        get().showToast("info", "请先完成当前的未保存修改确认后再退出应用");
      }
      return true;
    }
    appExitCallback = onApproved;
    set({
      editorGuardRequest: {
        id: `guard-${guardSeq++}`,
        action: "exit-application",
        targetId: null,
        affectedKeys: affected.map((f) => f.key),
        baselineRevs: captureGuardBaselines(allInScope),
        busy: false,
      },
    });
    return true;
  },

  resolveEditorGuard: async (decision, expectedRequestId) => {
    const req = get().editorGuardRequest;
    if (!req || req.busy) return;
    // R03-N04 (F03-V04): Reject stale button/keyboard callbacks bound to a superseded request.
    if (expectedRequestId !== undefined && req.id !== expectedRequestId) return;
    const reqId = req.id;

    if (decision === "cancel") {
      if (req.action === "exit-application") {
        appExitCallback = null;
      }
      set({ editorGuardRequest: null });
      return;
    }

    if (decision === "keep-draft") {
      if (req.action !== "close-terminal" && req.action !== "reconnect-terminal") {
        return;
      }
      // R02-N04 (F02-V05): Validate ALL current affected files against `req.baselineRevs`
      // BEFORE detaching ANY file or closing/reconnecting the tab!
      const allNow = getAffectedEditorFiles(get().editorFiles, req.action, req.targetId);
      const drifted = allNow.filter((f) => {
        if (!editorFileNeedsGuard(f)) return false;
        const snap = req.baselineRevs[f.key];
        return (
          !snap ||
          snap.instanceId !== fileInstanceId(f) ||
          f.contentRev !== snap.contentRev
        );
      });
      if (drifted.length > 0) {
        set({
          editorGuardRequest: {
            id: `guard-${guardSeq++}`,
            action: req.action,
            targetId: req.targetId,
            affectedKeys: allNow.filter(editorFileNeedsGuard).map((f) => f.key),
            baselineRevs: captureGuardBaselines(allNow),
            busy: false,
            errorMessage: "确认期间检测到新的未保存修改，已保留当前连接状态，请重新确认。",
          },
        });
        return;
      }
      const keySet = new Set(req.affectedKeys);
      const approval: GuardApproval = {
        requestId: reqId,
        approvedRevs: req.baselineRevs,
      };
      set((s) => ({
        editorGuardRequest: null,
        editorFiles: s.editorFiles.map((f) =>
          keySet.has(f.key)
            ? { ...f, connectionState: "detached", detachedAt: Date.now() }
            : f
        ),
      }));
      if (req.action === "close-terminal" && req.targetId) {
        await get().closeTab(req.targetId, approval);
      } else if (req.action === "reconnect-terminal" && req.targetId) {
        await get().reconnectTab(req.targetId, approval);
      }
      return;
    }

    if (decision === "discard") {
      // R01-P0-06 / R02-N03: Only the exact revisions shown in `req.baselineRevs` are approved.
      // Any newer edit typed after the dialog opened is NOT covered and will be protected!
      const approval: GuardApproval = {
        requestId: reqId,
        approvedRevs: req.baselineRevs,
      };
      set({ editorGuardRequest: null });
      if (req.action === "close-editor-file" && req.targetId) {
        const cur = get().editorFiles.find((f) => f.key === req.targetId);
        const snap = cur ? req.baselineRevs[cur.key] : undefined;
        if (
          cur &&
          (!snap ||
            snap.instanceId !== fileInstanceId(cur) ||
            cur.contentRev > snap.contentRev)
        ) {
          get().requestEditorGuard("close-editor-file", req.targetId);
          return;
        }
        get().closeEditorFile(req.targetId, true);
      } else if (req.action === "reload-editor-file" && req.targetId) {
        const cur = get().editorFiles.find((f) => f.key === req.targetId);
        const snap = cur ? req.baselineRevs[cur.key] : undefined;
        if (
          cur &&
          (!snap ||
            snap.instanceId !== fileInstanceId(cur) ||
            cur.contentRev !== snap.contentRev)
        ) {
          set({
            editorGuardRequest: {
              id: `guard-${guardSeq++}`,
              action: "reload-editor-file",
              targetId: req.targetId,
              affectedKeys: [req.targetId],
              baselineRevs: captureGuardBaselines([cur]),
              busy: false,
              errorMessage: "确认期间检测到新的未保存修改，已取消重载，请重新确认。",
            },
          });
          return;
        }
        await get().reloadEditorFile(req.targetId, approval);
      } else if (req.action === "close-terminal" && req.targetId) {
        await get().closeTab(req.targetId, approval);
      } else if (req.action === "reconnect-terminal" && req.targetId) {
        await get().reconnectTab(req.targetId, approval);
      } else if (req.action === "exit-application") {
        // Re-check for edits typed after dialog opened!
        const stillDirty = getAffectedEditorFiles(
          get().editorFiles,
          "exit-application",
          null
        ).filter((f) => {
          if (!editorFileNeedsGuard(f)) return false;
          const snap = req.baselineRevs[f.key];
          return (
            !snap ||
            snap.instanceId !== fileInstanceId(f) ||
            f.contentRev > snap.contentRev
          );
        });
        if (stillDirty.length > 0) {
          const allNow = getAffectedEditorFiles(
            get().editorFiles,
            "exit-application",
            null
          );
          set({
            editorGuardRequest: {
              id: `guard-${guardSeq++}`,
              action: "exit-application",
              targetId: null,
              affectedKeys: stillDirty.map((f) => f.key),
              baselineRevs: captureGuardBaselines(allNow),
              busy: false,
              errorMessage: "确认期间检测到新的未保存修改，已阻止退出，请重新确认。",
            },
          });
          return;
        }
        const cb = appExitCallback;
        appExitCallback = null;
        cb?.();
      }
      return;
    }

    // decision === "save"
    if (req.action === "reload-editor-file") {
      return;
    }

    set((s) => ({
      editorGuardRequest: s.editorGuardRequest?.id === reqId
        ? { ...s.editorGuardRequest, busy: true, errorMessage: undefined, saveResults: {} }
        : s.editorGuardRequest,
    }));

    const saveResults: Record<string, EditorSaveResult> = {};
    let allSucceeded = true;

    for (const key of req.affectedKeys) {
      if (get().editorGuardRequest?.id !== reqId) return;
      const current = get().editorFiles.find((f) => f.key === key);
      if (!current) continue;
      if (current.saving) {
        saveResults[key] = { status: "busy" };
        allSucceeded = false;
        continue;
      }
      // R05-N01 (F05-V01): Re-verify current (instanceId, contentRev) against the confirmed
      // guard baseline BEFORE saving each queued file so edits typed while an earlier file
      // was saving (e.g. B: b1 -> b2 while A saved) are never auto-saved without re-confirmation.
      const baseBeforeSave = req.baselineRevs[key];
      if (
        !baseBeforeSave ||
        baseBeforeSave.instanceId !== fileInstanceId(current) ||
        current.contentRev !== baseBeforeSave.contentRev
      ) {
        saveResults[key] = {
          status: "failed",
          message: "批量保存期间该文件已发生新的修改或已重新打开，已跳过自动保存，请重新确认",
        };
        allSucceeded = false;
        continue;
      }
      const res = await get().saveEditorFile(key, false);
      if (get().editorGuardRequest?.id !== reqId) return;
      saveResults[key] = res;
      if (res.status !== "saved" && res.status !== "unchanged") {
        allSucceeded = false;
        continue;
      }
      const latest = get().editorFiles.find((f) => f.key === key);
      if (latest) {
        const base = req.baselineRevs[key];
        const revChangedDuringGuard =
          !base ||
          base.instanceId !== fileInstanceId(latest) ||
          latest.contentRev !== base.contentRev;
        // R04-N04: Only check historical `contentRev > savedRev` when we actually wrote a snapshot
        // or the file changed during this guard operation (never falsely block files already reverted
        // back to `originalContent` before the guard request opened!).
        const needsCheck = res.status === "saved" || revChangedDuringGuard;
        if (needsCheck && hasUnsavedChangesAfterSave(latest)) {
          saveResults[key] = {
            status: "failed",
            message: "保存期间产生了新的未保存修改，已中止操作",
          };
          allSucceeded = false;
        }
      }
    }

    // Stale request guard: never clear or approve a newer request.
    if (get().editorGuardRequest?.id !== reqId) return;

    // R01-P0-06 (F01-T09) / R04-N04: RE-ENUMERATE ALL affected files in current store state.
    const allCurrentAffected = getAffectedEditorFiles(
      get().editorFiles,
      req.action,
      req.targetId
    );
    const remainingUnsaved = allCurrentAffected.filter((f) => {
      if (editorFileNeedsGuard(f)) return true;
      const base = req.baselineRevs[f.key];
      const revChangedDuringGuard =
        !base || base.instanceId !== fileInstanceId(f) || f.contentRev !== base.contentRev;
      return revChangedDuringGuard && hasUnsavedChangesAfterSave(f);
    });
    if (remainingUnsaved.length > 0) {
      allSucceeded = false;
      for (const f of remainingUnsaved) {
        if (!saveResults[f.key] || saveResults[f.key].status === "saved" || saveResults[f.key].status === "unchanged") {
          saveResults[f.key] = {
            status: f.saving ? "busy" : f.conflictMtime !== undefined ? "conflict" : "failed",
            message: "批量保存期间产生了新的未保存修改或存在新文件，已阻止操作",
          };
        }
      }
    }

    if (!allSucceeded) {
      const nextAffectedKeys = Array.from(
        new Set([...remainingUnsaved.map((f) => f.key), ...req.affectedKeys.filter((k) => {
          const r = saveResults[k];
          return r && r.status !== "saved" && r.status !== "unchanged";
        })])
      );
      // R04-N02 (F04-V02): ALWAYS mint a brand-new `requestId` whenever the guard list,
      // saveResults, or baselineRevs refreshes so stale callbacks bound to the old ID can NEVER
      // discard new edits or approve exit!
      set((s) => ({
        editorGuardRequest:
          s.editorGuardRequest?.id === reqId
            ? {
                ...s.editorGuardRequest,
                id: `guard-${guardSeq++}`,
                busy: false,
                affectedKeys: nextAffectedKeys.length > 0 ? nextAffectedKeys : req.affectedKeys,
                baselineRevs: captureGuardBaselines(allCurrentAffected),
                saveResults,
                errorMessage:
                  "部分文件未能成功保存或在保存期间产生新修改，已阻止操作以保护数据。",
              }
            : s.editorGuardRequest,
      }));
      return;
    }

    const approval: GuardApproval = {
      requestId: reqId,
      approvedRevs: captureGuardBaselines(allCurrentAffected),
    };
    set({ editorGuardRequest: null });
    if (req.action === "close-editor-file" && req.targetId) {
      get().closeEditorFile(req.targetId, true);
    } else if (req.action === "close-terminal" && req.targetId) {
      await get().closeTab(req.targetId, approval);
    } else if (req.action === "reconnect-terminal" && req.targetId) {
      await get().reconnectTab(req.targetId, approval);
    } else if (req.action === "exit-application") {
      const cb = appExitCallback;
      appExitCallback = null;
      cb?.();
    }
  },

  setActiveEditorKey: (key) => set({ activeEditorKey: key }),
  setEditorOpen: (open) => set({ editorOpen: open }),

  openSessionModal: (session = null) =>
    set({ sessionModalOpen: true, editingSession: session ?? null }),
  closeSessionModal: () => set({ sessionModalOpen: false, editingSession: null }),
  setSettingsModalOpen: (open, page = "appearance") =>
    set({ settingsModalOpen: open, settingsPage: page, disableMultilinePasteRequest: null }),
  setSettingsPage: (page) => set({ settingsPage: page, disableMultilinePasteRequest: null }),
  requestDisableMultilinePaste: () => {
    const state = get();
    if (state.settingsModalOpen && state.settingsPage === "terminal" &&
        state.preferences.confirm_multiline_paste && !state.multilinePastePreferenceSaving &&
        state.disableMultilinePasteRequest === null) {
      set({ disableMultilinePasteRequest: ++nextSettingsRequestId });
    }
  },
  resolveDisableMultilinePaste: async (requestId, approved) => {
    const state = get();
    if (state.disableMultilinePasteRequest === null || state.disableMultilinePasteRequest !== requestId ||
        state.multilinePastePreferenceSaving) return;
    if (approved && state.preferences.confirm_multiline_paste) {
      await saveMultilinePastePreference({ confirm_multiline_paste: false });
    } else {
      set({ disableMultilinePasteRequest: null });
    }
  },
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
    globalThis.setTimeout(() => {
      if (get().toast?.text === text) {
        set({ toast: null });
      }
    }, 3600);
  },
  clearToast: () => set({ toast: null }),
}));
