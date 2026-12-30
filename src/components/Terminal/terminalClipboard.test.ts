import { afterEach, describe, expect, it, vi } from "vitest";
import { countPasteLines, createTerminalClipboard, createTerminalCopyQueue, terminalShortcut } from "./terminalClipboard";

function fixture(copies?: ReturnType<typeof createTerminalCopyQueue>) {
  const target = {
    getSelection: vi.fn(() => " 配置 📋  \n第二行\t"),
    copyOnSelect: vi.fn(() => true),
    confirmMultilinePaste: vi.fn(() => true),
    canCopy: vi.fn(() => true),
    canPaste: vi.fn(() => true),
    getTitle: vi.fn(() => "合成会话 A"),
    readText: vi.fn(async () => "  中文🚀  \t"),
    writeText: vi.fn(async (_text: string) => {}),
    paste: vi.fn(),
    showConfirmation: vi.fn<Parameters<typeof createTerminalClipboard>[0]["showConfirmation"]>(),
    hideConfirmation: vi.fn(),
    reportError: vi.fn(),
  };
  return { target, clipboard: createTerminalClipboard({ ...target, paste: (text) => target.paste(text) }, copies) };
}

afterEach(() => vi.useRealTimers());

describe("terminal shortcut routing", () => {
  function key(value: string, overrides: Partial<KeyboardEvent> = {}) {
    return { type: "keydown", key: value, ctrlKey: true, getModifierState: () => false, ...overrides } as KeyboardEvent;
  }

  it("preserves Ctrl+C without a selection, accepts copy with one, and reserves Ctrl+Shift+C", () => {
    expect(terminalShortcut(key("c"), false)).toBeNull();
    expect(terminalShortcut(key("c"), true)).toBe("copy");
    expect(terminalShortcut(key("C", { shiftKey: true }), false)).toBe("copy");
  });

  it("recognizes both paste chords and only Ctrl+Shift+F for search", () => {
    expect(terminalShortcut(key("v"), false)).toBe("paste");
    expect(terminalShortcut(key("V", { shiftKey: true }), false)).toBe("paste");
    expect(terminalShortcut(key("F", { shiftKey: true }), false)).toBe("find");
    expect(terminalShortcut(key("f"), false)).toBeNull();
    expect(terminalShortcut(key("P", { shiftKey: true }), false)).toBeNull();
  });

  it.each([
    { isComposing: true }, { keyCode: 229 }, { altKey: true }, { metaKey: true },
    { getModifierState: (name: string) => name === "AltGraph" },
    { ctrlKey: false }, { type: "keyup" }, { defaultPrevented: true },
  ])("leaves special, modified, or consumed events native (%j)", (overrides) => {
    expect(terminalShortcut(key("v", overrides), true)).toBeNull();
    expect(terminalShortcut(key("c", overrides), true)).toBeNull();
  });
});

