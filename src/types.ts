export type Protocol = "local" | "ssh";
export type AuthKind = "none" | "password" | "private_key";

export interface SessionGroup {
  id: string;
  name: string;
  parent_id: string | null;
  color: string | null;
  order: number;
}

export interface SessionConfig {
  id: string;
  name: string;
  group_id: string | null;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  auth_kind: AuthKind;
  shell_program: string | null;
  private_key_path: string | null;
  has_secret: boolean;
  tags: string[];
  notes: string;
  keepalive_secs: number;
  enable_monitor: boolean;
  last_connected_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SessionUpsertInput {
  id: string | null;
  name: string;
  group_id: string | null;
  protocol: Protocol;
  host: string;
  port: number;
  username: string;
  auth_kind: AuthKind;
  shell_program: string | null;
  private_key_path: string | null;
  secret: string | null;
  tags: string[];
  notes: string;
  keepalive_secs: number;
  enable_monitor: boolean;
}

export interface QuickCommand {
  id: string;
  name: string;
  category: string;
  command: string;
  auto_enter: boolean;
  description: string;
}

export interface KnownHostEntry {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  trusted_at: string;
}

export interface LocalShellProfile {
  name: string;
  program: string;
  args: string[];
}

export interface AppPreferences {
  ui_theme: "system" | "light" | "dark" | string;
  theme_id: string;
  font_family: string;
  font_size: number;
  line_height: number;
  cursor_style: "bar" | "block" | "underline" | string;
  monitor_interval_ms: number;
  copy_on_select: boolean;
  right_click_paste: boolean;
  smart_ctrl_c: boolean;
  ctrl_v_paste: boolean;
  confirm_multiline_paste: boolean;
  ipdata_path: string | null;
  ipdata_global_path: string | null;
}

export type SettingsPage = "appearance" | "terminal" | "security" | "backup";

export interface VaultStatus {
  locked: boolean;
  master_password_enabled: boolean;
}

export interface HostKeyPrompt {
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  previous_fingerprint: string | null;
}

export type ApiErrorCode =
  | "vault_locked"
  | "host_key_untrusted"
  | "remote_already_exists"
  | "invalid_remote_name"
  | "remote_create_unsupported"
  | "upload_conflict"
  | "target_changed"
  | "target_busy"
  | "transfer_cancelled"
  | "transfer_incomplete"
  | "recovery_required"
  | "local_replace_failed"
  | "editor_disconnected"
  | "remote_conflict"
  | "general";

export type BackupStatus = "none" | "active" | "cleaned" | "preserved" | "unverified";

export interface ApiErrorPayload {
  code: ApiErrorCode;
  message: string;
  prompt?: HostKeyPrompt;
  backup_path?: string | null;
  backup_status?: BackupStatus | null;
  cleanup_warning?: string | null;
  remote_mtime?: number | null;
}

export type TerminalEvent =
  | { kind: "output"; data: number[] }
  | { kind: "exit"; code: number | null; reason: string }
  | { kind: "error"; message: string };

export interface NetInterfaceMetric {
  name: string;
  rx_bytes_per_sec: number;
  tx_bytes_per_sec: number;
  total_rx_bytes: number;
  total_tx_bytes: number;
}

export interface DiskMountMetric {
  filesystem: string;
  mount_point: string;
  total_bytes: number;
  used_bytes: number;
  avail_bytes: number;
  use_percent: number;
}

export interface ProcessMetric {
  pid: number;
  user: string;
  cpu_percent: number;
  mem_percent: number;
  command: string;
}

export interface ServerMetrics {
  timestamp_ms: number;
  source: string;
  hostname: string;
  os_info: string;
  kernel: string;
  uptime_secs: number;
  load_avg: [number, number, number];
  cpu_total_percent: number;
  cpu_cores_percent: number[];
  mem_total_bytes: number;
  mem_used_bytes: number;
  mem_cached_bytes: number;
  swap_total_bytes: number;
  swap_used_bytes: number;
  net_rx_bytes_per_sec: number;
  net_tx_bytes_per_sec: number;
  net_interfaces: NetInterfaceMetric[];
  disk_mounts: DiskMountMetric[];
  top_processes: ProcessMetric[];
}

export interface TerminalTab {
  id: string;
  title: string;
  subtitle: string;
  protocol: Protocol;
  sessionConfigId?: string;
  shellProgram?: string | null;
  shellArgs?: string[];
  status: "connecting" | "connected" | "closed" | "error";
  errorMessage?: string;
  cols: number;
  rows: number;
}

export interface SftpEntry {
  name: string;
  path: string;
  is_dir: boolean;
  is_symlink: boolean;
  size: number;
  permissions: string;
  permissions_octal: string;
  uid: number | null;
  gid: number | null;
  modified_secs: number | null;
}

export interface SftpDirListing {
  path: string;
  entries: SftpEntry[];
}

export interface SftpReadTextResult {
  path: string;
  content: string;
  size: number;
  modified_secs: number | null;
}

export interface SftpWriteTextResult {
  bytes_written: number;
  modified_secs: number | null;
}

export type TransferPhase =
  | "preparing"
  | "awaiting_decision"
  | "transferring"
  | "verifying"
  | "committing"
  | "recovering"
  | "cancelling"
  | "completed"
  | "skipped"
  | "cancelled"
  | "failed"
  | "recovery_required";

export interface TransferBatchStats {
  total_files: number;
  succeeded: number;
  skipped: number;
  failed: number;
  cancelled: number;
}

export interface TransferConflictPayload {
  conflict_id: string;
  transfer_id: string;
  tab_id: string;
  direction: "upload" | "download" | string;
  remote_path: string;
  local_path: string;
  file_name: string;
  existing_size: number;
  existing_mtime: number | null;
  new_size: number;
  target_changed: boolean;
  reason: string | null;
  can_apply_remaining: boolean;
  allow_overwrite?: boolean;
  /** Bound at enqueue/receipt time from the owning tab (never from activeTabId). */
  host_label?: string;
  host_endpoint?: string;
}

export type TransferConflictResolution =
  | { action: "skip"; apply_to_remaining?: boolean }
  | { action: "save_as"; new_name: string }
  | { action: "overwrite"; apply_to_remaining?: boolean }
  | { action: "cancel" };

export interface SftpTransferProgress {
  transfer_id: string;
  direction: "upload" | "download" | string;
  remote_path: string;
  local_path: string;
  transferred_bytes: number;
  total_bytes: number;
  speed_bps: number;
  done: boolean;
  cancelled: boolean;
  error: string | null;
  error_code?: ApiErrorCode | null;
  phase?: TransferPhase | null;
  conflict?: TransferConflictPayload | null;
  backup_path?: string | null;
  backup_status?: BackupStatus | null;
  cleanup_warning?: string | null;
  stats?: TransferBatchStats | null;
}

export interface SftpTransferResult {
  root_path: string;
  status: TransferPhase;
  stats: TransferBatchStats;
  message: string | null;
  backup_path: string | null;
  backup_status?: BackupStatus | null;
  cleanup_warning?: string | null;
  error_code: ApiErrorCode | null;
}

export interface TransferTask {
  id: string;
  tabId: string;
  hostLabel: string;
  hostEndpoint?: string;
  direction: "upload" | "download";
  fileName: string;
  isDir: boolean;
  remotePath: string;
  localPath: string;
  transferredBytes: number;
  totalBytes: number;
  speedBps: number;
  status: TransferPhase;
  error?: string;
  errorCode?: ApiErrorCode;
  backupPath?: string;
  backupStatus?: BackupStatus;
  cleanupWarning?: string;
  stats?: TransferBatchStats;
  startedAt: number;
  finishedAt?: number;
}

export type EditorConnectionState = "connected" | "disconnected" | "detached";

export type EditorGuardAction =
  | "close-editor-file"
  | "close-terminal"
  | "reconnect-terminal"
  | "reload-editor-file"
  | "exit-application";

export type EditorGuardDecision = "save" | "discard" | "cancel" | "keep-draft";

export type EditorSaveResult =
  | { status: "saved" }
  | { status: "unchanged" }
  | { status: "conflict" }
  | { status: "disconnected" }
  | { status: "busy" }
  | { status: "failed"; message: string };

export interface EditorFileTab {
  key: string; // `${tabId}:${path}`
  instanceId?: string;
  tabId: string;
  hostLabel: string;
  path: string;
  fileName: string;
  content: string;
  originalContent: string;
  contentRev: number;
  savedRev: number;
  connectionState: EditorConnectionState;
  detachedAt?: number;
  modifiedSecs: number | null;
  conflictMtime?: number;
  reloadSeq: number;
  saving: boolean;
  lastSavedAt?: number;
}

export interface TcpingSample {
  seq: number;
  host: string;
  port: number;
  resolved_ip: string | null;
  reachable: boolean;
  rtt_ms: number | null;
  error: string | null;
}

export interface PortScanResult {
  port: number;
  open: boolean;
  rtt_ms: number | null;
  service: string;
}

export interface IpDbLookupEntry {
  format: string;
  location: string;
  isp: string;
  asn: string | null;
  db_path: string;
  error: string | null;
}

export interface IpGeoResult {
  query: string;
  resolved_ips: string[];
  ip: string;
  location: string;
  isp: string;
  asn: string | null;
  primary_source: "cn" | "global" | "none" | string;
  cn_result: IpDbLookupEntry | null;
  global_result: IpDbLookupEntry | null;
}

export interface ImportSummary {
  groups_added: number;
  sessions_added: number;
  sessions_skipped: number;
  quick_commands_added: number;
  known_hosts_added: number;
}
