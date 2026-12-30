import type { Terminal } from "@xterm/xterm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../lib/ipc";
import { useAppStore } from "../../store/useAppStore";
import type { TerminalTab } from "../../types";
import { bindTerminalInteractions, terminalInputAllowed } from "./bindTerminalInteractions";
import type { TerminalMenuRequest } from "./TerminalContextMenu";
import { TerminalPasteConfirmModal } from "./TerminalPasteConfirmModal";

vi.mock("../../lib/ipc", () => ({
  api: {
    terminalWrite: vi.fn(),
    terminalClose: vi.fn(),
    openLocalTerminal: vi.fn(),
    savePreferences: vi.fn(),
  },
}));

vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({ readText: () => readText() }));

function tab(id: string, protocol: TerminalTab["protocol"] = "local"): TerminalTab {
  return { id, title: `会话 ${id}`, subtitle: "测试", protocol, status: "connected", cols: 80, rows: 24 };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const cleanups: (() => void)[] = [];
const readText = vi.fn<() => Promise<string>>();
const writeText = vi.fn<(text: string) => Promise<void>>();
const windowEvents = new EventTarget();
let menu: TerminalMenuRequest | null = null;

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("window", windowEvents);
  vi.stubGlobal("document", { activeElement: null });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    tabs: [tab("A"), tab("B", "ssh")],
    activeTabId: "A",
    monitorOpen: false,
    vaultStatus: { locked: false, master_password_enabled: false },
  });
  menu = null;
  readText.mockResolvedValue(" 合成剪贴板 🚀 ");
  writeText.mockResolvedValue(undefined);
  vi.mocked(api.terminalClose).mockResolvedValue(undefined);
  vi.mocked(api.savePreferences).mockImplementation(async (prefs) => prefs);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
});

function bind(tabId: string) {
  const host = Object.assign(new EventTarget(), { isConnected: true, contains: () => false });
  const selection = vi.fn(() => "已选文本");
  let keyHandler!: (event: KeyboardEvent) => boolean;
  const selectionListeners = new Set<() => void>();
  const term = {
    getSelection: selection,
    hasSelection: () => selection() !== "",
    focus: vi.fn(),
    clear: vi.fn(),
    paste: vi.fn(),
    selectAll: vi.fn(),
    attachCustomKeyEventHandler: (handler: typeof keyHandler) => { keyHandler = handler; },
    onSelectionChange: (listener: () => void) => {
      selectionListeners.add(listener);
      return { dispose: () => selectionListeners.delete(listener) };
    },
  };
  const find = vi.fn();
  const interactions = bindTerminalInteractions(
    host as unknown as HTMLDivElement, term as unknown as Terminal, tabId,
    (update) => { menu = typeof update === "function" ? update(menu) : update; }, find,
  );
  cleanups.push(interactions.dispose);
  return {
    term,
    find,
    ...interactions,
    startSelection() {
      host.dispatchEvent(Object.assign(new Event("mousedown"), { button: 0 }));
    },
    selectionChanged() {
      selectionListeners.forEach((listener) => listener());
    },
    finishSelection(text: string) {
      selection.mockReturnValue(text);
      // Model xterm's document mouseup callback before window's bubble callback.
      selectionListeners.forEach((listener) => listener());
      windowEvents.dispatchEvent(Object.assign(new Event("mouseup"), { button: 0 }));
    },
    keydown(key: string, overrides: Partial<KeyboardEvent> = {}) {
      const event = Object.assign(new Event("keydown", { cancelable: true }), {
        key, ctrlKey: true, getModifierState: () => false, ...overrides,
      }) as unknown as KeyboardEvent;
      return { allowed: keyHandler(event), prevented: event.defaultPrevented };
    },
    nativePaste(text: string) {
      const event = Object.assign(new Event("paste", { cancelable: true }), {
        clipboardData: { getData: () => text },
      });
      return host.dispatchEvent(event);
    },
    rightClick() {
      const event = Object.assign(new Event("contextmenu", { cancelable: true }), { clientX: 20, clientY: 30 });
      return host.dispatchEvent(event);
    },
  };
}