describe("terminal clipboard operations", () => {
  it("passes unmodified Unicode and whitespace to the clipboard and terminal", async () => {
    const { target, clipboard } = fixture();
    await clipboard.copySelection();
    await clipboard.pasteFromClipboard();
    expect(target.writeText).toHaveBeenCalledExactlyOnceWith(" 配置 📋  \n第二行\t");
    expect(target.paste).toHaveBeenCalledExactlyOnceWith("  中文🚀  \t");
  });

  it("handles a keyboard gesture once even with repeat and a companion native paste event", async () => {
    const { target, clipboard } = fixture();
    clipboard.pasteFromShortcut(false);
    await vi.waitFor(() => expect(target.paste).toHaveBeenCalledTimes(1));
    clipboard.pasteFromShortcut(true);
    clipboard.pasteFromEvent("native duplicate");
    expect(target.readText).toHaveBeenCalledTimes(1);
    expect(target.paste).toHaveBeenCalledExactlyOnceWith("  中文🚀  \t");

    clipboard.releasePasteShortcut();
    clipboard.pasteFromEvent("independent paste");
    expect(target.paste.mock.calls).toEqual([["  中文🚀  \t"], ["independent paste"]]);
    expect(target.readText).toHaveBeenCalledTimes(1);
  });

  it("accepts a fresh shortcut after modal isolation consumes the previous keyup", async () => {
    const { target, clipboard } = fixture();
    target.readText.mockResolvedValueOnce("first\n");
    clipboard.pasteFromShortcut(false);
    await vi.waitFor(() => expect(target.showConfirmation).toHaveBeenCalledTimes(1));
    target.showConfirmation.mock.calls[0][0].cancel();
    clipboard.pasteFromShortcut(false);
    await vi.waitFor(() => expect(target.paste).toHaveBeenCalledExactlyOnceWith("  中文🚀  \t"));
    expect(target.readText).toHaveBeenCalledTimes(2);
  });

  it("accepts an independent native paste after a confirmation consumes the shortcut keyup", async () => {
    const { target, clipboard } = fixture();
    target.readText.mockResolvedValueOnce("first\n");
    clipboard.pasteFromShortcut(false);
    await vi.waitFor(() => expect(target.showConfirmation).toHaveBeenCalledTimes(1));
    target.showConfirmation.mock.calls[0][0].cancel();
    clipboard.pasteFromEvent("independent native paste");
    expect(target.paste).toHaveBeenCalledExactlyOnceWith("independent native paste");
    expect(target.readText).toHaveBeenCalledTimes(1);
  });

  it("skips an empty clipboard but preserves an all-whitespace payload", async () => {
    const { target, clipboard } = fixture();
    target.readText.mockResolvedValueOnce("");
    await clipboard.pasteFromClipboard();
    clipboard.pasteFromEvent("");
    expect(target.paste).not.toHaveBeenCalled();
    clipboard.pasteFromEvent(" \t  ");
    expect(target.paste).toHaveBeenCalledExactlyOnceWith(" \t  ");
  });

  it("reports read and write failures without leaking the underlying error or pasting after a failed copy", async () => {
    const { target, clipboard } = fixture();
    target.readText.mockRejectedValueOnce(new Error("synthetic read details"));
    target.writeText.mockRejectedValueOnce(new Error("synthetic write details"));
    await clipboard.pasteFromClipboard();
    await clipboard.copyAndPaste();

    expect(target.reportError.mock.calls).toEqual([
      ["粘贴失败，无法读取系统剪贴板。"],
      ["复制失败，无法写入系统剪贴板。"],
    ]);
    expect(target.showConfirmation).not.toHaveBeenCalled();
    expect(target.paste).not.toHaveBeenCalled();
  });

  it("copies immediately after the drag ends, once per drag, and rechecks the preference live", async () => {
    vi.useFakeTimers();
    const { target, clipboard } = fixture();
    clipboard.setSelecting(true);
    clipboard.selectionChanged();
    await vi.advanceTimersByTimeAsync(500);
    target.getSelection.mockReturnValue("最终选区");
    clipboard.selectionChanged();
    await vi.advanceTimersByTimeAsync(500);
    expect(target.writeText).not.toHaveBeenCalled();
    clipboard.setSelecting(false);
    expect(target.writeText).toHaveBeenCalledExactlyOnceWith("最终选区");

    target.copyOnSelect.mockReturnValue(false);
    target.getSelection.mockReturnValue("新的选区");
    clipboard.selectionChanged();
    await vi.advanceTimersByTimeAsync(200);
    expect(target.writeText).toHaveBeenCalledTimes(1);
    clipboard.dispose();
  });

  it("serializes browser writes and skips a queued auto-copy invalidated before returning to its pane", async () => {
    const copies = createTerminalCopyQueue();
    const a = fixture(copies);
    const b = fixture(copies);
    let finish!: () => void;
    a.target.getSelection.mockReturnValue("正在写入");
    a.target.writeText.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const first = a.clipboard.copySelection();
    a.target.getSelection.mockReturnValue("已失效的选区");
    a.clipboard.selectionChanged();
    a.clipboard.discardAutomaticCopy();
    b.target.getSelection.mockReturnValue("更新的显式复制");
    const latest = b.clipboard.copySelection();
    expect(b.target.writeText).not.toHaveBeenCalled();
    finish();
    await Promise.all([first, latest]);
    expect(a.target.writeText).toHaveBeenCalledExactlyOnceWith("正在写入");
    expect(b.target.writeText).toHaveBeenCalledExactlyOnceWith("更新的显式复制");
  });

  it("does not use the old clipboard after automatic copy fails and honors switching auto-copy off", async () => {
    const { target, clipboard } = fixture();
    let reject!: (error: Error) => void;
    target.writeText.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    clipboard.selectionChanged();
    const pending = clipboard.pasteFromClipboard();
    expect(target.readText).not.toHaveBeenCalled();
    reject(new Error("synthetic clipboard denial"));
    await pending;
    await clipboard.pasteFromClipboard();
    expect(target.reportError).toHaveBeenCalledExactlyOnceWith("复制失败，无法写入系统剪贴板。");
    expect(target.readText).not.toHaveBeenCalled();
    expect(target.paste).not.toHaveBeenCalled();

    target.copyOnSelect.mockReturnValue(false);
    target.showConfirmation.mock.calls[0][0].cancel();
    await clipboard.pasteFromClipboard();
    expect(target.readText).not.toHaveBeenCalled();
    expect(target.paste).not.toHaveBeenCalled();
    const recovery = target.showConfirmation.mock.calls[1][0];
    expect(recovery.copyFailed).toBe(true);
    recovery.confirm();
    await vi.waitFor(() => expect(target.paste).toHaveBeenCalledExactlyOnceWith("  中文🚀  \t"));
  });

  it("keeps a failed explicit copy unsafe across panes until a successful terminal write", async () => {
    const copies = createTerminalCopyQueue();
    const a = fixture(copies);
    const b = fixture(copies);
    b.target.copyOnSelect.mockReturnValue(false);
    a.target.writeText.mockRejectedValueOnce(new Error("first denial"));
    await a.clipboard.copySelection();
    await b.clipboard.pasteFromClipboard();
    expect(b.target.readText).not.toHaveBeenCalled();
    expect(b.target.paste).not.toHaveBeenCalled();
    expect(b.target.showConfirmation.mock.calls[0][0].copyFailed).toBe(true);
    b.target.showConfirmation.mock.calls[0][0].cancel();

    a.target.writeText.mockRejectedValueOnce(new Error("second denial"));
    await a.clipboard.copySelection();
    b.clipboard.pasteFromEvent("old native clipboard");
    const second = b.target.showConfirmation.mock.calls[1][0];
    expect(second.copyFailed).toBe(true);
    second.cancel();
    expect(b.target.paste).not.toHaveBeenCalled();

    await b.clipboard.copySelection();
    b.clipboard.pasteFromEvent("new native clipboard");
    expect(b.target.showConfirmation).toHaveBeenCalledTimes(2);
    expect(b.target.paste).toHaveBeenCalledExactlyOnceWith("new native clipboard");
  });

  it("retains a failed actual write when a later queued auto-copy is skipped", async () => {
    const copies = createTerminalCopyQueue();
    const a = fixture(copies);
    const b = fixture(copies);
    let reject!: (error: Error) => void;
    a.target.writeText.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    const first = a.clipboard.copySelection();
    b.clipboard.selectionChanged();
    b.clipboard.discardAutomaticCopy();
    reject(new Error("first denied by system"));
    await first;
    await copies.latest()?.done;
    expect(b.target.writeText).not.toHaveBeenCalled();
    await b.clipboard.pasteFromClipboard();
    expect(b.target.showConfirmation.mock.calls[0][0].copyFailed).toBe(true);
    expect(b.target.paste).not.toHaveBeenCalled();
    expect(b.target.readText).not.toHaveBeenCalled();
    b.target.showConfirmation.mock.calls[0][0].cancel();
  });

  it("still requires a separate multiline preview after consent to use the system clipboard", async () => {
    const { target, clipboard } = fixture();
    target.writeText.mockRejectedValueOnce(new Error("denied"));
    await clipboard.copySelection();
    clipboard.pasteFromEvent("approved line\r\n");
    const recovery = target.showConfirmation.mock.calls[0][0];
    expect(recovery.copyFailed).toBe(true);
    expect(recovery.preview).toBeUndefined();
    recovery.confirm();
    const preview = target.showConfirmation.mock.calls[1][0];
    expect(preview).toMatchObject({ lineCount: 2, preview: "approved line\r\n" });
    recovery.confirm();
    expect(target.paste).not.toHaveBeenCalled();
    preview.confirm();
    preview.confirm();
    expect(target.paste).toHaveBeenCalledExactlyOnceWith("approved line\r\n");
    expect(target.readText).not.toHaveBeenCalled();
  });

  it("cancels consent for a native snapshot overtaken by a newer terminal copy", async () => {
    const copies = createTerminalCopyQueue();
    const a = fixture(copies);
    const b = fixture(copies);
    a.target.writeText.mockRejectedValueOnce(new Error("denied"));
    await a.clipboard.copySelection();
    a.clipboard.pasteFromEvent("stale");
    const recovery = a.target.showConfirmation.mock.calls[0][0];
    await b.clipboard.copySelection();
    recovery.confirm();
    expect(a.target.paste).not.toHaveBeenCalled();
    a.clipboard.pasteFromEvent("new");
    expect(a.target.paste).toHaveBeenCalledExactlyOnceWith("new");
  });

  it("discards native paste data captured while the auto-copy write is still pending", async () => {
    const { target, clipboard } = fixture();
    let finish!: () => void;
    target.writeText.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    clipboard.selectionChanged();
    clipboard.pasteFromEvent("OLD");
    expect(target.readText).not.toHaveBeenCalled();
    expect(target.paste).not.toHaveBeenCalled();
    target.readText.mockResolvedValueOnce("NEW");
    finish();
    await vi.waitFor(() => expect(target.paste).toHaveBeenCalledExactlyOnceWith("NEW"));
  });

  it("drops a clipboard read overtaken by a newer terminal copy", async () => {
    const { target, clipboard } = fixture();
    let finish!: (value: string) => void;
    target.readText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    const reading = clipboard.pasteFromClipboard();
    clipboard.selectionChanged();
    finish("OLD");
    await reading;
    expect(target.writeText).toHaveBeenCalledTimes(1);
    expect(target.paste).not.toHaveBeenCalled();
  });

  it("unlocks after a stalled read and discards the timed-out clipboard data", async () => {
    vi.useFakeTimers();
    const { target, clipboard } = fixture();
    let finish!: (text: string) => void;
    target.readText.mockImplementationOnce(() => new Promise<string>((resolve) => { finish = resolve; }));
    const old = clipboard.pasteFromClipboard();
    expect(clipboard.hasPendingPaste()).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(clipboard.hasPendingPaste()).toBe(false);
    expect(target.reportError).toHaveBeenCalledExactlyOnceWith("粘贴等待超时，请检查终端后重试。");
    await clipboard.pasteFromClipboard();
    finish("OLD");
    await old;
    expect(target.paste).toHaveBeenCalledExactlyOnceWith("  中文🚀  \t");
  });

  it("copies and pastes the same snapshot after the selection and clipboard change during the write", async () => {
    const { target, clipboard } = fixture();
    let finishWrite!: () => void;
    target.writeText.mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
    const text = target.getSelection();
    const running = clipboard.copyAndPaste();
    target.getSelection.mockReturnValue("changed selection");
    target.readText.mockResolvedValue("changed clipboard");
    finishWrite();
    await running;
    const request = target.showConfirmation.mock.calls[0][0];
    expect(request.preview).toBe(text);
    expect(target.paste).not.toHaveBeenCalled();
    request.confirm();
    expect(target.writeText).toHaveBeenCalledExactlyOnceWith(text);
    expect(target.readText).not.toHaveBeenCalled();
    expect(target.paste).toHaveBeenCalledExactlyOnceWith(text);
  });
});

