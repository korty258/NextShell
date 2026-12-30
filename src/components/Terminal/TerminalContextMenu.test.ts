import { Terminal } from "@xterm/xterm";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../lib/ipc";
import { useAppStore } from "../../store/useAppStore";
import { bindTerminalData } from "./bindTerminalData";
import { bindTerminalInteractions, terminalSessionConnected } from "./bindTerminalInteractions";
import { handleTerminalMenuKeyDown, type TerminalMenuAction, type TerminalMenuRequest } from "./TerminalContextMenu";

const windowEvents = new EventTarget();
const documentState = { activeElement: null as { closest: (selector: string) => object | null } | null };
const cleanups: (() => void)[] = [];
const clipboard = {
  readText: vi.fn(async () => "MENU_TEXT"),
  writeText: vi.fn(async (_text: string) => {}),
};

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ readText: () => clipboard.readText() }));

class MenuButton {
  constructor(readonly click: () => void) {}
  closest(selector: string) { return selector === "[data-terminal-menu]" ? this : null; }
}

interface TestKey {
  key: string;
  code: string;
  keyCode: number;
  location?: number;
}

const enter = { key: "Enter", code: "Enter", keyCode: 13 };
const numpadEnter = { ...enter, code: "NumpadEnter", location: 3 };
const space = { key: " ", code: "Space", keyCode: 32 };
const escape = { key: "Escape", code: "Escape", keyCode: 27 };
const letterC = { key: "c", code: "KeyC", keyCode: 67 };
const letterV = { key: "v", code: "KeyV", keyCode: 86 };

function keyboardEvent(key: TestKey, repeat = false, type = "keydown", modifiers: Partial<KeyboardEvent> = {}) {
  return Object.assign(new Event(type, { cancelable: true }), {
    ...key, repeat, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
    which: key.keyCode, charCode: key.keyCode, getModifierState: () => false,
    ...modifiers,
  }) as unknown as KeyboardEvent;
}

beforeEach(() => {
  vi.clearAllMocks();
  clipboard.readText.mockResolvedValue("MENU_TEXT");
  vi.stubGlobal("window", windowEvents);
  vi.stubGlobal("document", documentState);
  vi.stubGlobal("HTMLButtonElement", MenuButton);
  vi.stubGlobal("navigator", { clipboard: { writeText: clipboard.writeText } });
  documentState.activeElement = null;
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    vaultStatus: { locked: false, master_password_enabled: false },
    activeTabId: "A",
    monitorOpen: false,
    tabs: ["A", "B"].map((id) => ({
      id, title: id, subtitle: "synthetic", status: "connected", protocol: "local", cols: 80, rows: 24,
    })),
  });
});

afterEach(() => {
  for (const key of [enter, numpadEnter, space, escape, letterC, letterV]) {
    windowEvents.dispatchEvent(keyboardEvent(key, false, "keyup"));
  }
  for (const dispose of cleanups.splice(0)) dispose();
  vi.unstubAllGlobals();
});