describe("terminal-bound clipboard events", () => {
  it("protects early Enter and discards stale reads across tabs with multiline confirmation disabled", async () => {
    useAppStore.setState((s) => ({ preferences: { ...s.preferences, confirm_multiline_paste: false } }));
    const first = bind("A");
    const second = bind("B");
    const delayed = deferred<string>();
    readText.mockReturnValueOnce(delayed.promise);
    first.keydown("v");
    expect(first.keydown("Enter", { ctrlKey: false, code: "Enter" })).toEqual({ allowed: false, prevented: true });
    expect(first.term.paste).not.toHaveBeenCalled();
    useAppStore.setState({ activeTabId: "B" });
    delayed.resolve("STALE\n");
    await delayed.promise;
    expect(first.term.paste).not.toHaveBeenCalled();
    expect(second.term.paste).not.toHaveBeenCalled();
    expect(useAppStore.getState().terminalPasteRequest).toBeNull();
    expect(second.keydown("Enter", { ctrlKey: false, code: "Enter" }).allowed).toBe(true);
  });

  it.each(["shortcut", "quick", "menu"] as const)(
    "uses the completed selection for immediate %s paste, even before clipboard write resolves",
    async (entry) => {
      const session = bind("A");
      let systemClipboard = "OLD";
      const write = deferred<void>();
      writeText.mockImplementationOnce(async (text) => {
        await write.promise;
        systemClipboard = text;
      });
      readText.mockImplementation(async () => systemClipboard);
      if (entry === "quick") await useAppStore.getState().updatePreferences({ right_click_paste: true });
      session.startSelection();
      session.selectionChanged();
      expect(writeText).not.toHaveBeenCalled();
      session.finishSelection("NEW");
      expect(writeText).toHaveBeenCalledExactlyOnceWith("NEW");

      if (entry === "shortcut") session.keydown("v");
      else session.rightClick();
      if (entry === "menu") menu?.run("paste");
      expect(readText).not.toHaveBeenCalled();
      expect(session.term.paste).not.toHaveBeenCalled();
      write.resolve(undefined);
      await vi.waitFor(() => expect(session.term.paste).toHaveBeenCalledExactlyOnceWith("NEW"));
      expect(readText).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a completed auto-copy on window blur and drops obsolete queued work on A → B → A", async () => {
    const a = bind("A");
    const b = bind("B");
    const write = deferred<void>();
    const written: string[] = [];
    writeText.mockImplementation(async (text) => { written.push(text); });
    writeText.mockImplementationOnce(async (text) => { await write.promise; written.push(text); });
    a.startSelection();
    a.finishSelection("first");
    windowEvents.dispatchEvent(new Event("blur"));
    a.startSelection();
    a.finishSelection("obsolete");
    useAppStore.getState().setActiveTab("B");
    b.term.getSelection.mockReturnValue("second");
    b.keydown("c");
    useAppStore.getState().setActiveTab("A");
    // A later explicit copy owns the clipboard, even if an earlier browser write was stalled.
    a.term.getSelection.mockReturnValue("last");
    a.keydown("c");
    expect(writeText).toHaveBeenCalledExactlyOnceWith("first");
    write.resolve(undefined);
    await vi.waitFor(() => expect(written).toEqual(["first", "last"]));
    expect(writeText.mock.calls).toEqual([["first"], ["last"]]);
  });

  it("invalidates a deferred auto-copy on A → B → A even without a replacement copy", async () => {
    const a = bind("A");
    const write = deferred<void>();
    writeText.mockReturnValueOnce(write.promise);
    a.term.getSelection.mockReturnValue("explicit clipboard content");
    a.keydown("c");
    a.startSelection();
    a.finishSelection("obsolete auto-copy");
    useAppStore.getState().setActiveTab("B");
    useAppStore.getState().setActiveTab("A");
    write.resolve(undefined);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(writeText).toHaveBeenCalledExactlyOnceWith("explicit clipboard content");
  });

  it("swallows early input and held Enter until a fresh press after reading and sending paste", async () => {
    const session = bind("A");
    const read = deferred<string>();
    const sent = deferred<void>();
    readText.mockReturnValueOnce(read.promise);
    session.term.paste.mockReturnValueOnce(sent.promise);
    session.keydown("v");
    const enter = { ctrlKey: false, code: "Enter" };
    expect(session.keydown("Enter", enter)).toEqual({ allowed: false, prevented: true });
    expect(session.keydown("a", { ctrlKey: false })).toEqual({ allowed: false, prevented: true });
    expect(session.keydown("P", { shiftKey: true })).toEqual({ allowed: false, prevented: false });
    expect(session.keydown("v", { repeat: true }).allowed).toBe(false);
    expect(session.keydown("v").allowed).toBe(false);
    expect(readText).toHaveBeenCalledTimes(1);
    read.resolve("paste first");
    await vi.waitFor(() => expect(session.term.paste).toHaveBeenCalledExactlyOnceWith("paste first"));
    expect(session.canSendUserInput()).toBe(false);
    expect(session.keydown("Enter", { ...enter, repeat: true }).allowed).toBe(false);
    sent.resolve(undefined);
    await vi.waitFor(() => expect(session.canSendUserInput()).toBe(true));
    expect(session.keydown("Enter", { ...enter, repeat: true }).allowed).toBe(false);
    expect(session.keydown("Enter", enter)).toEqual({ allowed: true, prevented: false });
  });

  it("a held Enter cannot approve the multiline request after a delayed read", async () => {
    const session = bind("A");
    const read = deferred<string>();
    readText.mockReturnValueOnce(read.promise);
    session.keydown("v");
    const enter = { ctrlKey: false, code: "Enter" };
    expect(session.keydown("Enter", enter).allowed).toBe(false);
    read.resolve("command\n");
    await vi.waitFor(() => expect(useAppStore.getState().terminalPasteRequest).not.toBeNull());
    expect(session.keydown("Enter", { ...enter, repeat: true }).allowed).toBe(false);
    expect(session.term.paste).not.toHaveBeenCalled();
    useAppStore.getState().terminalPasteRequest?.cancel();
    expect(session.keydown("Enter", { ...enter, repeat: true }).allowed).toBe(false);
    expect(session.keydown("Enter", enter).allowed).toBe(true);
  });

  it("dispatches a confirmed multiline paste once even while the write is in flight", async () => {
    const session = bind("A");
    const sent = deferred<void>();
    session.term.paste.mockReturnValueOnce(sent.promise);
    session.nativePaste("approved\r\n");
    const request = useAppStore.getState().terminalPasteRequest!;
    request.confirm();
    request.confirm();
    request.cancel();
    expect(useAppStore.getState().terminalPasteRequest).toBeNull();
    expect(session.term.paste).toHaveBeenCalledExactlyOnceWith("approved\r\n");
    expect(session.canSendUserInput()).toBe(false);
    sent.resolve(undefined);
    await vi.waitFor(() => expect(session.canSendUserInput()).toBe(true));
  });

  it.each(["read failure", "Escape", "interrupt", "switch", "destroy"] as const)(
    "releases pending input protection on %s without replaying previously pressed Enter",
    async (exit) => {
      const a = bind("A");
      const b = bind("B");
      a.term.getSelection.mockReturnValue("");
      const read = deferred<string>();
      readText.mockReturnValueOnce(exit === "read failure"
        ? read.promise.then(() => { throw new Error("synthetic read failure"); })
        : read.promise);
      a.keydown("v");
      const enter = { ctrlKey: false, code: "Enter" };
      expect(a.keydown("Enter", enter).allowed).toBe(false);
      if (exit === "Escape") expect(a.keydown("Escape", { ctrlKey: false }).allowed).toBe(false);
      if (exit === "interrupt") expect(a.keydown("c")).toEqual({ allowed: true, prevented: false });
      if (exit === "switch") useAppStore.getState().setActiveTab("B");
      if (exit === "destroy") a.dispose();
      read.resolve("stale");
      const current = exit === "switch" ? b : exit === "destroy" ? bind("A") : a;
      await vi.waitFor(() => expect(current.canSendUserInput()).toBe(true));
      expect(current.keydown("Enter", { ...enter, repeat: true }).allowed).toBe(false);
      expect(current.keydown("Enter", enter).allowed).toBe(true);
      expect(a.term.paste).not.toHaveBeenCalled();
      expect(b.term.paste).not.toHaveBeenCalled();
    },
  );

  it("leaves Ctrl+C to xterm when unselected and consumes a selected Ctrl+C without altering Unicode", () => {
    const session = bind("A");
    session.term.getSelection.mockReturnValue("配置 📋\n");
    expect(session.keydown("c")).toEqual({ allowed: false, prevented: true });
    expect(writeText).toHaveBeenCalledExactlyOnceWith("配置 📋\n");
    windowEvents.dispatchEvent(Object.assign(new Event("keyup"), { key: "c" }));
    session.term.getSelection.mockReturnValue("");
    expect(session.keydown("c")).toEqual({ allowed: true, prevented: false });
  });

  it("routes Ctrl+V through xterm once and suppresses the companion native paste", async () => {
    const session = bind("A");
    expect(session.keydown("v")).toEqual({ allowed: false, prevented: true });
    await vi.waitFor(() => expect(session.term.paste).toHaveBeenCalledTimes(1));
    expect(session.nativePaste("duplicate payload")).toBe(false);
    expect(session.term.paste).toHaveBeenCalledExactlyOnceWith(" 合成剪贴板 🚀 ");
    windowEvents.dispatchEvent(Object.assign(new Event("keyup"), { key: "v" }));
    expect(session.nativePaste("另一次")).toBe(false);
    expect(session.term.paste.mock.calls).toEqual([[" 合成剪贴板 🚀 "], ["另一次"]]);
    expect(api.terminalWrite).not.toHaveBeenCalled();
  });

  it("discards a read from A after switching to B and back to A", async () => {
    const a = bind("A");
    const b = bind("B");
    const read = deferred<string>();
    readText.mockReturnValueOnce(read.promise);
    a.keydown("v");
    useAppStore.getState().setActiveTab("B");
    useAppStore.getState().setActiveTab("A");
    read.resolve("stale content");
    await read.promise;
    expect(a.term.paste).not.toHaveBeenCalled();
    expect(b.term.paste).not.toHaveBeenCalled();
    expect(useAppStore.getState().terminalPasteRequest).toBeNull();
  });

  it("drops a pending paste when focus moves to a non-terminal control", async () => {
    class OtherControl {
      closest() { return null; }
    }
    vi.stubGlobal("Element", OtherControl);
    const a = bind("A");
    const read = deferred<string>();
    readText.mockReturnValueOnce(read.promise);
    a.keydown("v");
    const focus = new Event("focusin");
    Object.defineProperty(focus, "target", { value: new OtherControl() });
    windowEvents.dispatchEvent(focus);
    read.resolve("lost context");
    await read.promise;
    expect(a.term.paste).not.toHaveBeenCalled();
  });

  it("cancels at the start of protected close IPC, while the connected tab still exists", async () => {
    const a = bind("A");
    const read = deferred<string>();
    const close = deferred<void>();
    readText.mockReturnValueOnce(read.promise);
    vi.mocked(api.terminalClose).mockReturnValueOnce(close.promise);
    a.keydown("v");
    const closing = useAppStore.getState().closeTab("A");
    expect(useAppStore.getState().tabs[0].status).toBe("connected");
    expect(terminalInputAllowed("A")).toBe(false);
    read.resolve("do not send while closing\n");
    await read.promise;
    expect(a.term.paste).not.toHaveBeenCalled();
    expect(useAppStore.getState().terminalPasteRequest).toBeNull();
    close.resolve(undefined);
    await closing;
    expect(useAppStore.getState().tabs.map(({ id }) => id)).toEqual(["B"]);
    expect(useAppStore.getState().closingTabIds).toEqual({});
  });

  it("cannot confirm into a reconnected session or deliver into a replaced terminal instance", async () => {
    const old = bind("A");
    old.nativePaste("old\n");
    const request = useAppStore.getState().terminalPasteRequest!;
    expect(request.title).toBe("会话 A");
    vi.mocked(api.openLocalTerminal).mockResolvedValueOnce({ tab_id: "A-new", protocol: "local" });
    await useAppStore.getState().reconnectTab("A");
    const reconnected = bind("A-new");
    expect(useAppStore.getState().activeTabId).toBe("A-new");
    expect(useAppStore.getState().terminalPasteRequest).toBeNull();
    request.confirm();
    expect(old.term.paste).not.toHaveBeenCalled();
    expect(reconnected.term.paste).not.toHaveBeenCalled();

    const read = deferred<string>();
    readText.mockReturnValueOnce(read.promise);
    reconnected.keydown("v");
    reconnected.dispose();
    const replacement = bind("A-new");
    read.resolve("old instance");
    await read.promise;
    expect(reconnected.term.paste).not.toHaveBeenCalled();
    expect(replacement.term.paste).not.toHaveBeenCalled();
  });

  it("discards an unfinished native read across the protected reconnect IPC", async () => {
    const old = bind("A");
    const read = deferred<string>();
    const close = deferred<void>();
    readText.mockReturnValueOnce(read.promise);
    vi.mocked(api.terminalClose).mockReturnValueOnce(close.promise);
    vi.mocked(api.openLocalTerminal).mockResolvedValueOnce({ tab_id: "A-new", protocol: "local" });
    old.keydown("v");
    expect(readText).toHaveBeenCalledTimes(1);
    const reconnecting = useAppStore.getState().reconnectTab("A");
    close.resolve(undefined);
    await reconnecting;
    const current = bind("A-new");
    current.keydown("v");
    await vi.waitFor(() => expect(current.term.paste).toHaveBeenCalledExactlyOnceWith(" 合成剪贴板 🚀 "));
    read.resolve("STALE\n");
    await read.promise;
    expect(old.term.paste).not.toHaveBeenCalled();
    expect(current.term.paste).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().terminalPasteRequest).toBeNull();
  });

  it.each([
    { settingsModalOpen: true }, { sessionModalOpen: true }, { transferModalOpen: true },
    { commandPaletteOpen: true }, { netToolboxOpen: true },
  ])("blocks pending and new terminal input behind a workspace overlay (%j)", async (overlay) => {
    const a = bind("A");
    const read = deferred<string>();
    readText.mockReturnValueOnce(read.promise);
    a.keydown("v");
    useAppStore.setState(overlay);
    read.resolve("stale content");
    await read.promise;
    a.nativePaste("background payload");
    expect(a.keydown("v").allowed).toBe(false);
    expect(a.term.paste).not.toHaveBeenCalled();
    expect(readText).toHaveBeenCalledTimes(1);
    expect(terminalInputAllowed("A")).toBe(false);
  });

  it("binds the split-pane menu to the clicked session and changes the preference without rebinding", async () => {
    const a = bind("A");
    const b = bind("B");
    useAppStore.getState().setSplitMode("vertical");
    expect(a.rightClick()).toBe(false);
    const firstMenu = menu;
    expect(firstMenu).not.toBeNull();
    b.term.getSelection.mockReturnValue("");
    expect(b.rightClick()).toBe(false);
    expect(menu).not.toBe(firstMenu);
    expect(menu?.isEnabled("copy")).toBe(false);
    expect(menu?.isEnabled("copy-paste")).toBe(false);
    menu?.run("clear");
    expect(b.term.clear).toHaveBeenCalledTimes(1);
    expect(a.term.clear).not.toHaveBeenCalled();
    expect(api.terminalWrite).not.toHaveBeenCalled();

    await useAppStore.getState().updatePreferences({ right_click_paste: true });
    b.rightClick();
    await vi.waitFor(() => expect(b.term.paste).toHaveBeenCalledExactlyOnceWith(" 合成剪贴板 🚀 "));
    expect(a.term.paste).not.toHaveBeenCalled();
    expect(useAppStore.getState().activeTabId).toBe("A");
    expect(menu).toBeNull();
  });

  it.each([
    ["disconnect", "close-terminal"],
    ["reconnect", "reconnect-terminal"],
  ] as const)("passes the %s menu action through the dirty editor guard", (action, guardAction) => {
    const b = bind("B");
    useAppStore.getState().setActiveTab("B");
    useAppStore.setState({
      editorFiles: [{
        key: "B:/synthetic.txt",
        tabId: "B",
        hostLabel: "合成主机",
        path: "/synthetic.txt",
        fileName: "synthetic.txt",
        content: "changed",
        originalContent: "original",
        contentRev: 1,
        savedRev: 0,
        connectionState: "connected",
        modifiedSecs: 1,
        reloadSeq: 0,
        saving: false,
      }],
    });
    b.rightClick();
    expect(menu?.isEnabled(action)).toBe(true);
    menu?.run(action);
    expect(useAppStore.getState().editorGuardRequest?.action).toBe(guardAction);
    expect(useAppStore.getState().editorFiles[0].content).toBe("changed");
    expect(api.terminalClose).not.toHaveBeenCalled();
    expect(menu).toBeNull();
  });

  it("renders the confirmation as an isolated dialog, escaped text and an explicit cancel control", () => {
    const a = bind("A");
    a.nativePaste("<script>synthetic()</script>\r\n");
    const request = useAppStore.getState().terminalPasteRequest!;
    const html = renderToStaticMarkup(createElement(TerminalPasteConfirmModal, { request }));
    expect(html).toContain(`data-dialog-request="${request.id}"`);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('data-dialog-protect-space="true"');
    expect(html).toContain('type="button" data-dialog-initial-focus="true" data-dialog-escape="true"');
    expect(html).toContain("&lt;script&gt;synthetic()&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(terminalInputAllowed("A")).toBe(false);
    expect(a.term.paste).not.toHaveBeenCalled();
  });

  it.each(["keyboard", "native"] as const)("recovers %s paste after a failed selection copy and window refocus", async (entry) => {
    const session = bind("A");
    let reject!: (error: Error) => void;
    writeText.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    session.startSelection();
    session.finishSelection("NEW selection");
    session.keydown("v");
    reject(new Error("synthetic clipboard denial"));
    await vi.waitFor(() => expect(session.canSendUserInput()).toBe(true));
    expect(readText).not.toHaveBeenCalled();
    expect(session.term.paste).not.toHaveBeenCalled();

    windowEvents.dispatchEvent(new Event("blur"));
    readText.mockResolvedValue("external clipboard after blur");
    windowEvents.dispatchEvent(new Event("focus"));
    if (entry === "keyboard") session.keydown("v");
    else session.nativePaste("external clipboard after blur");
    const request = useAppStore.getState().terminalPasteRequest!;
    expect(request.copyFailed).toBe(true);
    const dialog = renderToStaticMarkup(createElement(TerminalPasteConfirmModal, { request }));
    expect(dialog).toContain("上次终端复制失败");
    expect(dialog).toContain("继续使用剪贴板");
    expect(dialog).toContain('data-dialog-initial-focus="true" data-dialog-escape="true"');
    expect(dialog).not.toContain("external clipboard after blur");
    expect(readText).not.toHaveBeenCalled();
    expect(session.term.paste).not.toHaveBeenCalled();
    request.confirm();
    await vi.waitFor(() => expect(session.term.paste).toHaveBeenCalledExactlyOnceWith("external clipboard after blur"));
    expect(readText).toHaveBeenCalledTimes(entry === "keyboard" ? 1 : 0);

    session.keydown("c");
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    await Promise.resolve();
  });

  it.each(["same tab", "other tab", "split"] as const)("shows the shared copy-failure guard in the %s context", async (context) => {
    const a = bind("A");
    const b = bind("B");
    writeText.mockRejectedValueOnce(new Error("synthetic clipboard denial"));
    if (context === "same tab") a.keydown("c");
    else {
      a.startSelection();
      a.finishSelection("failed automatic selection");
    }
    await vi.waitFor(() => expect(useAppStore.getState().toast?.type).toBe("error"));
    if (context === "other tab") useAppStore.getState().setActiveTab("B");
    if (context === "split") useAppStore.getState().setSplitMode("vertical");
    const target = context === "same tab" ? a : b;
    target.keydown("v");
    const warning = useAppStore.getState().terminalPasteRequest!;
    expect(warning.copyFailed).toBe(true);
    expect(warning.title).toBe(context === "same tab" ? "会话 A" : "会话 B");
    expect(readText).not.toHaveBeenCalled();
    expect(a.term.paste).not.toHaveBeenCalled();
    expect(b.term.paste).not.toHaveBeenCalled();
    warning.cancel();

    target.term.getSelection.mockReturnValue("successful selection");
    writeText.mockImplementationOnce(async () => { readText.mockResolvedValue("successful selection"); });
    target.keydown("c");
    target.keydown("v");
    await vi.waitFor(() => expect(target.term.paste).toHaveBeenCalledExactlyOnceWith("successful selection"));
    expect(useAppStore.getState().terminalPasteRequest).toBeNull();
    expect(readText).toHaveBeenCalledTimes(1);
  });
});
