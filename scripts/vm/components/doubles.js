import { useSyncExternalStore } from 'react';

const subscribers = new Set();
const closeListeners = new Set();
const dropListeners = new Set();
const noop = () => {};
let state;

export const calls = {
  editorGuard: [], transferConflict: [], editorSave: [], terminalWrite: [],
  clipboard: [], upload: [], close: [], unlock: [], hostKey: [],
};

function replace(nextState) {
  state = nextState;
  for (const listener of subscribers) listener();
}

export function update(patch) {
  replace({ ...state, ...patch });
}

const setters = {
  setSidebarOpen: 'sidebarOpen', setSftpOpen: 'sftpOpen', setMonitorOpen: 'monitorOpen',
  setCommandPaletteOpen: 'commandPaletteOpen', setEditorOpen: 'editorOpen',
  setActiveEditorKey: 'activeEditorKey', setActiveTab: 'activeTabId',
  setTransferModalOpen: 'transferModalOpen', setSettingsModalOpen: 'settingsModalOpen',
  setNetToolboxOpen: 'netToolboxOpen', setSidebarTab: 'sidebarTab',
  setSystemDark: 'systemDark',
};

export function reset(overrides = {}) {
  for (const entries of Object.values(calls)) entries.length = 0;
  replace({
    preferences: {
      ui_theme: 'light', theme_id: 'default', font_family: 'monospace',
      font_size: 13, line_height: 1.1, copy_on_select: false, right_click_paste: false,
    },
    systemDark: false,
    bootstrap: noop,
    sidebarTab: 'sessions',
    sidebarOpen: false,
    sftpOpen: false,
    sftpHeight: 180,
    sftpAutoFollow: false,
    sftpRefreshNonce: 0,
    editorOpen: false,
    editorGuardRequest: null,
    editorFiles: [],
    activeEditorKey: null,
    toast: null,
    tabs: [],
    tabCwds: {},
    activeTabId: null,
    splitMode: 'none',
    pendingConflicts: [],
    submittingConflictIds: {},
    transfers: [],
    localShells: [],
    sessions: [],
    groups: [],
    quickCommands: [],
    metricsHistory: [],
    monitorOpen: false,
    commandPaletteOpen: false,
    pendingHostKey: null,
    vaultStatus: { locked: false },
    ...Object.fromEntries(Object.entries(setters).map(([action, key]) =>
      [action, value => update({ [key]: value })])),
    showToast: noop,
    requestAppExit: () => false,
    updateTabSize: noop,
    scheduleProbeTerminalCwd: noop,
    saveEditorFile: key => calls.editorSave.push(key),
    updateEditorContent: (key, content) => update({
      editorFiles: state.editorFiles.map(file => file.key === key ? { ...file, content } : file),
    }),
    resolveEditorGuard: (decision, id) => {
      calls.editorGuard.push({ decision, id });
      if (decision === 'cancel') update({ editorGuardRequest: null });
    },
    resolveTransferConflict: (conflict, resolution) => {
      calls.transferConflict.push({ conflict, resolution });
      update({ pendingConflicts: state.pendingConflicts.slice(1) });
    },
    enqueueUpload: (...args) => calls.upload.push(args),
    cancelHostKeyPrompt: () => {
      calls.hostKey.push('cancel');
      update({ pendingHostKey: null });
    },
    unlockVault: async password => {
      calls.unlock.push(password);
      update({ vaultStatus: { locked: false } });
    },
    ...overrides,
  });
}

const subscribe = listener => {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
};
const snapshot = () => state;

export const useAppStore = selector => selector(useSyncExternalStore(subscribe, snapshot));
useAppStore.getState = snapshot;
export const subscribeTerminalOutput = () => noop;

function register(listeners, handler) {
  listeners.add(handler);
  return Promise.resolve(() => listeners.delete(handler));
}

export const getCurrentWindow = () => ({
  onCloseRequested: handler => register(closeListeners, handler),
  destroy: async () => calls.close.push('destroy'),
});
export const getCurrentWebview = () => ({
  onDragDropEvent: handler => register(dropListeners, handler),
});
export const listenerCounts = () => ({ close: closeListeners.size, drop: dropListeners.size });
export function dispatchNativeClose() {
  let prevented = false;
  for (const listener of closeListeners) listener({ preventDefault: () => { prevented = true; } });
  return prevented;
}
export function dispatchNativeDrop(payload) {
  for (const listener of dropListeners) listener({ payload });
}

export class Channel {}

export async function invoke(command, args) {
  if (command === 'terminal_resize') return;
  if (command === 'terminal_write') {
    calls.terminalWrite.push([args.tabId, new TextDecoder().decode(Uint8Array.from(args.data))]);
    return;
  }
  if (command === 'sftp_list_dir') {
    return {
      path: args.path ?? '/fixture',
      entries: [{ name: 'background.txt', path: '/fixture/background.txt', size: 7, mtime: 1, mode: 0o644 }],
    };
  }
  throw new Error('Unexpected Tauri command in local fixture: ' + command);
}

export const open = async () => null;
export const save = async () => null;

export function installClipboardDouble() {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      readText: async () => {
        calls.clipboard.push('read');
        return 'synthetic paste';
      },
      writeText: async value => calls.clipboard.push(value),
    },
  });
}
