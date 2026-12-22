import type {
  EditorFileTab,
  EditorGuardAction,
  EditorGuardDecision,
  TransferPhase,
} from "../types";

export const TERMINAL_TRANSFER_PHASES = new Set<TransferPhase>([
  "completed",
  "skipped",
  "cancelled",
  "failed",
  "recovery_required",
]);

export function isTransferTerminal(phase: TransferPhase): boolean {
  return TERMINAL_TRANSFER_PHASES.has(phase);
}

/**
 * Mirrors backend `validate_remote_entry_name` so invalid names are rejected
 * immediately in the UI before any IPC call (backend remains the final authority).
 */
export function validateRemoteEntryName(name: string): string | null {
  if (name.length === 0 || name.trim().length === 0) {
    return "文件名不能为空";
  }
  if (name === "." || name === "..") {
    return '文件名不能为 "." 或 ".."';
  }
  if (name.includes("/") || name.includes("\\")) {
    return "文件名不能包含路径分隔符 '/' 或 '\\'";
  }
  if (name.includes("\0")) {
    return "文件名不能包含空字符 (NUL)";
  }
  return null;
}

export function isEditorFileDirty(file: EditorFileTab): boolean {
  return file.content !== file.originalContent;
}

export function editorFileNeedsGuard(file: EditorFileTab): boolean {
  return isEditorFileDirty(file) || file.saving || file.conflictMtime !== undefined;
}

export function getAffectedEditorFiles(
  files: EditorFileTab[],
  action: EditorGuardAction,
  targetId: string | null
): EditorFileTab[] {
  if (action === "exit-application") {
    return files;
  }
  if (action === "close-terminal" || action === "reconnect-terminal") {
    if (!targetId) return [];
    // Only guard files bound to THIS terminal session (disconnected/detached files
    // from other sessions or already detached drafts must never block unrelated tabs).
    return files.filter((f) => f.tabId === targetId && f.connectionState !== "detached");
  }
  if (action === "close-editor-file" || action === "reload-editor-file") {
    if (!targetId) return [];
    const hit = files.find((f) => f.key === targetId);
    return hit ? [hit] : [];
  }
  return [];
}

export function allowedGuardDecisions(action: EditorGuardAction): EditorGuardDecision[] {
  switch (action) {
    case "close-editor-file":
      return ["save", "discard", "cancel"];
    case "reload-editor-file":
      return ["discard", "cancel"];
    case "close-terminal":
    case "reconnect-terminal":
      return ["save", "keep-draft", "discard", "cancel"];
    case "exit-application":
      // Memory drafts cannot survive application exit, so never offer `keep-draft`.
      return ["save", "discard", "cancel"];
  }
}

export function hasUnsavedChangesAfterSave(file: EditorFileTab): boolean {
  return file.content !== file.originalContent || file.contentRev > file.savedRev;
}
