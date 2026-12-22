import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  AppPreferences,
  ImportSummary,
  IpGeoResult,
  KnownHostEntry,
  LocalShellProfile,
  PortScanResult,
  Protocol,
  QuickCommand,
  ServerMetrics,
  SessionConfig,
  SessionGroup,
  SessionUpsertInput,
  SftpDirListing,
  SftpReadTextResult,
  SftpTransferProgress,
  SftpTransferResult,
  SftpWriteTextResult,
  TcpingSample,
  TerminalEvent,
  TransferConflictResolution,
  VaultStatus,
} from "../types";

export const api = {
  vaultStatus: () => invoke<VaultStatus>("vault_status"),
  vaultUnlock: (password: string) => invoke<void>("vault_unlock", { password }),
  vaultLock: () => invoke<void>("vault_lock"),
  vaultSetMasterPassword: (newPassword: string | null) =>
    invoke<void>("vault_set_master_password", { newPassword }),

  getPreferences: () => invoke<AppPreferences>("get_preferences"),
  savePreferences: (preferences: AppPreferences) =>
    invoke<AppPreferences>("save_preferences", { preferences }),

  listGroups: () => invoke<SessionGroup[]>("list_groups"),
  upsertGroup: (group: SessionGroup) => invoke<SessionGroup>("upsert_group", { group }),
  deleteGroup: (id: string) => invoke<void>("delete_group", { id }),

  listSessions: () => invoke<SessionConfig[]>("list_sessions"),
  upsertSession: (input: SessionUpsertInput) =>
    invoke<SessionConfig>("upsert_session", { input }),
  deleteSession: (id: string) => invoke<void>("delete_session", { id }),

  listQuickCommands: () => invoke<QuickCommand[]>("list_quick_commands"),
  upsertQuickCommand: (command: QuickCommand) =>
    invoke<QuickCommand>("upsert_quick_command", { command }),
  deleteQuickCommand: (id: string) => invoke<void>("delete_quick_command", { id }),

  listKnownHosts: () => invoke<KnownHostEntry[]>("list_known_hosts"),
  trustHostKey: (host: string, port: number, algorithm: string, fingerprint: string) =>
    invoke<KnownHostEntry>("trust_host_key", { host, port, algorithm, fingerprint }),
  removeKnownHost: (host: string, port: number) =>
    invoke<void>("remove_known_host", { host, port }),

  detectLocalShells: () => invoke<LocalShellProfile[]>("detect_local_shells"),

  openLocalTerminal: (
    shellProgram: string | null,
    shellArgs: string[],
    cols: number,
    rows: number,
    onEvent: (evt: TerminalEvent) => void
  ) => {
    const channel = new Channel<TerminalEvent>();
    channel.onmessage = onEvent;
    return invoke<{ tab_id: string; protocol: Protocol }>("open_local_terminal", {
      shellProgram,
      shellArgs,
      cols,
      rows,
      onEvent: channel,
    });
  },

  openSshTerminal: (
    sessionId: string,
    cols: number,
    rows: number,
    acceptUntrustedKey: boolean,
    onEvent: (evt: TerminalEvent) => void
  ) => {
    const channel = new Channel<TerminalEvent>();
    channel.onmessage = onEvent;
    return invoke<{ tab_id: string; protocol: Protocol }>("open_ssh_terminal", {
      sessionId,
      cols,
      rows,
      acceptUntrustedKey,
      onEvent: channel,
    });
  },

  terminalWrite: (tabId: string, data: Uint8Array | string) => {
    const bytes = typeof data === "string" ? Array.from(new TextEncoder().encode(data)) : Array.from(data);
    return invoke<void>("terminal_write", { tabId, data: bytes });
  },

  terminalResize: (tabId: string, cols: number, rows: number) =>
    invoke<void>("terminal_resize", { tabId, cols, rows }),

  terminalClose: (tabId: string) => invoke<void>("terminal_close", { tabId }),

  startMonitor: (
    tabId: string | null,
    intervalMs: number,
    onMetrics: (metrics: ServerMetrics) => void
  ) => {
    const channel = new Channel<ServerMetrics>();
    channel.onmessage = onMetrics;
    return invoke<string>("start_monitor", { tabId, intervalMs, onMetrics: channel });
  },

  stopMonitor: (monitorId: string) => invoke<void>("stop_monitor", { monitorId }),

  // SFTP
  sftpListDir: (tabId: string, path: string | null) =>
    invoke<SftpDirListing>("sftp_list_dir", { tabId, path }),
  sftpReadText: (tabId: string, path: string) =>
    invoke<SftpReadTextResult>("sftp_read_text", { tabId, path }),
  sftpWriteText: (
    tabId: string,
    path: string,
    content: string,
    expectedMtime: number | null = null
  ) =>
    invoke<SftpWriteTextResult>("sftp_write_text", { tabId, path, content, expectedMtime }),
  sftpCreateDir: (tabId: string, path: string) =>
    invoke<void>("sftp_create_dir", { tabId, path }),
  sftpCreateFile: (tabId: string, dir: string, name: string) =>
    invoke<string>("sftp_create_file", { tabId, dir, name }),
  sftpRename: (tabId: string, oldPath: string, newPath: string) =>
    invoke<void>("sftp_rename", { tabId, oldPath, newPath }),
  sftpDelete: (tabId: string, path: string, isDir: boolean) =>
    invoke<void>("sftp_delete", { tabId, path, isDir }),
  sftpChmod: (tabId: string, path: string, mode: number) =>
    invoke<void>("sftp_chmod", { tabId, path, mode }),
  sftpUpload: (
    tabId: string,
    transferId: string,
    localPath: string,
    remoteDir: string,
    onProgress: (p: SftpTransferProgress) => void
  ) => {
    const channel = new Channel<SftpTransferProgress>();
    channel.onmessage = onProgress;
    return invoke<SftpTransferResult>("sftp_upload", {
      tabId,
      transferId,
      localPath,
      remoteDir,
      onProgress: channel,
    });
  },
  sftpDownload: (
    tabId: string,
    transferId: string,
    remotePath: string,
    localPath: string,
    onProgress: (p: SftpTransferProgress) => void
  ) => {
    const channel = new Channel<SftpTransferProgress>();
    channel.onmessage = onProgress;
    return invoke<SftpTransferResult>("sftp_download", {
      tabId,
      transferId,
      remotePath,
      localPath,
      onProgress: channel,
    });
  },
  sftpResolveTransferConflict: (
    tabId: string,
    transferId: string,
    conflictId: string,
    resolution: TransferConflictResolution
  ) =>
    invoke<boolean>("sftp_resolve_transfer_conflict", {
      tabId,
      transferId,
      conflictId,
      resolution,
    }),
  sftpCancelTransfer: (transferId: string) =>
    invoke<boolean>("sftp_cancel_transfer", { transferId }),
  sftpProbeCwd: (tabId: string) => invoke<string | null>("sftp_probe_cwd", { tabId }),

  // Network Toolbox
  netTcping: (
    host: string,
    port: number,
    count: number,
    timeoutMs: number,
    onSample: (sample: TcpingSample) => void
  ) => {
    const channel = new Channel<TcpingSample>();
    channel.onmessage = onSample;
    return invoke<void>("net_tcping", { host, port, count, timeoutMs, onSample: channel });
  },
  netPing: (host: string, count: number, onLine: (line: string) => void) => {
    const channel = new Channel<string>();
    channel.onmessage = onLine;
    return invoke<void>("net_ping", { host, count, onLine: channel });
  },
  netScanPorts: (host: string, ports: number[], timeoutMs: number) =>
    invoke<PortScanResult[]>("net_scan_ports", { host, ports, timeoutMs }),
  netLookupGeo: (query: string) => invoke<IpGeoResult>("net_lookup_geo", { query }),

  // Backup & Import
  vaultExportBackup: (backupPassword: string, destPath: string) =>
    invoke<ImportSummary>("vault_export_backup", { backupPassword, destPath }),
  vaultImportBackup: (backupPassword: string, srcPath: string) =>
    invoke<ImportSummary>("vault_import_backup", { backupPassword, srcPath }),
  vaultImportOpensshConfig: (configPath: string | null) =>
    invoke<ImportSummary>("vault_import_openssh_config", { configPath }),
  getDefaultSshDir: () => invoke<string | null>("get_default_ssh_dir"),
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(val >= 100 ? 0 : val >= 10 ? 1 : 2)} ${units[idx]}`;
}

export function formatUptime(secs: number): string {
  if (!secs || secs <= 0) return "0m";
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatMtime(secs: number | null): string {
  if (!secs) return "-";
  const d = new Date(secs * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
