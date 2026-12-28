import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/ipc", () => ({
  api: {
    sftpWriteText: vi.fn(),
    sftpReadText: vi.fn(),
    sftpUpload: vi.fn(),
    sftpDownload: vi.fn(),
    sftpCancelTransfer: vi.fn().mockResolvedValue(true),
    sftpResolveTransferConflict: vi.fn().mockResolvedValue(true),
    terminalClose: vi.fn().mockResolvedValue(undefined),
    startMonitor: vi.fn().mockResolvedValue("mon-1"),
    stopMonitor: vi.fn().mockResolvedValue(undefined),
    openSshTerminal: vi.fn(),
    listGroups: vi.fn().mockResolvedValue([]),
    listSessions: vi.fn().mockResolvedValue([]),
    listQuickCommands: vi.fn().mockResolvedValue([]),
    vaultStatus: vi.fn().mockResolvedValue({ locked: false, master_password_enabled: false }),
  },
  formatBytes: (n: number) => `${n} B`,
  formatMtime: () => "2026-12-19 00:00",
}));

import { api } from "../lib/ipc";
import {
  allowedGuardDecisions,
  validateRemoteEntryName,
} from "../lib/editorGuard";
import { useAppStore } from "./useAppStore";
import type { EditorFileTab, TerminalTab, TransferPhase } from "../types";

function makeTab(id: string, title = "prod-1", status: TerminalTab["status"] = "connected"): TerminalTab {
  return {
    id,
    title,
    subtitle: `root@${title}:22`,
    protocol: "ssh",
    sessionConfigId: `cfg-${id}`,
    status,
    cols: 100,
    rows: 30,
  };
}

function makeFile(
  tabId: string,
  path: string,
  content: string,
  originalContent = content,
  extra: Partial<EditorFileTab> = {}
): EditorFileTab {
  return {
    key: `${tabId}:${path}`,
    tabId,
    hostLabel: `host-${tabId}`,
    path,
    fileName: path.split("/").pop() || path,
    content,
    originalContent,
    contentRev: content === originalContent ? 0 : 1,
    savedRev: 0,
    connectionState: "connected",
    modifiedSecs: 100,
    reloadSeq: 0,
    saving: false,
    ...extra,
  };
}

describe("A01 filename validation", () => {
  it("accepts valid Unicode and rejects illegal remote names", () => {
    expect(validateRemoteEntryName("nginx.conf")).toBeNull();
    expect(validateRemoteEntryName("配置 文件 1.yaml")).toBeNull();
    for (const bad of ["", "   ", ".", "..", "a/b", "a\\b", "a\0b"]) {
      expect(validateRemoteEntryName(bad)).not.toBeNull();
    }
  });
});