function bindRealTerminal(tabId: string) {
  const host = Object.assign(new EventTarget(), { isConnected: true, contains: () => false });
  const term = new Terminal({ cols: 80, rows: 24 });
  // Supply the small UI collaborators needed by xterm 5.5's real browser key
  // handlers. The keyboard evaluator, custom handler, paste and data path are real.
  const browser = (term as unknown as { _core: {
    _keyDown: (event: KeyboardEvent) => void;
    _keyPress: (event: KeyboardEvent) => void;
    _compositionHelper: { keydown: () => boolean };
    textarea: { value: string; focus: () => void };
    updateCursorStyle: () => void;
  } })._core;
  const focus = vi.fn(() => { documentState.activeElement = { closest: () => null }; });
  browser._compositionHelper = { keydown: () => true };
  browser.textarea = { value: "", focus };
  browser.updateCursorStyle = () => {};
  const hasSelection = vi.spyOn(term, "hasSelection").mockReturnValue(true);
  const getSelection = vi.spyOn(term, "getSelection").mockReturnValue("SELECTED");
  const clear = vi.spyOn(term, "clear").mockImplementation(() => {});
  const sent: string[] = [];
  let menu: TerminalMenuRequest | null = null;
  const data = bindTerminalData(term, {
    canWrite: () => terminalSessionConnected(tabId),
    canSendUserInput: () => interactions.canSendUserInput(),
    write: async (text) => { sent.push(text); },
  });
  const interactions = bindTerminalInteractions(
    host as unknown as HTMLDivElement, term, tabId,
    (update) => { menu = typeof update === "function" ? update(menu) : update; },
    () => {}, data.paste,
  );
  cleanups.push(() => { interactions.dispose(); data.dispose(); term.dispose(); });

  return {
    sent, focus, clear, ...interactions,
    select(text: string) {
      hasSelection.mockReturnValue(text !== "");
      getSelection.mockReturnValue(text);
    },
    enableBracketedPaste: () => new Promise<void>((resolve) => term.write("\u001b[?2004h", resolve)),
    rightClick() {
      host.dispatchEvent(new Event("contextmenu", { cancelable: true }));
    },
    nativePaste(text?: string) {
      return host.dispatchEvent(Object.assign(new Event("paste", { cancelable: true }), {
        clipboardData: text === undefined ? null : { getData: () => text },
      }));
    },
    activateMenu(action: TerminalMenuAction, key: TestKey) {
      host.dispatchEvent(new Event("contextmenu", { cancelable: true }));
      expect(menu).not.toBeNull();
      const request = menu!;
      const button = new MenuButton(() => request.run(action));
      documentState.activeElement = button;
      const nativeEvent = keyboardEvent(key);
      handleTerminalMenuKeyDown({
        key: key.key, target: button, nativeEvent, repeat: false,
        preventDefault: () => nativeEvent.preventDefault(), stopPropagation: () => nativeEvent.stopPropagation(),
      } as unknown as ReactKeyboardEvent<HTMLDivElement>, request);
      expect(nativeEvent.defaultPrevented).toBe(true);
      expect(menu).toBeNull();
      expect(focus).toHaveBeenCalledTimes(1);
    },
    press(key: TestKey, repeat = false, modifiers: Partial<KeyboardEvent> = {}) {
      const event = keyboardEvent(key, repeat, "keydown", modifiers);
      browser._keyDown(event);
      if (!event.defaultPrevented && key.key === " ") browser._keyPress(keyboardEvent(key, repeat, "keypress"));
      return event;
    },
  };
}

describe("menu press lifecycle with the installed xterm browser keyboard path", () => {
  it.each([
    ["paste", enter, "MENU_TEXT"],
    ["copy-paste", numpadEnter, "SELECTED"],
  ] as const)("suppresses the held %s activation after paste and restores a fresh Enter", async (action, key, text) => {
    const session = bindRealTerminal("A");
    session.activateMenu(action, key);
    await vi.waitFor(() => expect(session.canSendUserInput()).toBe(true));
    expect(session.sent).toEqual([text]);
    expect(session.press(key, true).defaultPrevented).toBe(true);
    expect(session.sent).toEqual([text]);
    windowEvents.dispatchEvent(keyboardEvent(key, false, "keyup"));
    expect(windowEvents.dispatchEvent(keyboardEvent(key, true))).toBe(true);
    session.press(key);
    await vi.waitFor(() => expect(session.sent).toEqual([text, "\r"]));
  });

  it.each([
    [space, "clear", " "],
    [escape, "paste", "\u001b"],
  ] as const)("protects menu Space and Escape even when the menu produces no terminal input", async (key, action, freshOutput) => {
    const session = bindRealTerminal("A");
    session.activateMenu(action, key);
    expect(session.clear).toHaveBeenCalledTimes(action === "clear" ? 1 : 0);
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(session.press(key, true).defaultPrevented).toBe(true);
    expect(session.sent).toEqual([]);
    // The browser may lose keyup during a focus change. A new physical press recovers.
    session.press(key);
    await vi.waitFor(() => expect(session.sent).toEqual([freshOutput]));
  });

  it("retains ownership on window blur and tab change, including the window path to another control", async () => {
    const a = bindRealTerminal("A");
    const b = bindRealTerminal("B");
    a.activateMenu("paste", enter);
    await vi.waitFor(() => expect(a.canSendUserInput()).toBe(true));
    windowEvents.dispatchEvent(new Event("blur"));
    useAppStore.setState({ activeTabId: "B" });
    const bubbledToControl = vi.fn();
    windowEvents.addEventListener("keydown", bubbledToControl, { once: true });
    try {
      expect(windowEvents.dispatchEvent(keyboardEvent(enter, true))).toBe(false);
      expect(bubbledToControl).not.toHaveBeenCalled();
    } finally {
      windowEvents.removeEventListener("keydown", bubbledToControl);
    }
    expect(b.press(enter, true).defaultPrevented).toBe(true);
    expect(b.sent).toEqual([]);
    b.press(enter);
    expect(a.sent).toEqual(["MENU_TEXT"]);
    await vi.waitFor(() => expect(b.sent).toEqual(["\r"]));
  });

  it("keeps a held menu Space out of a multiline confirmation and out of xterm after approval", async () => {
    clipboard.readText.mockResolvedValueOnce("MULTI\n");
    const session = bindRealTerminal("A");
    session.activateMenu("paste", space);
    await vi.waitFor(() => expect(useAppStore.getState().terminalPasteRequest?.preview).toBe("MULTI\n"));
    expect(windowEvents.dispatchEvent(keyboardEvent(space, true))).toBe(false);
    expect(session.sent).toEqual([]);
    useAppStore.getState().terminalPasteRequest?.confirm();
    await vi.waitFor(() => expect(session.canSendUserInput()).toBe(true));
    expect(session.press(space, true).defaultPrevented).toBe(true);
    expect(session.sent).toEqual(["MULTI\r"]);
  });
});

