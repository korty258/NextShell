import type { AppPreferences } from "../../types";

const PREVIEW_LIMIT = 4000;
const PASTE_PREPARATION_TIMEOUT_MS = 15_000;
let nextRequestId = 0;

type ClipboardShortcuts = Pick<AppPreferences, "smart_ctrl_c" | "ctrl_v_paste">;

export function clipboardShortcutLabels(preferences: ClipboardShortcuts) {
  return {
    copy: preferences.smart_ctrl_c ? "Ctrl+C" : "Ctrl+Shift+C",
    paste: preferences.ctrl_v_paste ? "Ctrl+V" : "Ctrl+Shift+V",
  };
}

export function isTerminalCtrlKey(event: KeyboardEvent) {
  return event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing &&
    event.keyCode !== 229 && !event.getModifierState("AltGraph");
}

export function terminalShortcut(
  event: KeyboardEvent,
  hasSelection: boolean,
  preferences: ClipboardShortcuts = { smart_ctrl_c: true, ctrl_v_paste: true },
) {
  if (event.type !== "keydown" || event.defaultPrevented || !isTerminalCtrlKey(event)) return null;

  switch (event.key.toLowerCase()) {
    case "c": return event.shiftKey || (preferences.smart_ctrl_c && hasSelection) ? "copy" : null;
    case "v": return event.shiftKey || preferences.ctrl_v_paste ? "paste" : null;
    case "f": return event.shiftKey ? "find" : null;
    default: return null;
  }
}

export function countPasteLines(text: string): number {
  const lineBreak = /\r\n|[\r\n]/g;
  let lines = 1;
  while (lineBreak.exec(text)) lines++;
  return lines;
}

interface TerminalPasteConfirmation {
  id: string;
  title: string;
  confirm: () => void;
  cancel: () => void;
}

type PasteDetails =
  | { copyFailed: true; lineCount?: never; preview?: never; truncated?: never }
  | { copyFailed?: false; lineCount: number; preview: string; truncated: boolean };

export type TerminalPasteRequest = TerminalPasteConfirmation & PasteDetails;

interface ClipboardTarget {
  getSelection: () => string;
  copyOnSelect: () => boolean;
  confirmMultilinePaste: () => boolean;
  canCopy: () => boolean;
  canPaste: () => boolean;
  getTitle: () => string;
  readText: () => Promise<string>;
  writeText: (text: string) => Promise<void>;
  paste: (text: string, stillPending: () => boolean) => void | Promise<void>;
  showConfirmation: (request: TerminalPasteRequest) => void;
  hideConfirmation: (request: TerminalPasteRequest) => void;
  reportError: (message: string) => void;
}

interface PasteOperation {
  timeout: ReturnType<typeof setTimeout>;
  request?: TerminalPasteRequest;
}

type CopyResult = "written" | "failed" | "superseded";

interface ClipboardWrite {
  result?: CopyResult;
  done: Promise<CopyResult>;
}

// All terminal panes share the system clipboard. A newer write must never finish
// before an older browser write that has already been submitted.
export function createTerminalCopyQueue() {
  let latest: ClipboardWrite | undefined;
  let copyFailed = false;
  return {
    latest: () => latest,
    copyFailed: () => copyFailed,
    enqueue(write: () => Promise<void>, isCurrent: () => boolean) {
      const previous = latest;
      let finish!: (result: CopyResult) => void;
      const entry: ClipboardWrite = {
        done: new Promise<CopyResult>((resolve) => { finish = resolve; }),
      };
      latest = entry;
      const run = async () => {
        let result: CopyResult = "superseded";
        if (latest === entry && isCurrent()) {
          try {
            await write();
            result = "written";
            copyFailed = false;
          } catch {
            result = "failed";
            copyFailed = true;
          }
        }
        entry.result = result;
        finish(result);
      };
      if (previous && !previous.result) void previous.done.then(run);
      else void run();
      return entry;
    },
  };
}