describe("A04 unified editor unsaved guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAppStore.setState({
      tabs: [makeTab("t1"), makeTab("t2")],
      activeTabId: "t1",
      editorFiles: [],
      activeEditorKey: null,
      editorOpen: false,
      editorGuardRequest: null,
      transfers: [],
      pendingConflicts: [],
      submittingConflictIds: {},
      monitorOpen: false,
      toast: null,
    });
  });

  it("A04-T01: closes unmodified editor file immediately", () => {
    const f = makeFile("t1", "/etc/a.conf", "same", "same");
    useAppStore.setState({ editorFiles: [f], activeEditorKey: f.key, editorOpen: true });
    useAppStore.getState().closeEditorFile(f.key);
    expect(useAppStore.getState().editorFiles).toHaveLength(0);
    expect(useAppStore.getState().editorGuardRequest).toBeNull();
  });

  it("A04-T02: cancelling close of dirty file preserves content", async () => {
    const f = makeFile("t1", "/etc/a.conf", "dirty", "orig");
    useAppStore.setState({ editorFiles: [f], activeEditorKey: f.key, editorOpen: true });
    useAppStore.getState().closeEditorFile(f.key);
    expect(useAppStore.getState().editorGuardRequest?.action).toBe("close-editor-file");

    await useAppStore.getState().resolveEditorGuard("cancel");
    expect(useAppStore.getState().editorFiles[0].content).toBe("dirty");
    expect(useAppStore.getState().editorGuardRequest).toBeNull();
  });

  it("A04-T03/T04/T05: saveEditorFile returns exact status & blocks close on failure/conflict", async () => {
    const f = makeFile("t1", "/etc/a.conf", "dirty", "orig");
    useAppStore.setState({ editorFiles: [f], activeEditorKey: f.key, editorOpen: true });

    // Save conflict -> blocks close
    vi.mocked(api.sftpWriteText).mockRejectedValueOnce({
      code: "remote_conflict",
      message: "REMOTE_CONFLICT:200",
      remote_mtime: 200,
    });
    useAppStore.getState().closeEditorFile(f.key);
    await useAppStore.getState().resolveEditorGuard("save");
    expect(useAppStore.getState().editorFiles).toHaveLength(1);
    expect(useAppStore.getState().editorFiles[0].conflictMtime).toBe(200);
    expect(useAppStore.getState().editorGuardRequest?.saveResults?.[f.key]).toEqual({
      status: "conflict",
    });

    // Save failure -> blocks close
    vi.mocked(api.sftpWriteText).mockRejectedValueOnce({
      code: "general",
      message: "permission denied",
    });
    await useAppStore.getState().resolveEditorGuard("save");
    expect(useAppStore.getState().editorFiles).toHaveLength(1);
    expect(useAppStore.getState().editorGuardRequest?.saveResults?.[f.key]).toEqual({
      status: "failed",
      message: "permission denied",
    });

    // Save success -> closes cleanly
    vi.mocked(api.sftpWriteText).mockResolvedValueOnce({
      bytes_written: 5,
      modified_secs: 201,
    });
    await useAppStore.getState().resolveEditorGuard("save");
    expect(useAppStore.getState().editorFiles).toHaveLength(0);
    expect(useAppStore.getState().editorGuardRequest).toBeNull();
  });

  it("A04-T06/T07/T08: closing SSH tab aggregates dirty files and blocks on partial save failure", async () => {
    const f1 = makeFile("t1", "/etc/1.conf", "dirty1", "orig1");
    const f2 = makeFile("t1", "/etc/2.conf", "dirty2", "orig2");
    const other = makeFile("t2", "/etc/1.conf", "dirty-other", "orig-other");
    useAppStore.setState({ editorFiles: [f1, f2, other], activeEditorKey: f1.key, editorOpen: true });

    await useAppStore.getState().closeTab("t1");
    expect(api.terminalClose).not.toHaveBeenCalled();
    // A04-T21: Same-name file on t2 is NOT affected!
    expect(useAppStore.getState().editorGuardRequest?.affectedKeys).toEqual([f1.key, f2.key]);

    // T07: Cancel leaves everything intact
    await useAppStore.getState().resolveEditorGuard("cancel");
    expect(useAppStore.getState().tabs).toHaveLength(2);
    expect(useAppStore.getState().editorFiles).toHaveLength(3);

    // T08: Partial failure (f1 saved, f2 failed) -> blocks close, keeps f1 saved state & f2 dirty!
    await useAppStore.getState().closeTab("t1");
    vi.mocked(api.sftpWriteText)
      .mockResolvedValueOnce({ bytes_written: 6, modified_secs: 101 })
      .mockRejectedValueOnce({ code: "general", message: "disk full" });
    await useAppStore.getState().resolveEditorGuard("save");

    expect(api.terminalClose).not.toHaveBeenCalled();
    const after = useAppStore.getState().editorFiles;
    expect(after.find((x) => x.key === f1.key)?.originalContent).toBe("dirty1");
    expect(after.find((x) => x.key === f2.key)?.originalContent).toBe("orig2");
    expect(after.find((x) => x.key === other.key)?.content).toBe("dirty-other");
  });

  it("A04-T09/T10: reconnect guards unsaved files and keep-draft detaches without closing buffer", async () => {
    const f = makeFile("t1", "/etc/nginx.conf", "edited", "orig");
    useAppStore.setState({ editorFiles: [f], activeEditorKey: f.key, editorOpen: true });

    await useAppStore.getState().reconnectTab("t1");
    expect(api.terminalClose).not.toHaveBeenCalled();
    expect(useAppStore.getState().editorGuardRequest?.action).toBe("reconnect-terminal");

    await useAppStore.getState().resolveEditorGuard("keep-draft");
    expect(api.terminalClose).toHaveBeenCalledWith("t1");
    const kept = useAppStore.getState().editorFiles.find((x) => x.key === f.key);
    expect(kept).toBeDefined();
    expect(kept?.connectionState).toBe("detached");
    expect(kept?.content).toBe("edited");
  });

  it("A04-T12/T13/T14: reload guard & revision check prevent overwriting edits typed mid-reload", async () => {
    const f = makeFile("t1", "/etc/r.conf", "local-v1", "orig");
    useAppStore.setState({ editorFiles: [f], activeEditorKey: f.key, editorOpen: true });

    // T12: Cancel reload preserves content
    const rCancel = await useAppStore.getState().reloadEditorFile(f.key);
    expect(rCancel).toBe(false);
    expect(useAppStore.getState().editorGuardRequest?.action).toBe("reload-editor-file");
    await useAppStore.getState().resolveEditorGuard("cancel");
    expect(useAppStore.getState().editorFiles[0].content).toBe("local-v1");

    // T14: User edits while remote reload read is in flight -> remote result must NOT overwrite!
    let resolveRead!: (v: { path: string; content: string; size: number; modified_secs: number }) => void;
    vi.mocked(api.sftpReadText).mockReturnValueOnce(
      new Promise((res) => {
        resolveRead = res;
      })
    );
    const p = useAppStore.getState().reloadEditorFile(f.key, {
      requestId: "test-t14",
      approvedRevs: {
        [f.key]: { instanceId: f.instanceId ?? f.key, contentRev: f.contentRev },
      },
    });
    useAppStore.getState().updateEditorContent(f.key, "newer-user-typing");
    resolveRead({ path: "/etc/r.conf", content: "stale-remote", size: 12, modified_secs: 999 });
    const applied = await p;
    expect(applied).toBe(false);
    expect(useAppStore.getState().editorFiles[0].content).toBe("newer-user-typing");
    expect(useAppStore.getState().editorFiles[0].conflictMtime).toBe(999);
  });

  it("A04-T15: typing during in-flight save remains unsaved after save completes", async () => {
    const f = makeFile("t1", "/etc/live.conf", "v1", "v0");
    useAppStore.setState({ editorFiles: [f], activeEditorKey: f.key, editorOpen: true });

    let resolveWrite!: (v: { bytes_written: number; modified_secs: number }) => void;
    vi.mocked(api.sftpWriteText).mockReturnValueOnce(
      new Promise((res) => {
        resolveWrite = res;
      })
    );
    const savePromise = useAppStore.getState().saveEditorFile(f.key);
    useAppStore.getState().updateEditorContent(f.key, "v2-typed-during-save");
    resolveWrite({ bytes_written: 2, modified_secs: 150 });
    const res = await savePromise;

    expect(res).toEqual({ status: "saved" });
    const updated = useAppStore.getState().editorFiles[0];
    expect(updated.content).toBe("v2-typed-during-save");
    expect(updated.originalContent).toBe("v1");
    expect(updated.contentRev).toBeGreaterThan(updated.savedRev);
  });

  it("A04-T18/T19/T20: app exit guard deduplicates, omits keep-draft, handles offline draft, exits on discard", async () => {
    expect(allowedGuardDecisions("exit-application")).not.toContain("keep-draft");

    const offline = makeFile("t1", "/etc/off.conf", "draft", "orig", {
      connectionState: "disconnected",
    });
    useAppStore.setState({ editorFiles: [offline], activeEditorKey: offline.key, editorOpen: true });

    const onApproved = vi.fn();
    expect(useAppStore.getState().requestAppExit(onApproved)).toBe(true);
    const firstId = useAppStore.getState().editorGuardRequest?.id;
    // Duplicate close request reuses same guard dialog
    expect(useAppStore.getState().requestAppExit(onApproved)).toBe(true);
    expect(useAppStore.getState().editorGuardRequest?.id).toBe(firstId);
    expect(onApproved).not.toHaveBeenCalled();

    // T19: Attempting save on offline draft reports disconnected and stays open
    await useAppStore.getState().resolveEditorGuard("save");
    expect(onApproved).not.toHaveBeenCalled();
    expect(useAppStore.getState().editorGuardRequest?.saveResults?.[offline.key]).toEqual({
      status: "disconnected",
    });

    // T20: Explicit discard proceeds with exit cleanly
    await useAppStore.getState().resolveEditorGuard("discard");
    expect(onApproved).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().editorGuardRequest).toBeNull();
  });

  it("A02-T18: cancelTransfer transitions to cancelling and never overwrites completed tasks", async () => {
    const doneTask = {
      id: "up-done",
      tabId: "t1",
      hostLabel: "prod",
      direction: "upload" as const,
      fileName: "done.txt",
      isDir: false,
      remotePath: "/work/done.txt",
      localPath: "C:/done.txt",
      transferredBytes: 100,
      totalBytes: 100,
      speedBps: 0,
      status: "completed" as TransferPhase,
      startedAt: 1,
      finishedAt: 2,
    };
    const activeTask = {
      ...doneTask,
      id: "up-active",
      status: "transferring" as TransferPhase,
      finishedAt: undefined,
    };
    useAppStore.setState({ transfers: [doneTask, activeTask] });

    await useAppStore.getState().cancelTransfer("up-done");
    expect(useAppStore.getState().transfers.find((t) => t.id === "up-done")?.status).toBe(
      "completed"
    );

    await useAppStore.getState().cancelTransfer("up-active");
    expect(useAppStore.getState().transfers.find((t) => t.id === "up-active")?.status).toBe(
      "cancelling"
    );
  });

  it("A04-T13/T22: reload read failure and minimizing/switching tabs preserve unsaved content", async () => {
    const f = makeFile("t1", "/etc/keep.conf", "unsaved-keep", "orig");
    useAppStore.setState({ editorFiles: [f], activeEditorKey: f.key, editorOpen: true });

    // T22: Minimize editor, switch terminal tabs, toggle theme -> content intact
    useAppStore.getState().setEditorOpen(false);
    useAppStore.getState().setActiveTab("t2");
    useAppStore.getState().setSystemDark(false);
    expect(useAppStore.getState().editorFiles[0].content).toBe("unsaved-keep");
    expect(useAppStore.getState().editorGuardRequest).toBeNull();

    // T13: Reload remote read failure keeps original content
    vi.mocked(api.sftpReadText).mockRejectedValueOnce({ code: "general", message: "network reset" });
    const applied = await useAppStore.getState().reloadEditorFile(f.key, {
      requestId: "test-t13",
      approvedRevs: {
        [f.key]: { instanceId: f.instanceId ?? f.key, contentRev: f.contentRev },
      },
    });
    expect(applied).toBe(false);
    expect(useAppStore.getState().editorFiles[0].content).toBe("unsaved-keep");
  });

  it("F01-T08: typing while terminalClose IPC is in flight keeps new edits as offline draft", async () => {
    const clean = makeFile("t1", "/etc/a.conf", "orig", "orig");
    useAppStore.setState({ editorFiles: [clean], activeEditorKey: clean.key, editorOpen: true });

    let resolveClose!: () => void;
    vi.mocked(api.terminalClose).mockReturnValueOnce(
      new Promise<void>((res) => {
        resolveClose = res;
      })
    );
    const closePromise = useAppStore.getState().closeTab("t1");
    useAppStore.getState().updateEditorContent(clean.key, "new while closing");
    resolveClose();
    await closePromise;

    const kept = useAppStore.getState().editorFiles.find((x) => x.key === clean.key);
    expect(kept).toBeDefined();
    expect(kept?.content).toBe("new while closing");
    expect(kept?.connectionState === "disconnected" || kept?.connectionState === "detached").toBe(true);
  });

  it("F01-T09: editing A while B is saving blocks app exit and refreshes guard list", async () => {
    const a = makeFile("t1", "/etc/a.conf", "a-v1", "a-v0");
    const b = makeFile("t1", "/etc/b.conf", "b-v1", "b-v0");
    useAppStore.setState({ editorFiles: [a, b], activeEditorKey: a.key, editorOpen: true });

    const onApproved = vi.fn();
    expect(useAppStore.getState().requestAppExit(onApproved)).toBe(true);

    let resolveB!: (v: { bytes_written: number; modified_secs: number }) => void;
    vi.mocked(api.sftpWriteText)
      .mockResolvedValueOnce({ bytes_written: 4, modified_secs: 101 })
      .mockReturnValueOnce(
        new Promise((res) => {
          resolveB = res;
        })
      );

    const resolvePromise = useAppStore.getState().resolveEditorGuard("save");
    // Wait a microtask so A completes and B starts saving
    await Promise.resolve();
    await Promise.resolve();
    useAppStore.getState().updateEditorContent(a.key, "a-v2-typed-while-b-saving");
    resolveB({ bytes_written: 4, modified_secs: 102 });
    await resolvePromise;

    expect(onApproved).toHaveBeenCalledTimes(0);
    const afterA = useAppStore.getState().editorFiles.find((x) => x.key === a.key);
    const afterB = useAppStore.getState().editorFiles.find((x) => x.key === b.key);
    expect(afterA?.content).toBe("a-v2-typed-while-b-saving");
    expect(afterB?.originalContent).toBe("b-v1");
    expect(useAppStore.getState().editorGuardRequest).not.toBeNull();
    expect(useAppStore.getState().editorGuardRequest?.affectedKeys).toContain(a.key);
  });

  it("F01-T11: conflict decision handles false/rejected/late responses without dropping active conflict", async () => {
    const cf1 = {
      conflict_id: "cf-1",
      transfer_id: "up-1",
      tab_id: "t1",
      direction: "upload" as const,
      remote_path: "/work/f.txt",
      local_path: "C:/f.txt",
      file_name: "f.txt",
      existing_size: 10,
      existing_mtime: 100,
      new_size: 20,
      target_changed: false,
      reason: null,
      can_apply_remaining: false,
    };
    const cf2 = { ...cf1, conflict_id: "cf-2", target_changed: true };
    useAppStore.setState({
      pendingConflicts: [cf1],
      transfers: [
        {
          id: "up-1",
          tabId: "t1",
          hostLabel: "prod",
          direction: "upload",
          fileName: "f.txt",
          isDir: false,
          remotePath: "/work/f.txt",
          localPath: "C:/f.txt",
          transferredBytes: 0,
          totalBytes: 20,
          speedBps: 0,
          status: "awaiting_decision",
          startedAt: 1,
        },
      ],
    });

    // Reject -> conflict must stay actionable (not silently dropped)
    vi.mocked(api.sftpResolveTransferConflict).mockRejectedValueOnce(new Error("ipc failed"));
    await useAppStore.getState().resolveTransferConflict(cf1, { action: "skip" });
    expect(useAppStore.getState().pendingConflicts.some((c) => c.conflict_id === "cf-1")).toBe(true);

    // Delayed response for cf-1 resolves after cf-2 arrives -> must NOT remove cf-2
    let resolveCf1!: (v: boolean) => void;
    vi.mocked(api.sftpResolveTransferConflict).mockReturnValueOnce(
      new Promise<boolean>((res) => {
        resolveCf1 = res;
      })
    );
    const p1 = useAppStore.getState().resolveTransferConflict(cf1, { action: "skip" });
    useAppStore.setState((s) => ({ pendingConflicts: [...s.pendingConflicts, cf2] }));
    resolveCf1(true);
    await p1;
    expect(useAppStore.getState().pendingConflicts.some((c) => c.conflict_id === "cf-2")).toBe(true);
  });

  it("F01-T12: terminal result with null backup_path clears stale backupPath and ignores late progress", async () => {
    let progressCb!: (p: any) => void;
    let resolveUpload!: (res: any) => void;
    vi.mocked(api.sftpUpload).mockImplementationOnce((_tab, _tid, _local, _dir, onProg) => {
      progressCb = onProg;
      return new Promise((res) => {
        resolveUpload = res;
      });
    });

    const uploadPromise = useAppStore.getState().enqueueUpload("t1", ["C:/a.conf"], "/etc", false);
    const tid = useAppStore.getState().transfers[0].id;

    // Emit committing event WITH .bak path
    progressCb({
      transfer_id: tid,
      direction: "upload",
      remote_path: "/etc/a.conf",
      local_path: "C:/a.conf",
      transferred_bytes: 10,
      total_bytes: 10,
      speed_bps: 100,
      done: false,
      cancelled: false,
      phase: "committing",
      backup_path: "/etc/.a.conf.nextshell.bak",
    });
    expect(useAppStore.getState().transfers[0].backupPath).toBe("/etc/.a.conf.nextshell.bak");

    // Resolve terminal result with backup_path: null
    resolveUpload({
      root_path: "/etc/a.conf",
      status: "completed",
      stats: { total_files: 1, succeeded: 1, skipped: 0, failed: 0, cancelled: 0 },
      message: null,
      backup_path: null,
      error_code: null,
    });
    await uploadPromise;
    expect(useAppStore.getState().transfers[0].backupPath).toBeUndefined();

    // Late stale progress event must NOT regress terminal state or resurrect backupPath
    progressCb({
      transfer_id: tid,
      direction: "upload",
      remote_path: "/etc/a.conf",
      local_path: "C:/a.conf",
      transferred_bytes: 5,
      total_bytes: 10,
      speed_bps: 0,
      done: false,
      cancelled: false,
      phase: "recovering",
      backup_path: "/etc/.a.conf.nextshell.bak",
    });
    expect(useAppStore.getState().transfers[0].status).toBe("completed");
    expect(useAppStore.getState().transfers[0].backupPath).toBeUndefined();

    // F02-V08 frontend propagation: intermediate unverified residue MUST survive terminal cleaned
    let progCb2!: (p: any) => void;
    let resUp2!: (res: any) => void;
    vi.mocked(api.sftpUpload).mockImplementationOnce((_tab, _tid, _local, _dir, onProg) => {
      progCb2 = onProg;
      return new Promise((res) => { resUp2 = res; });
    });
    const up2 = useAppStore.getState().enqueueUpload("t1", ["C:/batch"], "/etc", true);
    const tid2 = useAppStore.getState().transfers[0].id;
    progCb2({
      transfer_id: tid2,
      direction: "upload",
      remote_path: "/etc/batch/a.conf",
      local_path: "C:/batch",
      transferred_bytes: 5,
      total_bytes: 10,
      speed_bps: 100,
      done: false,
      cancelled: false,
      phase: "verifying",
      backup_path: "/etc/batch/.a.conf.nextshell.bak",
      backup_status: "unverified",
      cleanup_warning: "cleanup denied",
    });
    resUp2({
      root_path: "/etc/batch",
      status: "completed",
      stats: { total_files: 2, succeeded: 2, skipped: 0, failed: 0, cancelled: 0 },
      message: null,
      backup_path: null,
      backup_status: "cleaned",
      cleanup_warning: null,
      error_code: null,
    });
    await up2;
    const t2 = useAppStore.getState().transfers.find((x) => x.id === tid2)!;
    expect(t2.backupStatus).toBe("unverified");
    expect(t2.backupPath).toBe("/etc/batch/.a.conf.nextshell.bak");
    expect(t2.cleanupWarning).toContain("cleanup denied");
  });

  it("F01-T13: two same-name SSH sessions uploading to same path keep distinct host endpoints", async () => {
    const tA = makeTab("tab-a", "prod-server");
    tA.subtitle = "root@10.0.0.1:22";
    const tB = makeTab("tab-b", "prod-server");
    tB.subtitle = "deploy@10.0.0.2:2222";
    useAppStore.setState({ tabs: [tA, tB], activeTabId: "tab-a" });

    let cbA!: (p: any) => void;
    let cbB!: (p: any) => void;
    let resA!: (v: any) => void;
    let resB!: (v: any) => void;
    vi.mocked(api.sftpUpload)
      .mockImplementationOnce((_tab, _tid, _local, _dir, onProg) => {
        cbA = onProg;
        return new Promise((r) => { resA = r; });
      })
      .mockImplementationOnce((_tab, _tid, _local, _dir, onProg) => {
        cbB = onProg;
        return new Promise((r) => { resB = r; });
      });

    const pA = useAppStore.getState().enqueueUpload("tab-a", ["C:/nginx.conf"], "/etc", false);
    const pB = useAppStore.getState().enqueueUpload("tab-b", ["C:/nginx.conf"], "/etc", false);
    const tidA = useAppStore.getState().transfers.find((t) => t.tabId === "tab-a")!.id;
    const tidB = useAppStore.getState().transfers.find((t) => t.tabId === "tab-b")!.id;

    cbA({
      transfer_id: tidA, direction: "upload", remote_path: "/etc/nginx.conf", local_path: "C:/nginx.conf",
      transferred_bytes: 0, total_bytes: 100, speed_bps: 0, done: false, cancelled: false,
      phase: "awaiting_decision",
      conflict: {
        conflict_id: "cf-a", transfer_id: tidA, tab_id: "tab-a", direction: "upload",
        remote_path: "/etc/nginx.conf", local_path: "C:/nginx.conf", file_name: "nginx.conf",
        existing_size: 50, existing_mtime: 100, new_size: 100, target_changed: false, can_apply_remaining: false,
      },
    });
    // Switch active tab to tab-b before tab-b conflict arrives
    useAppStore.getState().setActiveTab("tab-b");
    cbB({
      transfer_id: tidB, direction: "upload", remote_path: "/etc/nginx.conf", local_path: "C:/nginx.conf",
      transferred_bytes: 0, total_bytes: 100, speed_bps: 0, done: false, cancelled: false,
      phase: "awaiting_decision",
      conflict: {
        conflict_id: "cf-b", transfer_id: tidB, tab_id: "tab-b", direction: "upload",
        remote_path: "/etc/nginx.conf", local_path: "C:/nginx.conf", file_name: "nginx.conf",
        existing_size: 60, existing_mtime: 101, new_size: 100, target_changed: false, can_apply_remaining: false,
      },
    });

    const conflicts = useAppStore.getState().pendingConflicts;
    expect(conflicts).toHaveLength(2);
    expect(conflicts.find((c) => c.conflict_id === "cf-a")?.host_endpoint).toBe("root@10.0.0.1:22");
    expect(conflicts.find((c) => c.conflict_id === "cf-b")?.host_endpoint).toBe("deploy@10.0.0.2:2222");

    // Skip conflict A -> must ONLY resolve tab-a and leave tab-b conflict intact!
    vi.mocked(api.sftpResolveTransferConflict).mockResolvedValueOnce(true);
    await useAppStore.getState().resolveTransferConflict(conflicts[0], { action: "skip" });
    expect(api.sftpResolveTransferConflict).toHaveBeenCalledWith("tab-a", tidA, "cf-a", { action: "skip" });
    expect(useAppStore.getState().pendingConflicts).toHaveLength(1);
    expect(useAppStore.getState().pendingConflicts[0].conflict_id).toBe("cf-b");

    resA({ root_path: "/etc/nginx.conf", status: "skipped", stats: { total_files: 1, succeeded: 0, skipped: 1, failed: 0, cancelled: 0 }, message: null, backup_path: null, error_code: null });
    resB({ root_path: "/etc/nginx.conf", status: "completed", stats: { total_files: 1, succeeded: 1, skipped: 0, failed: 0, cancelled: 0 }, message: null, backup_path: null, error_code: null });
    await Promise.all([pA, pB]);
  });

  it("F01-T08b: discarding old version does NOT cover newer typing before exit", async () => {
    const f = makeFile("t1", "/etc/d.conf", "old-dirty", "orig");
    useAppStore.setState({ editorFiles: [f], activeEditorKey: f.key, editorOpen: true });
    const onApproved = vi.fn();
    useAppStore.getState().requestAppExit(onApproved);
    // User types newer text AFTER the discard confirmation opened
    useAppStore.getState().updateEditorContent(f.key, "newer-after-dialog");
    await useAppStore.getState().resolveEditorGuard("discard");
    expect(onApproved).toHaveBeenCalledTimes(0);
    expect(useAppStore.getState().editorFiles[0].content).toBe("newer-after-dialog");
    expect(useAppStore.getState().editorGuardRequest).not.toBeNull();
  });

  // -------- F02 Permanent Regression Tests (V02, V05, V06, V07) --------

  it("F02-V02: stale reload-discard confirmation never overwrites newer edits (0 reads)", async () => {
    const a = makeFile("t1", "/etc/reload.conf", "change1", "base", { instanceId: "inst-1" });
    useAppStore.setState({ editorFiles: [a], activeEditorKey: a.key, editorOpen: true });

    let readCount = 0;
    vi.mocked(api.sftpReadText).mockImplementation(async () => {
      readCount++;
      return { path: "/etc/reload.conf", content: "server", size: 6, modified_secs: 20 };
    });

    await useAppStore.getState().reloadEditorFile(a.key);
    expect(useAppStore.getState().editorGuardRequest?.action).toBe("reload-editor-file");
    const reqBefore = useAppStore.getState().editorGuardRequest!.id;

    // User types change2 AFTER reload prompt opened
    useAppStore.getState().updateEditorContent(a.key, "change2");
    await useAppStore.getState().resolveEditorGuard("discard");

    expect(readCount).toBe(0);
    expect(useAppStore.getState().editorFiles[0].content).toBe("change2");
    expect(useAppStore.getState().editorFiles[0].contentRev).toBe(2);
    expect(useAppStore.getState().editorGuardRequest).not.toBeNull();
    expect(useAppStore.getState().editorGuardRequest?.id).not.toBe(reqBefore);

    // Re-confirming against the fresh prompt now succeeds normally
    await useAppStore.getState().resolveEditorGuard("discard");
    expect(readCount).toBe(1);
    expect(useAppStore.getState().editorFiles[0].content).toBe("server");
    expect(useAppStore.getState().editorGuardRequest).toBeNull();
  });

  it("F02-V02b: reload discards stale remote result when file reopened with new instanceId", async () => {
    const a = makeFile("t1", "/etc/reopen.conf", "v1", "base", { instanceId: "inst-old" });
    useAppStore.setState({ editorFiles: [a], activeEditorKey: a.key, editorOpen: true });

    let resolveRead!: (v: { path: string; content: string; size: number; modified_secs: number }) => void;
    vi.mocked(api.sftpReadText).mockReturnValueOnce(
      new Promise((res) => {
        resolveRead = res;
      })
    );

    await useAppStore.getState().reloadEditorFile(a.key);
    const p = useAppStore.getState().resolveEditorGuard("discard");

    // Simulate same path closed and reopened as a brand new buffer instance while read is in flight
    const reopened = makeFile("t1", "/etc/reopen.conf", "fresh-new-instance", "base", {
      instanceId: "inst-new",
      contentRev: 1,
    });
    useAppStore.setState({ editorFiles: [reopened], activeEditorKey: reopened.key });
    resolveRead({ path: "/etc/reopen.conf", content: "stale-server", size: 12, modified_secs: 99 });
    await p;

    expect(useAppStore.getState().editorFiles[0].instanceId).toBe("inst-new");
    expect(useAppStore.getState().editorFiles[0].content).toBe("fresh-new-instance");
  });

  it("F02-V05: aborted keep-draft close/reconnect never detaches A when B gets dirty", async () => {
    const a = makeFile("t1", "/etc/a.conf", "change1", "base", { instanceId: "a-1" });
    const b = makeFile("t1", "/etc/b.conf", "base", "base", { instanceId: "b-1" });
    useAppStore.setState({ editorFiles: [a, b], activeEditorKey: a.key, editorOpen: true });

    // Close path
    await useAppStore.getState().closeTab("t1");
    useAppStore.getState().updateEditorContent(b.key, "newer B");
    await useAppStore.getState().resolveEditorGuard("keep-draft");

    expect(api.terminalClose).toHaveBeenCalledTimes(0);
    expect(useAppStore.getState().tabs.some((t) => t.id === "t1")).toBe(true);
    expect(useAppStore.getState().editorFiles.find((x) => x.key === a.key)?.connectionState).toBe("connected");
    expect(useAppStore.getState().editorFiles.find((x) => x.key === b.key)?.content).toBe("newer B");
    expect(useAppStore.getState().editorGuardRequest?.affectedKeys).toContain(b.key);

    // Reconnect path
    useAppStore.setState({ editorGuardRequest: null });
    await useAppStore.getState().reconnectTab("t1");
    useAppStore.getState().updateEditorContent(b.key, "newer B reconnect");
    await useAppStore.getState().resolveEditorGuard("keep-draft");

    expect(api.terminalClose).toHaveBeenCalledTimes(0);
    expect(api.openSshTerminal).toHaveBeenCalledTimes(0);
    expect(useAppStore.getState().editorFiles.find((x) => x.key === a.key)?.connectionState).toBe("connected");
    expect(useAppStore.getState().editorFiles.find((x) => x.key === b.key)?.content).toBe("newer B reconnect");

    // requestAppExit must NOT overwrite an active non-exit guard request (especially busy=true)
    const activeGuard = useAppStore.getState().editorGuardRequest!;
    useAppStore.setState({ editorGuardRequest: { ...activeGuard, busy: true } });
    const exitApproved = vi.fn();
    const blocked = useAppStore.getState().requestAppExit(exitApproved);
    expect(blocked).toBe(true);
    expect(exitApproved).toHaveBeenCalledTimes(0);
    expect(useAppStore.getState().editorGuardRequest?.id).toBe(activeGuard.id);
    expect(useAppStore.getState().editorGuardRequest?.action).toBe("reconnect-terminal");
    expect(useAppStore.getState().editorGuardRequest?.busy).toBe(true);
  });

  it("F02-V06: backend returning false removes expired conflict A so B is actionable", async () => {
    const cfA = {
      conflict_id: "cf-A",
      transfer_id: "T",
      tab_id: "t1",
      direction: "upload" as const,
      remote_path: "/work/f.txt",
      local_path: "C:/f.txt",
      file_name: "f.txt",
      existing_size: 10,
      existing_mtime: 100,
      new_size: 20,
      target_changed: false,
      reason: null,
      can_apply_remaining: false,
    };
    const cfB = { ...cfA, conflict_id: "cf-B", target_changed: true };
    useAppStore.setState({
      pendingConflicts: [cfA, cfB],
      submittingConflictIds: {},
      transfers: [
        {
          id: "T",
          tabId: "t1",
          hostLabel: "prod",
          direction: "upload",
          fileName: "f.txt",
          isDir: false,
          remotePath: "/work/f.txt",
          localPath: "C:/f.txt",
          transferredBytes: 0,
          totalBytes: 20,
          speedBps: 0,
          status: "awaiting_decision",
          startedAt: 1,
        },
      ],
    });

    vi.mocked(api.sftpResolveTransferConflict).mockResolvedValueOnce(false);
    await useAppStore.getState().resolveTransferConflict(cfA, { action: "skip" });

    expect(useAppStore.getState().pendingConflicts.map((c) => c.conflict_id)).toEqual(["cf-B"]);
  });

  it("F02-V07: late accepted conflict response never regresses transferring or terminal task", async () => {
    const cfA = {
      conflict_id: "cf-A",
      transfer_id: "T",
      tab_id: "t1",
      direction: "upload" as const,
      remote_path: "/work/f.txt",
      local_path: "C:/f.txt",
      file_name: "f.txt",
      existing_size: 10,
      existing_mtime: 100,
      new_size: 20,
      target_changed: false,
      reason: null,
      can_apply_remaining: false,
    };
    useAppStore.setState({
      pendingConflicts: [cfA],
      submittingConflictIds: {},
      transfers: [
        {
          id: "T",
          tabId: "t1",
          hostLabel: "prod",
          direction: "upload",
          fileName: "f.txt",
          isDir: false,
          remotePath: "/work/f.txt",
          localPath: "C:/f.txt",
          transferredBytes: 0,
          totalBytes: 20,
          speedBps: 0,
          status: "awaiting_decision",
          startedAt: 1,
        },
      ],
    });

    let respond!: (v: boolean) => void;
    vi.mocked(api.sftpResolveTransferConflict).mockReturnValueOnce(
      new Promise<boolean>((r) => {
        respond = r;
      })
    );
    const pending = useAppStore.getState().resolveTransferConflict(cfA, { action: "overwrite" });
    useAppStore.setState({
      pendingConflicts: [],
      transfers: [{ ...useAppStore.getState().transfers[0], status: "transferring" }],
    });
    respond(true);
    await pending;

    expect(useAppStore.getState().transfers[0].status).toBe("transferring");
  });

  // -------- F03 Permanent Regression Tests (A04-T11, F03-V02d, F03-V03, F03-V04) --------

  it("A04-T11: unexpected SSH exit/error events keep editable offline drafts and block writes", async () => {
    const handlers: Array<(evt: any) => void> = [];
    vi.mocked(api.openSshTerminal)
      .mockImplementationOnce(async (_sid, _cols, _rows, _accept, onEvent) => {
        handlers.push(onEvent);
        return { tab_id: "ssh-live-1", protocol: "ssh", title: "prod-1", subtitle: "root@10.0.0.1:22" };
      })
      .mockImplementationOnce(async (_sid, _cols, _rows, _accept, onEvent) => {
        handlers.push(onEvent);
        return { tab_id: "ssh-live-2", protocol: "ssh", title: "prod-2", subtitle: "root@10.0.0.2:22" };
      });
    const s1Cfg = {
      id: "s1",
      group_id: "g1",
      name: "prod-1",
      host: "10.0.0.1",
      port: 22,
      username: "root",
      auth_kind: "password",
      keepalive_secs: 30,
      auto_monitor: false,
      tags: [],
    } as any;
    const s2Cfg = {
      id: "s2",
      group_id: "g1",
      name: "prod-2",
      host: "10.0.0.2",
      port: 22,
      username: "root",
      auth_kind: "password",
      keepalive_secs: 30,
      auto_monitor: false,
      tags: [],
    } as any;
    vi.mocked(api.listSessions).mockResolvedValue([s1Cfg, s2Cfg]);
    useAppStore.setState({
      sessions: [s1Cfg, s2Cfg],
      editorFiles: [],
      tabs: [],
    });

    await useAppStore.getState().openSshTab("s1");
    const f1 = makeFile("ssh-live-1", "/etc/exit.conf", "unsaved-exit", "orig");
    useAppStore.setState({ editorFiles: [f1], activeEditorKey: f1.key, editorOpen: true });
    handlers[0]({ kind: "exit", code: 255, reason: "network drop" });

    expect(useAppStore.getState().tabs.find((t) => t.id === "ssh-live-1")?.status).toBe("closed");
    const afterExit = useAppStore.getState().editorFiles.find((x) => x.key === f1.key)!;
    expect(afterExit.connectionState).toBe("disconnected");
    useAppStore.getState().updateEditorContent(f1.key, "still-editable-after-exit");
    const saveRes1 = await useAppStore.getState().saveEditorFile(f1.key);
    expect(saveRes1.status).toBe("disconnected");
    expect(api.sftpWriteText).toHaveBeenCalledTimes(0);

    await useAppStore.getState().openSshTab("s2");
    const f2 = makeFile("ssh-live-2", "/etc/err.conf", "unsaved-err", "orig");
    useAppStore.setState((s) => ({ editorFiles: [...s.editorFiles, f2], activeEditorKey: f2.key }));
    handlers[1]({ kind: "error", message: "ssh reset" });

    expect(useAppStore.getState().tabs.find((t) => t.id === "ssh-live-2")?.status).toBe("error");
    const afterErr = useAppStore.getState().editorFiles.find((x) => x.key === f2.key)!;
    expect(afterErr.connectionState).toBe("disconnected");
    const saveRes2 = await useAppStore.getState().saveEditorFile(f2.key);
    expect(saveRes2.status).toBe("disconnected");
    expect(api.sftpWriteText).toHaveBeenCalledTimes(0);
  });

  it("F03-V02: normal protected overwrite converges active -> cleaned while residual statuses stay sticky", async () => {
    let progCb!: (p: any) => void;
    let resUp!: (res: any) => void;
    vi.mocked(api.sftpUpload).mockImplementationOnce((_tab, _tid, _local, _dir, onProg) => {
      progCb = onProg;
      return new Promise((res) => { resUp = res; });
    });

    const p = useAppStore.getState().enqueueUpload("t1", ["C:/ok.conf"], "/etc", false);
    const tid = useAppStore.getState().transfers[0].id;
    progCb({
      transfer_id: tid, direction: "upload", remote_path: "/etc/ok.conf", local_path: "C:/ok.conf",
      transferred_bytes: 10, total_bytes: 10, speed_bps: 100, done: false, cancelled: false,
      phase: "committing", backup_path: "/etc/.ok.conf.nextshell.bak", backup_status: "active",
    });
    expect(useAppStore.getState().transfers[0].backupStatus).toBe("active");

    resUp({
      root_path: "/etc/ok.conf",
      status: "completed",
      stats: { total_files: 1, succeeded: 1, skipped: 0, failed: 0, cancelled: 0 },
      message: null,
      backup_path: null,
      backup_status: "cleaned",
      cleanup_warning: null,
      error_code: null,
    });
    await p;
    const tDone = useAppStore.getState().transfers.find((x) => x.id === tid)!;
    expect(tDone.backupStatus).toBe("cleaned");
    expect(tDone.backupPath).toBeUndefined();

    // Residual `preserved` must NOT be overwritten by a subsequent `cleaned`!
    let progCb2!: (p: any) => void;
    let resUp2!: (res: any) => void;
    vi.mocked(api.sftpUpload).mockImplementationOnce((_tab, _tid, _local, _dir, onProg) => {
      progCb2 = onProg;
      return new Promise((res) => { resUp2 = res; });
    });
    const p2 = useAppStore.getState().enqueueUpload("t1", ["C:/keep.conf"], "/etc", false);
    const tid2 = useAppStore.getState().transfers[0].id;
    progCb2({
      transfer_id: tid2, direction: "upload", remote_path: "/etc/keep.conf", local_path: "C:/keep.conf",
      transferred_bytes: 10, total_bytes: 10, speed_bps: 100, done: false, cancelled: false,
      phase: "verifying", backup_path: "/etc/.keep.conf.nextshell.bak", backup_status: "preserved",
      cleanup_warning: "kept for manual recovery",
    });
    resUp2({
      root_path: "/etc/keep.conf",
      status: "completed",
      stats: { total_files: 1, succeeded: 1, skipped: 0, failed: 0, cancelled: 0 },
      message: null,
      backup_path: null,
      backup_status: "cleaned",
      cleanup_warning: null,
      error_code: null,
    });
    await p2;
    const tPreserved = useAppStore.getState().transfers.find((x) => x.id === tid2)!;
    expect(tPreserved.backupStatus).toBe("preserved");
    expect(tPreserved.backupPath).toBe("/etc/.keep.conf.nextshell.bak");
    expect(tPreserved.cleanupWarning).toContain("kept for manual recovery");
  });

  it("F03-V03: solo expired conflict leaves pendingConflicts empty and exits modal-less awaiting_decision", async () => {
    const cfSolo = {
      conflict_id: "cf-solo",
      transfer_id: "T-solo",
      tab_id: "t1",
      direction: "upload" as const,
      remote_path: "/work/solo.txt",
      local_path: "C:/solo.txt",
      file_name: "solo.txt",
      existing_size: 10,
      existing_mtime: 100,
      new_size: 20,
      target_changed: false,
      reason: null,
      can_apply_remaining: false,
    };
    useAppStore.setState({
      pendingConflicts: [cfSolo],
      submittingConflictIds: {},
      transfers: [
        {
          id: "T-solo",
          tabId: "t1",
          hostLabel: "prod",
          direction: "upload",
          fileName: "solo.txt",
          isDir: false,
          remotePath: "/work/solo.txt",
          localPath: "C:/solo.txt",
          transferredBytes: 0,
          totalBytes: 20,
          speedBps: 0,
          status: "awaiting_decision",
          startedAt: 1,
        },
      ],
    });
    vi.mocked(api.sftpResolveTransferConflict).mockResolvedValueOnce(false);
    await useAppStore.getState().resolveTransferConflict(cfSolo, { action: "skip" });

    expect(useAppStore.getState().pendingConflicts).toHaveLength(0);
    expect(useAppStore.getState().transfers[0].status).not.toBe("awaiting_decision");
  });

  it("F03-V04: resolveEditorGuard rejects stale button callback bound to superseded requestId", async () => {
    const a = makeFile("t1", "/etc/r1.conf", "edit1", "base", { instanceId: "r1" });
    useAppStore.setState({ editorFiles: [a], activeEditorKey: a.key, editorOpen: true });

    let readCount = 0;
    vi.mocked(api.sftpReadText).mockImplementation(async () => {
      readCount++;
      return { path: "/etc/r1.conf", content: "server-v2", size: 9, modified_secs: 55 };
    });

    await useAppStore.getState().reloadEditorFile(a.key);
    const guard1Id = useAppStore.getState().editorGuardRequest!.id;

    // Trigger refresh to a brand-new guard request (guard-2)
    useAppStore.getState().updateEditorContent(a.key, "edit2");
    await useAppStore.getState().resolveEditorGuard("discard", guard1Id);
    const guard2Id = useAppStore.getState().editorGuardRequest!.id;
    expect(guard2Id).not.toBe(guard1Id);
    expect(readCount).toBe(0);

    // Late stale callback carrying guard-1 ID MUST be ignored and leave guard-2 untouched!
    await useAppStore.getState().resolveEditorGuard("discard", guard1Id);
    expect(readCount).toBe(0);
    expect(useAppStore.getState().editorGuardRequest?.id).toBe(guard2Id);
    expect(useAppStore.getState().editorFiles[0].content).toBe("edit2");

    // Passing current guard-2 ID executes cleanly
    await useAppStore.getState().resolveEditorGuard("discard", guard2Id);
    expect(readCount).toBe(1);
    expect(useAppStore.getState().editorFiles[0].content).toBe("server-v2");
    expect(useAppStore.getState().editorGuardRequest).toBeNull();
  });

  // -------- F04 Permanent Regression Tests (F04-V02, F04-V03, F04-V04) --------

  it("F04-V02: batch-save guard refresh always mints a new requestId and invalidates old callbacks", async () => {
    // Subcase 1: A saves first, B hangs, A gets edited to A2-DIRTY, B completes -> new guard ID!
    const a = makeFile("t1", "/etc/a.conf", "a1", "a0", { instanceId: "a-1" });
    const b = makeFile("t1", "/etc/b.conf", "b1", "b0", { instanceId: "b-1" });
    useAppStore.setState({ editorFiles: [a, b], activeEditorKey: a.key, editorOpen: true });

    let finishB!: (v: { bytes_written: number; modified_secs: number }) => void;
    let writes = 0;
    vi.mocked(api.sftpWriteText)
      .mockImplementationOnce(async () => {
        writes++;
        return { bytes_written: 2, modified_secs: 11 };
      })
      .mockImplementationOnce(() => {
        writes++;
        return new Promise((r) => {
          finishB = r;
        });
      });

    const onApproved = vi.fn();
    useAppStore.getState().requestAppExit(onApproved);
    const guardX = useAppStore.getState().editorGuardRequest!.id;

    const savePromise = useAppStore.getState().resolveEditorGuard("save", guardX);
    await Promise.resolve();
    await Promise.resolve();
    useAppStore.getState().updateEditorContent(a.key, "A2-DIRTY");
    finishB({ bytes_written: 2, modified_secs: 12 });
    await savePromise;

    const guardY = useAppStore.getState().editorGuardRequest?.id;
    expect(guardY).toBeDefined();
    expect(guardY).not.toBe(guardX);
    expect(onApproved).toHaveBeenCalledTimes(0);

    // ALL stale callbacks carrying guardX must be completely ignored!
    const writesBeforeStale = writes;
    await useAppStore.getState().resolveEditorGuard("discard", guardX);
    await useAppStore.getState().resolveEditorGuard("save", guardX);
    await useAppStore.getState().resolveEditorGuard("cancel", guardX);
    expect(onApproved).toHaveBeenCalledTimes(0);
    expect(writes).toBe(writesBeforeStale);
    expect(useAppStore.getState().editorGuardRequest?.id).toBe(guardY);
    expect(useAppStore.getState().editorFiles.find((f) => f.key === a.key)?.content).toBe("A2-DIRTY");

    // Subcase 2: First-round save failure, newly opened dirty file, clean file turned dirty -> new IDs!
    vi.mocked(api.sftpWriteText).mockRejectedValueOnce({ code: "general", message: "io fail" });
    await useAppStore.getState().resolveEditorGuard("save", guardY);
    const guardFailId = useAppStore.getState().editorGuardRequest!.id;
    expect(guardFailId).not.toBe(guardY);
    await useAppStore.getState().resolveEditorGuard("discard", guardY);
    expect(useAppStore.getState().editorGuardRequest?.id).toBe(guardFailId);
    expect(onApproved).toHaveBeenCalledTimes(0);

    const clean = makeFile("t1", "/etc/clean.conf", "c0", "c0", { instanceId: "c-1" });
    useAppStore.setState((s) => ({ editorFiles: [...s.editorFiles, clean] }));
    vi.mocked(api.sftpWriteText).mockImplementationOnce(async () => {
      // During save of A, clean becomes dirty AND a brand-new dirty file appears!
      useAppStore.getState().updateEditorContent(clean.key, "c1-dirty");
      const extra = makeFile("t1", "/etc/extra.conf", "x1", "x0", { instanceId: "x-1" });
      useAppStore.setState((s) => ({ editorFiles: [...s.editorFiles, extra] }));
      return { bytes_written: 8, modified_secs: 22 };
    });
    await useAppStore.getState().resolveEditorGuard("save", guardFailId);
    const guardAfterNew = useAppStore.getState().editorGuardRequest!.id;
    expect(guardAfterNew).not.toBe(guardFailId);
    expect(onApproved).toHaveBeenCalledTimes(0);
    await useAppStore.getState().resolveEditorGuard("discard", guardFailId);
    expect(onApproved).toHaveBeenCalledTimes(0);
    expect(useAppStore.getState().editorGuardRequest?.id).toBe(guardAfterNew);

    // Only the latest ID executes once!
    await useAppStore.getState().resolveEditorGuard("discard", guardAfterNew);
    expect(onApproved).toHaveBeenCalledTimes(1);
    await useAppStore.getState().resolveEditorGuard("discard", guardAfterNew);
    expect(onApproved).toHaveBeenCalledTimes(1);
  });

  it("F04-V03: stale save responses from closed/reopened instance never pollute new instance", async () => {
    const oldInst = makeFile("t1", "/etc/same.conf", "a1", "a0", {
      instanceId: "inst-old",
      modifiedSecs: 20,
    });
    useAppStore.setState({ editorFiles: [oldInst], activeEditorKey: oldInst.key, editorOpen: true });

    // Subcase 1: Late SUCCESS from old instance after reopen
    let resolveOldSuccess!: (v: { bytes_written: number; modified_secs: number }) => void;
    vi.mocked(api.sftpWriteText).mockReturnValueOnce(
      new Promise((r) => {
        resolveOldSuccess = r;
      })
    );
    const oldSaveP = useAppStore.getState().saveEditorFile(oldInst.key);
    // Abandon & close old instance, then reopen same path as brand-new instance
    useAppStore.getState().closeEditorFile(oldInst.key, true);
    vi.mocked(api.sftpReadText).mockResolvedValueOnce({
      path: "/etc/same.conf",
      content: "reopened",
      size: 8,
      modified_secs: 99,
    });
    await useAppStore.getState().openRemoteEditorFile("t1", "/etc/same.conf");
    const newInst = useAppStore.getState().editorFiles[0];
    expect(newInst.instanceId).not.toBe("inst-old");
    // User edits new instance to the exact same text `a1` that old save carried!
    useAppStore.getState().updateEditorContent(newInst.key, "a1");

    resolveOldSuccess({ bytes_written: 2, modified_secs: 21 });
    await oldSaveP;

    const afterLateSuccess = useAppStore.getState().editorFiles[0];
    expect(afterLateSuccess.originalContent).toBe("reopened");
    expect(afterLateSuccess.modifiedSecs).toBe(99);
    expect(afterLateSuccess.savedRev).toBe(0);
    expect(afterLateSuccess.saving).toBe(false);
    // Closing new instance MUST trigger guard modal (never silently drop unsaved `a1`!)
    useAppStore.getState().closeEditorFile(newInst.key);
    expect(useAppStore.getState().editorGuardRequest?.action).toBe("close-editor-file");
    await useAppStore.getState().resolveEditorGuard("cancel", useAppStore.getState().editorGuardRequest!.id);

    // Subcase 2: Late FAILURE, late CONFLICT, and interleaving with NEW instance in-flight save!
    let rejectOldFail!: (e: unknown) => void;
    vi.mocked(api.sftpWriteText).mockReturnValueOnce(
      new Promise((_res, rej) => {
        rejectOldFail = rej;
      })
    );
    const oldFailP = useAppStore.getState().saveEditorFile(newInst.key);
    useAppStore.getState().closeEditorFile(newInst.key, true);
    vi.mocked(api.sftpReadText).mockResolvedValueOnce({
      path: "/etc/same.conf",
      content: "reopened-2",
      size: 10,
      modified_secs: 120,
    });
    await useAppStore.getState().openRemoteEditorFile("t1", "/etc/same.conf");
    const inst3 = useAppStore.getState().editorFiles[0];
    useAppStore.getState().updateEditorContent(inst3.key, "new-in-flight");

    let resolveInst3Save!: (v: { bytes_written: number; modified_secs: number }) => void;
    vi.mocked(api.sftpWriteText).mockReturnValueOnce(
      new Promise((r) => {
        resolveInst3Save = r;
      })
    );
    const inst3SaveP = useAppStore.getState().saveEditorFile(inst3.key);
    expect(useAppStore.getState().editorFiles[0].saving).toBe(true);

    // Old failure arrives while inst3's save is still in flight -> must NOT flip saving=false!
    rejectOldFail({ code: "remote_conflict", message: "stale conflict", remote_mtime: 55 });
    await oldFailP;
    expect(useAppStore.getState().editorFiles[0].saving).toBe(true);
    expect(useAppStore.getState().editorFiles[0].conflictMtime).toBeUndefined();

    // User types while inst3 save is still in flight (A04-T15 preserved!)
    useAppStore.getState().updateEditorContent(inst3.key, "new-plus-typing");
    resolveInst3Save({ bytes_written: 13, modified_secs: 125 });
    const inst3Res = await inst3SaveP;
    expect(inst3Res.status).toBe("saved");
    const final3 = useAppStore.getState().editorFiles[0];
    expect(final3.saving).toBe(false);
    expect(final3.originalContent).toBe("new-in-flight");
    expect(final3.content).toBe("new-plus-typing");
    expect(final3.modifiedSecs).toBe(125);
  });

  it("F04-V04: file reverted to original before exit request does not block save-all-and-exit", async () => {
    const a = makeFile("t1", "/etc/a.conf", "a1", "a0", { instanceId: "a-1" });
    const b = makeFile("t1", "/etc/b.conf", "b0", "b0", {
      instanceId: "b-1",
      contentRev: 2,
      savedRev: 0,
    });
    useAppStore.setState({ editorFiles: [a, b], activeEditorKey: a.key, editorOpen: true });

    let writeCount = 0;
    vi.mocked(api.sftpWriteText).mockImplementation(async () => {
      writeCount++;
      return { bytes_written: 2, modified_secs: 50 };
    });

    const onApproved = vi.fn();
    useAppStore.getState().requestAppExit(onApproved);
    await useAppStore.getState().resolveEditorGuard("save", useAppStore.getState().editorGuardRequest!.id);

    expect(writeCount).toBe(1);
    expect(onApproved).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().editorGuardRequest).toBeNull();

    // Control: if B is genuinely edited during A's save (not reverted), exit IS blocked!
    const a2 = makeFile("t1", "/etc/a.conf", "a2", "a0", { instanceId: "a-2" });
    const b2 = makeFile("t1", "/etc/b.conf", "b0", "b0", {
      instanceId: "b-2",
      contentRev: 2,
      savedRev: 0,
    });
    useAppStore.setState({ editorFiles: [a2, b2], activeEditorKey: a2.key, editorOpen: true });
    vi.mocked(api.sftpWriteText).mockImplementationOnce(async () => {
      useAppStore.getState().updateEditorContent(b2.key, "b2-real-edit");
      return { bytes_written: 2, modified_secs: 60 };
    });
    const onApproved2 = vi.fn();
    useAppStore.getState().requestAppExit(onApproved2);
    await useAppStore.getState().resolveEditorGuard("save", useAppStore.getState().editorGuardRequest!.id);
    expect(onApproved2).toHaveBeenCalledTimes(0);
    expect(useAppStore.getState().editorGuardRequest).not.toBeNull();
    expect(useAppStore.getState().editorGuardRequest!.affectedKeys).toContain(b2.key);
  });

  // The UI now blocks background typing. Keep exercising asynchronous changes
  // directly at the Store boundary while the second remote write is pending.
  it.each(["clean", "new", "already-saved"] as const)(
    "B01-T07: %s file changes during batch save require fresh approval and only one extra write",
    async (scenario) => {
      const a = makeFile("t1", "/a", "a1", "a0", { instanceId: "a" });
      const b = makeFile("t1", "/b", "b1", "b0", { instanceId: "b" });
      const c = makeFile(scenario === "new" ? "t2" : "t1", "/c", "c0", "c0", { instanceId: "c" });
      useAppStore.setState({ editorFiles: scenario === "clean" ? [a, b, c] : [a, b] });
      const approved = vi.fn();
      const write = vi.mocked(api.sftpWriteText);
      const writes = () => write.mock.calls.map(([tab, path, content]) => [tab, path, content]);
      const first = [["t1", "/a", "a1"], ["t1", "/b", "b1"]];
      let started!: () => void;
      const writingB = new Promise<void>((resolve) => { started = resolve; });
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      write.mockResolvedValueOnce({ bytes_written: 2, modified_secs: 101 })
        .mockImplementationOnce(async () => {
          started();
          await waiting;
          return { bytes_written: 2, modified_secs: 102 };
        })
        .mockResolvedValueOnce({ bytes_written: 2, modified_secs: 103 });

      const state = useAppStore.getState;
      state().requestAppExit(approved);
      const initial = state().editorGuardRequest!.id;
      const pending = state().resolveEditorGuard("save", initial);
      await writingB;
      const target = scenario === "already-saved" ? a : c;
      const latest = target === a ? "a2" : "c2";
      if (scenario === "new") useAppStore.setState((s) => ({ editorFiles: [...s.editorFiles, c] }));
      state().updateEditorContent(target.key, latest);
      release();
      await pending;

      const next = state().editorGuardRequest!;
      expect(next.id).not.toBe(initial);
      expect(next.affectedKeys).toEqual([target.key]);
      expect(state().editorFiles.find((f) => f.key === target.key)).toMatchObject({
        content: latest, originalContent: target === a ? "a1" : "c0",
      });
      await state().resolveEditorGuard("discard", initial);
      await state().resolveEditorGuard("save", initial);
      expect(writes()).toEqual(first);
      expect(approved).not.toHaveBeenCalled();
      await state().resolveEditorGuard("save", next.id);
      await state().resolveEditorGuard("save", next.id);
      expect(writes()).toEqual([...first, [target.tabId, target.path, latest]]);
      expect(approved).toHaveBeenCalledTimes(1);
      expect(state().editorGuardRequest).toBeNull();
    }
  );

  // -------- F05 Permanent Regression Test (F05-V01) --------

  it("F05-V01: queued dirty file edited mid-batch skips auto-save in both file orders", async () => {
    // Order 1: B first, A second -> B edited b1 -> b2 while B is saving
    const b1 = makeFile("t1", "/etc/b.conf", "b1", "b0", { instanceId: "b-order1" });
    const a1 = makeFile("t1", "/etc/a.conf", "a1", "a0", { instanceId: "a-order1" });
    useAppStore.setState({ editorFiles: [b1, a1], activeEditorKey: b1.key, editorOpen: true });

    const ipcWrites1: string[] = [];
    let finishB1!: (v: { bytes_written: number; modified_secs: number }) => void;
    vi.mocked(api.sftpWriteText)
      .mockImplementationOnce((_tab, path, content) => {
        ipcWrites1.push(`${path}=${content}`);
        return new Promise((r) => {
          finishB1 = r;
        });
      })
      .mockImplementationOnce(async (_tab, path, content) => {
        ipcWrites1.push(`${path}=${content}`);
        return { bytes_written: content.length, modified_secs: 20 };
      });

    const onApproved1 = vi.fn();
    useAppStore.getState().requestAppExit(onApproved1);
    const guard1 = useAppStore.getState().editorGuardRequest!.id;
    const p1 = useAppStore.getState().resolveEditorGuard("save", guard1);
    await Promise.resolve();
    useAppStore.getState().updateEditorContent(b1.key, "b2");
    finishB1({ bytes_written: 2, modified_secs: 10 });
    await p1;

    expect(ipcWrites1).toEqual(["/etc/b.conf=b1", "/etc/a.conf=a1"]);
    expect(onApproved1).toHaveBeenCalledTimes(0);
    const guard1Next = useAppStore.getState().editorGuardRequest!;
    expect(guard1Next.id).not.toBe(guard1);
    expect(guard1Next.affectedKeys).toEqual([b1.key]);
    const b1After = useAppStore.getState().editorFiles.find((f) => f.key === b1.key)!;
    expect(b1After.content).toBe("b2");
    expect(b1After.originalContent).toBe("b1");
    expect(b1After.contentRev).toBe(2);
    expect(b1After.savedRev).toBe(1);
    await useAppStore.getState().resolveEditorGuard("discard", guard1);
    await useAppStore.getState().resolveEditorGuard("save", guard1);
    await useAppStore.getState().resolveEditorGuard("cancel", guard1);
    expect(onApproved1).toHaveBeenCalledTimes(0);
    expect(useAppStore.getState().editorGuardRequest?.id).toBe(guard1Next.id);

    // Order 2: A first, B second -> queued B edited b1 -> b2 while A is saving!
    const a2 = makeFile("t1", "/etc/a.conf", "a1", "a0", { instanceId: "a-order2" });
    const b2 = makeFile("t1", "/etc/b.conf", "b1", "b0", { instanceId: "b-order2" });
    useAppStore.setState({
      editorFiles: [a2, b2],
      activeEditorKey: b2.key,
      editorOpen: true,
      editorGuardRequest: null,
    });

    const ipcWrites2: string[] = [];
    let finishA2!: (v: { bytes_written: number; modified_secs: number }) => void;
    vi.mocked(api.sftpWriteText)
      .mockImplementationOnce((_tab, path, content) => {
        ipcWrites2.push(`${path}=${content}`);
        return new Promise((r) => {
          finishA2 = r;
        });
      })
      .mockImplementationOnce(async (_tab, path, content) => {
        ipcWrites2.push(`${path}=${content}`);
        return { bytes_written: content.length, modified_secs: 30 };
      });

    const onApproved2 = vi.fn();
    useAppStore.getState().requestAppExit(onApproved2);
    const guard2 = useAppStore.getState().editorGuardRequest!.id;
    const p2 = useAppStore.getState().resolveEditorGuard("save", guard2);
    await Promise.resolve();
    useAppStore.getState().updateEditorContent(b2.key, "b2");
    finishA2({ bytes_written: 2, modified_secs: 15 });
    await p2;

    // MUST NOT have auto-saved unconfirmed B=b2!
    expect(ipcWrites2).toEqual(["/etc/a.conf=a1"]);
    expect(onApproved2).toHaveBeenCalledTimes(0);
    const guard2Next = useAppStore.getState().editorGuardRequest!;
    expect(guard2Next.id).not.toBe(guard2);
    expect(guard2Next.affectedKeys).toEqual([b2.key]);
    const a2After = useAppStore.getState().editorFiles.find((f) => f.key === a2.key)!;
    const b2After = useAppStore.getState().editorFiles.find((f) => f.key === b2.key)!;
    expect(a2After.content).toBe("a1");
    expect(a2After.originalContent).toBe("a1");
    expect(b2After.content).toBe("b2");
    expect(b2After.originalContent).toBe("b0");
    expect(b2After.contentRev).toBe(2);
    expect(b2After.savedRev).toBe(0);

    // Stale callbacks carrying guard2 MUST all be rejected!
    await useAppStore.getState().resolveEditorGuard("discard", guard2);
    await useAppStore.getState().resolveEditorGuard("save", guard2);
    await useAppStore.getState().resolveEditorGuard("cancel", guard2);
    expect(onApproved2).toHaveBeenCalledTimes(0);
    expect(ipcWrites2).toEqual(["/etc/a.conf=a1"]);
    expect(useAppStore.getState().editorGuardRequest?.id).toBe(guard2Next.id);

    // Re-confirming against the fresh guard ID saves B=b2 and approves exit ONCE!
    await useAppStore.getState().resolveEditorGuard("save", guard2Next.id);
    expect(ipcWrites2).toEqual(["/etc/a.conf=a1", "/etc/b.conf=b2"]);
    expect(onApproved2).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().editorGuardRequest).toBeNull();

    // Repeated/stale confirmations never approve a second time!
    await useAppStore.getState().resolveEditorGuard("save", guard2Next.id);
    await useAppStore.getState().resolveEditorGuard("discard", guard2);
    expect(onApproved2).toHaveBeenCalledTimes(1);
  });
});
