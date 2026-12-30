import { readText as readClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import type { Dispatch, SetStateAction } from "react";
import type { Terminal } from "@xterm/xterm";
import { useAppStore } from "../../store/useAppStore";
import type { TerminalMenuAction, TerminalMenuRequest } from "./TerminalContextMenu";
import { isComposingKey } from "../Modals/useDialogIsolation";
import {
  createTerminalClipboard,
  createTerminalCopyQueue,
  isTerminalCtrlKey,
  terminalShortcut,
  type TerminalPasteRequest,
} from "./terminalClipboard";

type AppState = ReturnType<typeof useAppStore.getState>;
type SetMenu = Dispatch<SetStateAction<TerminalMenuRequest | null>>;
const capture = { capture: true };
const terminalCopies = createTerminalCopyQueue();
// Press ownership survives menu dismissal, paste completion and focus changes.
const suppressedPresses = new Map<string, "menu" | "paste">();

function physicalKey(event: KeyboardEvent) {
  if (event.code && event.code !== "Unidentified") return event.code;
  if (event.key === "Enter" && event.location === 3) return "NumpadEnter";
  return event.key === " " || event.key === "Spacebar" ? "Space" : event.key;
}

function blockHeldMenuKey(event: KeyboardEvent) {
  const press = physicalKey(event);
  if (suppressedPresses.get(press) !== "menu") return;
  if (event.type === "keydown" && !event.repeat) {
    suppressedPresses.delete(press);
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
}

function workspaceBlocked(state: AppState) {
  return Boolean(
    state.editorGuardRequest || state.vaultStatus.locked || state.pendingHostKey ||
    state.pendingConflicts.length || state.settingsModalOpen || state.sessionModalOpen ||
    state.netToolboxOpen || state.commandPaletteOpen || state.transferModalOpen ||
    (state.editorOpen && state.editorFiles.length)
  );
}

function isVisible(state: AppState, tabId: string) {
  return state.activeTabId === tabId ||
    (state.splitMode !== "none" && state.secondaryTabId === tabId);
}

export function terminalSessionConnected(tabId: string, state = useAppStore.getState()) {
  return !state.closingTabIds[tabId] &&
    state.tabs.some((tab) => tab.id === tabId && tab.status === "connected");
}

export function terminalInputAllowed(tabId: string) {
  const state = useAppStore.getState();
  return isVisible(state, tabId) && !workspaceBlocked(state) &&
    !state.terminalPasteRequest && terminalSessionConnected(tabId, state);
}

export function bindTerminalInteractions(
  host: HTMLDivElement,
  term: Terminal | null,
  tabId: string,
  setMenu: SetMenu,
  find: (toggle: boolean) => void,
  paste: (text: string, stillPending: () => boolean) => void | Promise<void> = (text) => term?.paste(text),
) {
  let disposed = false;
  let menu: TerminalMenuRequest | null = null;
  let confirmation: TerminalPasteRequest | null = null;
  let copyKeyHeld = false;
  const getTab = (state = useAppStore.getState()) => state.tabs.find((tab) => tab.id === tabId);
  const inContext = (state: AppState) =>
    !disposed && host.isConnected && isVisible(state, tabId) && !workspaceBlocked(state);
  const canCopy = () => {
    const state = useAppStore.getState();
    return inContext(state) && !!term && !state.terminalPasteRequest;
  };
  const clipboard = createTerminalClipboard({
    getSelection: () => term?.getSelection() ?? "",
    copyOnSelect: () => useAppStore.getState().preferences.copy_on_select,
    confirmMultilinePaste: () => useAppStore.getState().preferences.confirm_multiline_paste,
    canCopy,
    canPaste: () => {
      const state = useAppStore.getState();
      // The owning paste request remains valid while its own confirmation has focus.
      return inContext(state) && !!term && !state.closingTabIds[tabId] &&
        (!state.terminalPasteRequest || state.terminalPasteRequest === confirmation) &&
        getTab(state)?.status === "connected";
    },
    getTitle: () => getTab()?.title ?? tabId,
    readText: readClipboardText,
    writeText: (text) => navigator.clipboard.writeText(text),
    paste,
    showConfirmation: (request) => {
      confirmation = request;
      useAppStore.setState({ terminalPasteRequest: request });
    },
    hideConfirmation: (request) => {
      confirmation = null;
      if (useAppStore.getState().terminalPasteRequest === request) {
        useAppStore.setState({ terminalPasteRequest: null });
      }
    },
    reportError: (message) => useAppStore.getState().showToast("error", message),
  }, terminalCopies);
  const canSendUserInput = () =>
    !disposed && host.isConnected && !clipboard.hasPendingPaste() && terminalInputAllowed(tabId);
  const filterHeldMenuKey = (event: KeyboardEvent) => blockHeldMenuKey(event);

  function enabled(action: TerminalMenuAction) {
    const state = useAppStore.getState();
    const tab = getTab(state);
    if (!inContext(state) || state.terminalPasteRequest || !tab) return false;
    const closing = !!state.closingTabIds[tabId];
    const connected = !closing && tab.status === "connected";
    switch (action) {
      case "copy": return canCopy() && !!term?.hasSelection();
      case "copy-paste": return connected && !!term?.hasSelection();
      case "paste": return connected && !!term;
      case "disconnect": return connected;
      case "reconnect": return !closing && tab.status !== "connecting";
      case "select-all":
      case "find":
      case "clear": return !!term;
      case "settings": return true;
    }
  }

  function dismissMenu(restoreFocus = false) {
    const dismissed = menu;
    if (!dismissed) return;
    menu = null;
    setMenu((current) => current === dismissed ? null : current);
    if (restoreFocus && document.activeElement?.closest("[data-terminal-menu]") &&
        inContext(useAppStore.getState())) term?.focus();
  }

  function runMenuAction(action: TerminalMenuAction) {
    if (!menu || !enabled(action)) return;
    dismissMenu(true);
    const state = useAppStore.getState();
    switch (action) {
      case "copy": void clipboard.copySelection(); break;
      case "paste": void clipboard.pasteFromClipboard(); break;
      case "copy-paste": void clipboard.copyAndPaste(); break;
      case "select-all": term?.selectAll(); break;
      case "find": find(false); break;
      case "clear": term?.clear(); break;
      case "reconnect": void state.reconnectTab(tabId); break;
      case "disconnect": void state.closeTab(tabId); break;
      case "settings": state.setSettingsModalOpen(true, "terminal"); break;
    }
  }

  function contextMenu(event: MouseEvent) {
    // Capture before xterm moves/focuses its helper textarea or selects a word.
    event.preventDefault();
    event.stopPropagation();
    const state = useAppStore.getState();
    if (!inContext(state) || state.terminalPasteRequest) return;
    if (state.preferences.right_click_paste) {
      if (enabled("paste")) {
        term?.focus();
        void clipboard.pasteFromClipboard();
      }
      return;
    }
    clipboard.cancelPaste();
    menu = {
      x: event.clientX,
      y: event.clientY,
      hasSelection: () => term?.hasSelection() ?? false,
      subscribeSelection: (listener) => {
        const subscription = term?.onSelectionChange(listener);
        return () => subscription?.dispose();
      },
      isEnabled: enabled,
      run: runMenuAction,
      dismiss: dismissMenu,
      holdKeyboardPress: (key) => suppressedPresses.set(physicalKey(key), "menu"),
    };
    setMenu(menu);
  }

  function mouseDown(event: MouseEvent) {
    if (event.button === 2) {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.button === 0) {
      clipboard.cancelPaste();
      clipboard.setSelecting(true);
    }
  }

  function mouseUp(event: MouseEvent) {
    // xterm emits the final onSelectionChange on the document during mouseup.
    // On window's bubble phase, all selection updates for this drag are ready.
    if (event.button === 0) clipboard.setSelecting(false);
  }

  function nativePaste(event: ClipboardEvent) {
    // Both the xterm root and its textarea install paste handlers in xterm 5.5.
    event.preventDefault();
    event.stopPropagation();
    if (terminalInputAllowed(tabId)) {
      clipboard.pasteFromEvent(event.clipboardData?.getData("text/plain") ?? "");
    }
  }

  function nativeCopy(event: ClipboardEvent) {
    if (!term?.hasSelection()) return;
    event.preventDefault();
    event.stopPropagation();
    void clipboard.copySelection();
  }

  function releaseClipboardKeys(event: KeyboardEvent) {
    suppressedPresses.delete(physicalKey(event));
    const key = event.key.toLowerCase();
    if (key === "v") clipboard.releasePasteShortcut();
    if (key === "c") copyKeyHeld = false;
  }

  function cancelOutside(event: Event) {
    if (!clipboard.hasPendingPaste() || !(event.target instanceof Element)) return;
    const target = event.target;
    if (host.contains(target)) return;
    const dialog = target.closest("[data-terminal-paste-dialog]");
    if (confirmation && dialog?.getAttribute("data-dialog-request") === confirmation.id) return;
    clipboard.cancelPaste();
  }

  function windowBlur() {
    clipboard.releasePasteShortcut();
    copyKeyHeld = false;
    clipboard.cancelSelection();
    clipboard.cancelPaste();
    dismissMenu();
  }

  term?.attachCustomKeyEventHandler((event) => {
    if (event.type === "keyup") return true;
    const press = physicalKey(event);
    const keydown = event.type === "keydown";
    if (keydown && !event.repeat) suppressedPresses.delete(press);
    if (suppressedPresses.has(press)) {
      event.preventDefault();
      return false;
    }
    const state = useAppStore.getState();
    if (!inContext(state) || state.terminalPasteRequest) return false;
    const key = event.key.toLowerCase();
    if (keydown && key === "c" && !event.repeat) copyKeyHeld = false;
    const plainCtrl = isTerminalCtrlKey(event);
    const continuingCopy = event.repeat && copyKeyHeld;
    const shortcut = terminalShortcut(event, term.hasSelection() || continuingCopy, {
      smart_ctrl_c: state.preferences.smart_ctrl_c || continuingCopy,
      ctrl_v_paste: state.preferences.ctrl_v_paste,
    });
    if (keydown && plainCtrl && !event.shiftKey && key === "v" && !state.preferences.ctrl_v_paste) {
      // Let xterm emit Ctrl+V's control byte, but cancel the WebView's paste gesture.
      event.preventDefault();
      clipboard.suppressNativePaste();
    }
    if (shortcut === "paste") {
      event.preventDefault();
      if (enabled("paste")) clipboard.pasteFromShortcut(event.repeat);
    } else if (shortcut === "copy") {
      event.preventDefault();
      copyKeyHeld = true;
      if (!event.repeat) {
        clipboard.cancelPaste();
        void clipboard.copySelection();
      }
    } else if (shortcut === "find") {
      event.preventDefault();
      if (!event.repeat) find(true);
    } else if (clipboard.hasPendingPaste()) {
      if (keydown && plainCtrl && !event.shiftKey && key === "c") {
        clipboard.cancelPaste();
        return true;
      }
      // Let the app and OS see their shortcuts without sending them to the PTY.
      if (keydown && ((plainCtrl && event.shiftKey && ["p", "b", "j", "m"].includes(key)) ||
          (event.altKey && key === "f4"))) return false;
      event.preventDefault();
      if (keydown) suppressedPresses.set(press, "paste");
      if (keydown && key === "escape" && !isComposingKey(event)) clipboard.cancelPaste();
    } else {
      return true;
    }
    return false;
  });

  const selection = term?.onSelectionChange(clipboard.selectionChanged);
  const unsubscribe = useAppStore.subscribe((state, previous) => {
    if (
      (inContext(previous) && !inContext(state)) || state.activeTabId !== previous.activeTabId ||
      state.secondaryTabId !== previous.secondaryTabId || state.splitMode !== previous.splitMode ||
      (state.tabs !== previous.tabs && getTab(state)?.status !== getTab(previous)?.status) ||
      (state.closingTabIds[tabId] && !previous.closingTabIds[tabId])
    ) {
      clipboard.cancelSelection();
      clipboard.discardAutomaticCopy();
      clipboard.releasePasteShortcut();
      clipboard.cancelPaste();
      dismissMenu();
    } else if (state.terminalPasteRequest ||
        state.preferences.right_click_paste !== previous.preferences.right_click_paste) {
      dismissMenu();
    }
    if (previous.preferences.copy_on_select && !state.preferences.copy_on_select) {
      clipboard.discardAutomaticCopy();
    }
  });

  host.addEventListener("mousedown", mouseDown, capture);
  host.addEventListener("contextmenu", contextMenu, capture);
  host.addEventListener("paste", nativePaste, capture);
  host.addEventListener("copy", nativeCopy, capture);
  window.addEventListener("mouseup", mouseUp);
  window.addEventListener("keydown", filterHeldMenuKey, capture);
  window.addEventListener("keypress", filterHeldMenuKey, capture);
  window.addEventListener("keyup", releaseClipboardKeys, capture);
  window.addEventListener("pointerdown", cancelOutside, capture);
  window.addEventListener("focusin", cancelOutside, capture);
  window.addEventListener("blur", windowBlur);
  return {
    canSendUserInput,
    dispose() {
      disposed = true;
      unsubscribe();
      selection?.dispose();
      clipboard.dispose();
      dismissMenu();
      host.removeEventListener("mousedown", mouseDown, capture);
      host.removeEventListener("contextmenu", contextMenu, capture);
      host.removeEventListener("paste", nativePaste, capture);
      host.removeEventListener("copy", nativeCopy, capture);
      window.removeEventListener("mouseup", mouseUp);
      window.removeEventListener("keydown", filterHeldMenuKey, capture);
      window.removeEventListener("keypress", filterHeldMenuKey, capture);
      window.removeEventListener("keyup", releaseClipboardKeys, capture);
      window.removeEventListener("pointerdown", cancelOutside, capture);
      window.removeEventListener("focusin", cancelOutside, capture);
      window.removeEventListener("blur", windowBlur);
    },
  };
}