export function createTerminalClipboard(target: ClipboardTarget, copies = createTerminalCopyQueue()) {
  let operation: PasteOperation | null = null;
  let shortcutHeld = false;
  let selecting = false;
  let selectionRevision = 0;
  let disposed = false;

  const discardAutomaticCopy = () => {
    selectionRevision++;
  };

  const writeSelection = (text: string, isCurrent: () => boolean) => {
    const entry = copies.enqueue(() => target.writeText(text), isCurrent);
    void entry.done.then((result) => {
      if (result === "failed" && !disposed) target.reportError("复制失败，无法写入系统剪贴板。");
    });
    return entry;
  };

  const copySelection = async () => {
    if (disposed || !target.canCopy()) return;
    const text = target.getSelection();
    if (text === "") return;
    discardAutomaticCopy();
    await writeSelection(text, () => !disposed && target.canCopy()).done;
  };

  const cancelPaste = () => {
    if (!operation) return;
    const { request, timeout } = operation;
    operation = null;
    clearTimeout(timeout);
    if (request) target.hideConfirmation(request);
  };

  const pasteTimeout = () => setTimeout(() => {
    cancelPaste();
    target.reportError("粘贴等待超时，请检查终端后重试。");
  }, PASTE_PREPARATION_TIMEOUT_MS);

  const startPaste = () => {
    if (disposed || operation || !target.canPaste()) return null;
    operation = { timeout: pasteTimeout() };
    return operation;
  };

  const pasteSnapshot = (pending: PasteOperation, text: string) => {
    if (operation !== pending) return;
    const stillPending = () => operation === pending && !disposed && target.canPaste();
    const finish = () => {
      if (operation === pending) cancelPaste();
    };
    const fail = () => {
      if (operation !== pending) return;
      cancelPaste();
      target.reportError("粘贴失败，终端输入未送达。");
    };
    if (text === "" || !stillPending()) {
      finish();
      return;
    }
    try {
      const sent = target.paste(text, stillPending);
      if (sent) void sent.then(finish, fail);
      else finish();
    } catch {
      fail();
    }
  };

  const confirmPaste = (pending: PasteOperation, details: PasteDetails, proceed: () => void) => {
    const request: TerminalPasteRequest = {
      id: `terminal-paste-${++nextRequestId}`,
      title: target.getTitle(),
      ...details,
      confirm: () => {
        if (operation !== pending || pending.request !== request) return;
        pending.request = undefined;
        pending.timeout = pasteTimeout();
        target.hideConfirmation(request);
        proceed();
      },
      cancel: () => {
        if (operation === pending && pending.request === request) cancelPaste();
      },
    };
    clearTimeout(pending.timeout);
    pending.request = request;
    // The dialog blocks background paste and may consume the shortcut keyup.
    shortcutHeld = false;
    target.showConfirmation(request);
  };

  const queueSnapshot = (pending: PasteOperation, text: string) => {
    if (operation !== pending) return;
    if (text === "" || !target.canPaste()) {
      cancelPaste();
      return;
    }
    const lineCount = countPasteLines(text);
    if (lineCount === 1 || !target.confirmMultilinePaste()) {
      pasteSnapshot(pending, text);
      return;
    }
    const previewEnd = (text.codePointAt(PREVIEW_LIMIT - 1) ?? 0) > 0xffff
      ? PREVIEW_LIMIT - 1
      : PREVIEW_LIMIT;
    confirmPaste(pending, {
      lineCount,
      preview: text.slice(0, previewEnd),
      truncated: text.length > PREVIEW_LIMIT,
    }, () => pasteSnapshot(pending, text));
  };

  const loadClipboard = async (pending: PasteOperation, nativeText: string | null, write: ClipboardWrite | undefined) => {
    if (operation !== pending) return;
    if (!target.canPaste() || copies.latest() !== write) {
      cancelPaste();
      return;
    }
    if (nativeText !== null) {
      queueSnapshot(pending, nativeText);
      return;
    }
    let text: string;
    try {
      text = await target.readText();
    } catch {
      if (operation === pending) {
        cancelPaste();
        if (target.canPaste()) target.reportError("粘贴失败，无法读取系统剪贴板。");
      }
      return;
    }
    if (copies.latest() !== write) {
      if (operation === pending) cancelPaste();
      return;
    }
    queueSnapshot(pending, text);
  };

  const pasteFromClipboard = async (nativeText: string | null = null) => {
    const pending = startPaste();
    if (!pending) return;
    let write = copies.latest();
    while (write && !write.result) {
      // An event payload captured before a terminal clipboard write may be stale.
      nativeText = null;
      const result = await write.done;
      if (operation !== pending) return;
      // If another gesture queued a newer write, follow that write in order.
      if (copies.latest() === write && result !== "written") {
        cancelPaste();
        return;
      }
      write = copies.latest();
    }
    if (!target.canPaste()) {
      cancelPaste();
      return;
    }
    if (copies.copyFailed()) {
      if (nativeText === "") {
        cancelPaste();
        return;
      }
      const approvedWrite = write;
      confirmPaste(pending, { copyFailed: true }, () => {
        void loadClipboard(pending, nativeText, approvedWrite);
      });
      return;
    }
    await loadClipboard(pending, nativeText, write);
  };

  const selectionChanged = () => {
    if (selecting) return;
    discardAutomaticCopy();
    if (disposed || !target.copyOnSelect() || !target.canCopy()) return;
    const text = target.getSelection();
    if (text === "") return;
    const revision = selectionRevision;
    writeSelection(text, () =>
      !disposed && target.canCopy() && target.copyOnSelect() && revision === selectionRevision);
  };

  const cancelSelection = () => {
    selecting = false;
  };

  return {
    copySelection,
    pasteFromClipboard,
    async copyAndPaste() {
      const pending = startPaste();
      if (!pending) return;
      discardAutomaticCopy();
      const text = target.getSelection();
      if (text !== "" && await writeSelection(text, () =>
        operation === pending && target.canPaste()).done === "written") queueSnapshot(pending, text);
      else if (operation === pending) cancelPaste();
    },
    pasteFromShortcut(repeat: boolean) {
      if (repeat) return;
      shortcutHeld = true;
      void pasteFromClipboard();
    },
    suppressNativePaste() {
      shortcutHeld = true;
    },
    releasePasteShortcut() {
      shortcutHeld = false;
    },
    pasteFromEvent(text: string) {
      if (!shortcutHeld && text !== "") void pasteFromClipboard(text);
    },
    selectionChanged,
    cancelSelection,
    discardAutomaticCopy,
    setSelecting(value: boolean) {
      const finished = selecting && !value;
      selecting = value;
      if (value) discardAutomaticCopy();
      if (finished) selectionChanged();
    },
    cancelPaste,
    hasPendingPaste: () => operation !== null,
    dispose() {
      disposed = true;
      discardAutomaticCopy();
      cancelPaste();
    },
  };
}