describe("native clipboard plugin through real xterm and ordered output", () => {
  it.each(["Ctrl+V", "Ctrl+Shift+V", "menu", "quick right-click"] as const)(
    "reads and pastes the exact text once via %s", async (entry) => {
      const session = bindRealTerminal("A");
      const text = "  中文 \t🚀 C:\\synthetic dir\\test.txt  ";
      clipboard.readText.mockResolvedValueOnce(text);
      if (entry === "menu") session.activateMenu("paste", enter);
      else if (entry === "quick right-click") {
        useAppStore.setState((app) => ({ preferences: { ...app.preferences, right_click_paste: true } }));
        session.rightClick();
      } else {
        session.press(letterV, false, { ctrlKey: true, shiftKey: entry === "Ctrl+Shift+V" });
        expect(session.nativePaste("duplicate native payload")).toBe(false);
        session.press(letterV, true, { ctrlKey: true, shiftKey: entry === "Ctrl+Shift+V" });
      }
      await vi.waitFor(() => expect(session.canSendUserInput()).toBe(true));
      expect(clipboard.readText).toHaveBeenCalledTimes(1);
      expect(session.sent).toEqual([text]);
    },
  );

  it("uses a standalone WebView paste snapshot without reading the clipboard plugin", async () => {
    const session = bindRealTerminal("A");
    expect(session.nativePaste("snapshot only")).toBe(false);
    await vi.waitFor(() => expect(session.sent).toEqual(["snapshot only"]));
    expect(clipboard.readText).not.toHaveBeenCalled();
  });

  it.each([undefined, ""])("ignores a native event without a text snapshot (%j)", (text) => {
    const session = bindRealTerminal("A");
    expect(session.nativePaste(text)).toBe(false);
    expect(clipboard.readText).not.toHaveBeenCalled();
    expect(session.sent).toEqual([]);
    expect(session.canSendUserInput()).toBe(true);
  });

  it.each(["empty", "error"] as const)("unlocks input after a plugin %s result without leaking text or writing", async (outcome) => {
    const session = bindRealTerminal("A");
    if (outcome === "empty") clipboard.readText.mockResolvedValueOnce("");
    else clipboard.readText.mockRejectedValueOnce(new Error("private synthetic detail"));
    session.press(letterV, false, { ctrlKey: true });
    await vi.waitFor(() => expect(session.canSendUserInput()).toBe(true));
    expect(clipboard.readText).toHaveBeenCalledTimes(1);
    expect(session.sent).toEqual([]);
    expect(useAppStore.getState().toast?.text).toBe(outcome === "error" ? "粘贴失败，无法读取系统剪贴板。" : undefined);
    session.press(enter);
    await vi.waitFor(() => expect(session.sent).toEqual(["\r"]));
  });

  it("times out an unfinished plugin read and sends only the next independent input", async () => {
    vi.useFakeTimers();
    try {
      const session = bindRealTerminal("A");
      let finish!: (text: string) => void;
      clipboard.readText.mockReturnValueOnce(new Promise((done) => { finish = done; }));
      session.press(letterV, false, { ctrlKey: true });
      expect(session.press(enter).defaultPrevented).toBe(true);
      expect(session.sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(session.canSendUserInput()).toBe(true);
      expect(useAppStore.getState().toast?.text).toBe("粘贴等待超时，请检查终端后重试。");
      finish("stale clipboard text");
      await vi.advanceTimersByTimeAsync(0);
      expect(session.sent).toEqual([]);
      session.press(enter);
      await vi.advanceTimersByTimeAsync(0);
      expect(session.sent).toEqual(["\r"]);
      expect(clipboard.readText).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads multiline text once, requires confirmation, and sends only the approved original bytes", async () => {
    const session = bindRealTerminal("A");
    await session.enableBracketedPaste();
    clipboard.readText.mockResolvedValueOnce("first\r\nsecond\n");
    session.press(letterV, false, { ctrlKey: true });
    await vi.waitFor(() => expect(useAppStore.getState().terminalPasteRequest?.preview).toBe("first\r\nsecond\n"));
    const request = useAppStore.getState().terminalPasteRequest!;
    expect(session.sent).toEqual([]);
    request.confirm();
    request.confirm();
    await vi.waitFor(() => expect(session.canSendUserInput()).toBe(true));
    expect(session.sent).toEqual(["\u001b[200~first\rsecond\r\u001b[201~"]);
    expect(clipboard.readText).toHaveBeenCalledTimes(1);
  });

  it("does not read the clipboard for selection, opening the menu, or ordinary keyboard input", async () => {
    const session = bindRealTerminal("A");
    session.select("selection");
    session.rightClick();
    session.press(enter);
    await vi.waitFor(() => expect(session.sent).toEqual(["\r"]));
    expect(clipboard.readText).not.toHaveBeenCalled();
  });
});

describe("terminal preferences through the installed xterm browser keyboard path", () => {
  it("sends exactly one native Ctrl+C with a selection when smart copy is disabled", async () => {
    const session = bindRealTerminal("A");
    useAppStore.setState((s) => ({ preferences: { ...s.preferences, smart_ctrl_c: false } }));
    expect(session.press(letterC, false, { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(session.sent).toEqual(["\x03"]);
    expect(clipboard.writeText).not.toHaveBeenCalled();
    windowEvents.dispatchEvent(keyboardEvent(letterC, false, "keyup"));
    session.press(letterC, false, { ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith("SELECTED"));
    expect(session.sent).toEqual(["\x03"]);
  });

  it("copies a selection by default and sends xterm's native Ctrl+C without one", async () => {
    const session = bindRealTerminal("A");
    session.press(letterC, false, { ctrlKey: true });
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith("SELECTED"));
    expect(session.sent).toEqual([]);
    windowEvents.dispatchEvent(keyboardEvent(letterC, false, "keyup"));
    session.select("");
    session.press(letterC, false, { ctrlKey: true });
    expect(session.sent).toEqual(["\x03"]);
  });

  it("lets native Ctrl+C interrupt pending paste exactly once with smart copy disabled", async () => {
    const session = bindRealTerminal("A");
    let finishRead!: (text: string) => void;
    clipboard.readText.mockReturnValueOnce(new Promise<string>((resolve) => { finishRead = resolve; }));
    useAppStore.setState((s) => ({ preferences: { ...s.preferences, smart_ctrl_c: false } }));
    session.press(letterV, false, { ctrlKey: true });
    expect(session.canSendUserInput()).toBe(false);
    session.press(letterC, false, { ctrlKey: true });
    expect(session.sent).toEqual(["\x03"]);
    expect(clipboard.writeText).not.toHaveBeenCalled();
    finishRead("must not paste");
    await Promise.resolve();
    expect(session.canSendUserInput()).toBe(true);
    expect(session.sent).toEqual(["\x03"]);
  });

  it("sends native Ctrl+V without WebView clipboard dispatch and keeps the compatible shortcuts", async () => {
    const session = bindRealTerminal("A");
    useAppStore.setState((s) => ({ preferences: { ...s.preferences, ctrl_v_paste: false, right_click_paste: true } }));
    expect(session.press(letterV, false, { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(session.sent).toEqual(["\x16"]);
    expect(session.nativePaste("UNWANTED WEBVIEW DUPLICATE")).toBe(false);
    expect(session.sent).toEqual(["\x16"]);
    expect(clipboard.readText).not.toHaveBeenCalled();
    windowEvents.dispatchEvent(keyboardEvent(letterV, false, "keyup"));

    session.nativePaste("INDEPENDENT");
    await vi.waitFor(() => expect(session.sent).toEqual(["\x16", "INDEPENDENT"]));
    session.press(letterV, false, { ctrlKey: true, shiftKey: true });
    await vi.waitFor(() => expect(session.sent).toEqual(["\x16", "INDEPENDENT", "MENU_TEXT"]));
    await vi.waitFor(() => expect(session.canSendUserInput()).toBe(true));
    session.rightClick();
    await vi.waitFor(() => expect(session.sent).toEqual(["\x16", "INDEPENDENT", "MENU_TEXT", "MENU_TEXT"]));
    expect(clipboard.readText).toHaveBeenCalledTimes(2);
  });

  it("opens the terminal behavior settings page directly from the terminal menu", () => {
    const session = bindRealTerminal("A");
    session.activateMenu("settings", enter);
    expect(useAppStore.getState().settingsModalOpen).toBe(true);
    expect(useAppStore.getState().settingsPage).toBe("terminal");
    useAppStore.getState().setSettingsModalOpen(false);
    useAppStore.getState().setSettingsModalOpen(true);
    expect(useAppStore.getState().settingsPage).toBe("appearance");
  });

  it("keeps installed xterm bracketed paste when multiline confirmation is disabled live", async () => {
    const session = bindRealTerminal("A");
    await session.enableBracketedPaste();
    useAppStore.setState((s) => ({ preferences: { ...s.preferences, confirm_multiline_paste: false } }));
    session.nativePaste("  first\r\n\tsecond \n");
    await vi.waitFor(() => expect(session.sent).toEqual(["\u001b[200~  first\r\tsecond \r\u001b[201~"]));
    expect(useAppStore.getState().terminalPasteRequest).toBeNull();
  });

  it("F01-V07 keeps real xterm multiline paste protected until a disable is persisted", async () => {
    const session = bindRealTerminal("A");
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const save = vi.spyOn(api, "savePreferences").mockImplementation(async (preferences) => {
      await gate;
      return preferences;
    });
    const actions = useAppStore.getState();
    actions.setSettingsModalOpen(true, "terminal");
    actions.requestDisableMultilinePaste();
    const disabling = actions.resolveDisableMultilinePaste(useAppStore.getState().disableMultilinePasteRequest!, true);
    try {
      actions.setSettingsModalOpen(false);
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
      expect(useAppStore.getState().multilinePastePreferenceSaving).toBe(true);
      session.nativePaste("pending\r\nchange");
      const request = useAppStore.getState().terminalPasteRequest;
      expect(request?.preview).toBe("pending\r\nchange");
      expect(session.sent).toEqual([]);

      finish();
      await disabling;
      expect(useAppStore.getState().preferences.confirm_multiline_paste).toBe(false);
      expect(useAppStore.getState().terminalPasteRequest).toBe(request);
      expect(session.sent).toEqual([]);
      request?.cancel();
      session.nativePaste("approved setting\nnext line");
      await vi.waitFor(() => expect(session.sent).toEqual(["approved setting\rnext line"]));
    } finally {
      finish();
      await disabling;
      save.mockRestore();
    }
  });
});
