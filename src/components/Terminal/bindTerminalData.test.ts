import { Terminal } from "@xterm/xterm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../store/useAppStore";
import { bindTerminalData } from "./bindTerminalData";
import { terminalInputAllowed, terminalSessionConnected } from "./bindTerminalInteractions";

const cleanups: (() => void)[] = [];
const cursorReply = "\u001b[3;5R";

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  useAppStore.setState({
    vaultStatus: { locked: false, master_password_enabled: false },
    activeTabId: "A",
    tabs: ["A", "B"].map((id) => ({
      id, title: id, subtitle: "synthetic", status: "connected", protocol: "local", cols: 80, rows: 24,
    })),
  });
});

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose();
});

function realTerminal() {
  // No open(), DOM, WebView, desktop input, or real clipboard.
  const term = new Terminal({ cols: 80, rows: 24 });
  const write = vi.fn(async (_text: string, _userInput: boolean) => {});
  const transport = bindTerminalData(term, {
    canWrite: () => terminalSessionConnected("A"),
    canSendUserInput: () => terminalInputAllowed("A"),
    write,
  });
  cleanups.push(() => { transport.dispose(); term.dispose(); });
  return {
    term,
    write,
    paste: transport.paste,
    disposeTransport: transport.dispose,
    query: () => new Promise<void>((resolve) => term.write("\u001b[3;5H\u001b[6n", resolve)),
  };
}

describe("installed xterm protocol responses without a desktop", () => {
  it.each(["active", "background", "settings", "paste confirmation", "split secondary"] as const)(
    "forwards real DSR once from the %s session and distinguishes identical user bytes",
    async (visibility) => {
      const fixture = realTerminal();
      if (visibility === "background") useAppStore.setState({ activeTabId: "B" });
      if (visibility === "settings") useAppStore.setState({ settingsModalOpen: true });
      if (visibility === "paste confirmation") useAppStore.setState({
        terminalPasteRequest: {
          id: "test", title: "A", preview: "x\n", lineCount: 2, truncated: false,
          confirm: () => {}, cancel: () => {},
        },
      });
      if (visibility === "split secondary") {
        useAppStore.setState({ activeTabId: "B", secondaryTabId: "A", splitMode: "vertical" });
      }
      // The bytes are deliberately identical to the protocol reply. This event is user input.
      fixture.term.input(cursorReply, true);
      await fixture.query();
      const expected = visibility === "active" || visibility === "split secondary"
        ? [[cursorReply, true], [cursorReply, false]]
        : [[cursorReply, false]];
      await vi.waitFor(() => expect(fixture.write.mock.calls).toEqual(expected));
    },
  );

  it.each(["closing", "closed", "destroyed"] as const)(
    "drops both legal protocol output and user input for a %s session",
    async (state) => {
      const fixture = realTerminal();
      if (state === "closing") useAppStore.setState({ closingTabIds: { A: true } });
      if (state === "closed") useAppStore.setState((app) => ({
        tabs: app.tabs.map((tab) => tab.id === "A" ? { ...tab, status: "closed" } : tab),
      }));
      if (state === "destroyed") fixture.disposeTransport();
      fixture.term.input("keystroke", true);
      await fixture.query();
      expect(fixture.write).not.toHaveBeenCalled();
    },
  );

  it("waits for a previous IPC before forwarding queued xterm data", async () => {
    const fixture = realTerminal();
    let finish!: () => void;
    fixture.write.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    fixture.term.input("paste bytes", true);
    fixture.term.input("\r", true);
    expect(fixture.write).toHaveBeenCalledExactlyOnceWith("paste bytes", true);
    finish();
    await vi.waitFor(() => expect(fixture.write.mock.calls).toEqual([["paste bytes", true], ["\r", true]]));
  });

  it("rechecks the connection for a DSR queued while an earlier IPC is in flight", async () => {
    const fixture = realTerminal();
    let finish!: () => void;
    fixture.write.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    fixture.term.input("first", true);
    await fixture.query();
    expect(fixture.write).toHaveBeenCalledExactlyOnceWith("first", true);
    useAppStore.setState({ closingTabIds: { A: true } });
    finish();
    // Let the queued microtasks run before asserting there was no second IPC.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(fixture.write).toHaveBeenCalledExactlyOnceWith("first", true);
  });

  it("discards approved paste data still waiting to be sent when the UI context is canceled", async () => {
    const fixture = realTerminal();
    let finish!: () => void;
    fixture.write.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    fixture.term.input("previous input", true);
    // Supply xterm's synchronous onData without opening the browser textarea.
    vi.spyOn(fixture.term, "paste").mockImplementation((text) => fixture.term.input(text, true));
    let pending = true;
    const waiting = fixture.paste("canceled clipboard text", () => pending);
    expect(fixture.write).toHaveBeenCalledExactlyOnceWith("previous input", true);
    pending = false;
    finish();
    await waiting;
    expect(fixture.write).toHaveBeenCalledExactlyOnceWith("previous input", true);
  });
});
