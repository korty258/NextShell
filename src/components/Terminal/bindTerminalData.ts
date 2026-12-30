import type { IDisposable, Terminal } from "@xterm/xterm";

interface TerminalDataTarget {
  canWrite: () => boolean;
  canSendUserInput: () => boolean;
  write: (data: string, userInput: boolean) => Promise<void>;
}

interface PasteDispatch {
  stillPending: () => boolean;
  write?: Promise<void>;
}

export function bindTerminalData(term: Terminal, target: TerminalDataTarget) {
  let userInput = false;
  let disposed = false;
  let tail: Promise<void> | undefined;
  let pasteDispatch: PasteDispatch | undefined;

  // xterm 5.5's public onData mixes parser replies with user input. Its CoreService
  // signals user input immediately before onData, including deferred IME commits.
  // Keep that compatibility bridge here. Without it, fall back to the input gate.
  const core = (term as Terminal & {
    _core?: { coreService?: { onUserInput: (listener: () => void) => IDisposable } };
  })._core?.coreService;
  const input = core?.onUserInput(() => { userInput = true; });

  const data = term.onData((chunk) => {
    const fromUser = userInput || !input;
    userInput = false;
    const paste = fromUser ? pasteDispatch : undefined;
    if (disposed || !target.canWrite() || (fromUser && !paste && !target.canSendUserInput())) return;

    const dispatch = async () => {
      if (!disposed && target.canWrite() && (!paste || paste.stillPending())) {
        await target.write(chunk, fromUser);
      }
    };
    const queued = tail ? tail.then(dispatch) : dispatch();
    if (paste) paste.write = queued;
    // Await each IPC before issuing the next, including a key pressed immediately
    // after a paste. A failed write must not block the queue.
    const settled = queued.catch(() => {});
    tail = settled;
    void settled.then(() => {
      if (tail === settled) tail = undefined;
    });
  });

  return {
    paste(text: string, stillPending: () => boolean) {
      const dispatch: PasteDispatch = { stillPending };
      pasteDispatch = dispatch;
      try {
        term.paste(text);
        return dispatch.write;
      } finally {
        pasteDispatch = undefined;
      }
    },
    dispose() {
      disposed = true;
      data.dispose();
      input?.dispose();
    },
  };
}