describe("multiline confirmation", () => {
  it("switches multiline confirmation live and keeps an existing request pending", () => {
    const { target, clipboard } = fixture();
    const text = "保留空白  \r\n\t内容\r";
    clipboard.pasteFromEvent(text);
    const request = target.showConfirmation.mock.calls[0][0];
    target.confirmMultilinePaste.mockReturnValue(false);
    expect(target.paste).not.toHaveBeenCalled();
    expect(target.hideConfirmation).not.toHaveBeenCalled();
    request.cancel();

    clipboard.pasteFromEvent(text);
    expect(target.paste).toHaveBeenCalledExactlyOnceWith(text);
    expect(target.showConfirmation).toHaveBeenCalledTimes(1);
    target.confirmMultilinePaste.mockReturnValue(true);
    clipboard.pasteFromEvent("new\n");
    expect(target.showConfirmation).toHaveBeenCalledTimes(2);
    expect(target.paste).toHaveBeenCalledTimes(1);
    target.showConfirmation.mock.calls[1][0].cancel();
  });

  it("requires clipboard-failure consent even when multiline confirmation is switched off", async () => {
    const { target, clipboard } = fixture();
    target.confirmMultilinePaste.mockReturnValue(false);
    target.writeText.mockRejectedValueOnce(new Error("synthetic clipboard failure"));
    await clipboard.copySelection();
    clipboard.pasteFromEvent("line one\nline two\r\n");
    const recovery = target.showConfirmation.mock.calls[0][0];
    expect(recovery.copyFailed).toBe(true);
    expect(target.paste).not.toHaveBeenCalled();
    recovery.confirm();
    expect(target.paste).toHaveBeenCalledExactlyOnceWith("line one\nline two\r\n");
    expect(target.showConfirmation).toHaveBeenCalledTimes(1);
  });

  it.each(["\r", "\n", "\r\n"])("requires confirmation for %j including trailing newline", (separator) => {
    const { target, clipboard } = fixture();
    const text = `命令${separator}`;
    clipboard.pasteFromEvent(text);
    expect(countPasteLines(text)).toBe(2);
    const request = target.showConfirmation.mock.calls[0][0];
    expect(request).toMatchObject({ title: "合成会话 A", lineCount: 2, preview: text, truncated: false });
    expect(target.paste).not.toHaveBeenCalled();
    request.cancel();
    request.confirm();
    expect(target.hideConfirmation).toHaveBeenCalledExactlyOnceWith(request);
    expect(target.paste).not.toHaveBeenCalled();
  });

  it("counts CRLF once, preserves blank lines, and pastes the complete long snapshot only once", async () => {
    const { target, clipboard } = fixture();
    const text = `${"a".repeat(3999)}🚀\r\n\n\r结尾  `;
    target.readText.mockResolvedValueOnce(text);
    await clipboard.pasteFromClipboard();
    const request = target.showConfirmation.mock.calls[0][0];
    expect(request.lineCount).toBe(4);
    expect(request.truncated).toBe(true);
    expect(request.preview).toBe("a".repeat(3999));
    expect(target.paste).not.toHaveBeenCalled();

    target.readText.mockResolvedValue("changed clipboard");
    request.confirm();
    request.confirm();
    expect(target.hideConfirmation).toHaveBeenCalledExactlyOnceWith(request);
    expect(target.readText).toHaveBeenCalledTimes(1);
    expect(target.paste).toHaveBeenCalledExactlyOnceWith(text);
  });

  it("rejects repeated paste while awaiting confirmation and won't let a stale callback affect the new request", () => {
    const { target, clipboard } = fixture();
    clipboard.pasteFromEvent("first\r\n");
    clipboard.pasteFromEvent("duplicate\r\n");
    const first = target.showConfirmation.mock.calls[0][0];
    expect(target.showConfirmation).toHaveBeenCalledTimes(1);
    first.cancel();
    clipboard.pasteFromEvent("second\n");
    const second = target.showConfirmation.mock.calls[1][0];
    first.confirm();
    first.cancel();
    expect(target.paste).not.toHaveBeenCalled();
    expect(target.hideConfirmation.mock.calls).toEqual([[first]]);
    second.confirm();
    expect(target.paste).toHaveBeenCalledExactlyOnceWith("second\n");
  });

  it("checks connectivity both after an async read and when confirmation is pressed", async () => {
    const { target, clipboard } = fixture();
    target.readText.mockResolvedValue("line\n");
    const running = clipboard.pasteFromClipboard();
    target.canPaste.mockReturnValue(false);
    await running;
    expect(target.showConfirmation).not.toHaveBeenCalled();
    expect(target.paste).not.toHaveBeenCalled();

    target.canPaste.mockReturnValue(true);
    clipboard.pasteFromEvent("another line\n");
    const request = target.showConfirmation.mock.calls[0][0];
    target.canPaste.mockReturnValue(false);
    request.confirm();
    expect(target.hideConfirmation).toHaveBeenCalledExactlyOnceWith(request);
    expect(target.paste).not.toHaveBeenCalled();
  });
});
