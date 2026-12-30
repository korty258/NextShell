use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    RemoteAlreadyExists,
    InvalidRemoteName,
    RemoteCreateUnsupported,
    UploadConflict,
    TargetChanged,
    TargetBusy,
    TransferCancelled,
    TransferIncomplete,
    RecoveryRequired,
    LocalReplaceFailed,
    EditorDisconnected,
    RemoteConflict,
}

#[derive(Debug, Error)]
pub enum NextShellError {
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error("Serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("Vault locked: unlock with master password first")]
    VaultLocked,
    #[error("Crypto error: {0}")]
    Crypto(String),
    #[error("Invalid password or corrupted vault")]
    InvalidPassword,
    #[error("Not found: {0}")]
    NotFound(String),
    #[error("SSH error: {0}")]
    Ssh(String),
    #[error("Host key verification required")]
    HostKeyUntrusted {
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
        previous_fingerprint: Option<String>,
    },
    #[error("PTY error: {0}")]
    Pty(String),
    #[error("Monitor error: {0}")]
    Monitor(String),
    #[error("SFTP error: {0}")]
    Sftp(String),
    #[error("{message}")]
    SftpWithDetails {
        message: String,
        backup_path: Option<String>,
        backup_status: Option<BackupStatus>,
        cleanup_warning: Option<String>,
    },
    #[error("{message}")]
    Business {
        code: ErrorCode,
        message: String,
        backup_path: Option<String>,
        backup_status: Option<BackupStatus>,
        cleanup_warning: Option<String>,
        remote_mtime: Option<u64>,
    },
    #[error("{0}")]
    Other(String),
}

impl NextShellError {
    pub fn business(code: ErrorCode, message: impl Into<String>) -> Self {
        Self::Business {
            code,
            message: message.into(),
            backup_path: None,
            backup_status: None,
            cleanup_warning: None,
            remote_mtime: None,
        }
    }

    pub fn recovery_required(message: impl Into<String>, backup_path: Option<String>) -> Self {
        let backup_status = if backup_path.is_some() {
            Some(BackupStatus::Preserved)
        } else {
            Some(BackupStatus::None)
        };
        Self::Business {
            code: ErrorCode::RecoveryRequired,
            message: message.into(),
            backup_path,
            backup_status,
            cleanup_warning: None,
            remote_mtime: None,
        }
    }

    pub fn recovery_required_with_status(
        message: impl Into<String>,
        backup_path: Option<String>,
        backup_status: BackupStatus,
        cleanup_warning: Option<String>,
    ) -> Self {
        Self::Business {
            code: ErrorCode::RecoveryRequired,
            message: message.into(),
            backup_path,
            backup_status: Some(backup_status),
            cleanup_warning,
            remote_mtime: None,
        }
    }

    pub fn sftp_with_details(
        message: impl Into<String>,
        backup_path: Option<String>,
        backup_status: BackupStatus,
        cleanup_warning: Option<String>,
    ) -> Self {
        Self::SftpWithDetails {
            message: message.into(),
            backup_path,
            backup_status: Some(backup_status),
            cleanup_warning,
        }
    }

    pub fn remote_conflict(message: impl Into<String>, remote_mtime: Option<u64>) -> Self {
        Self::Business {
            code: ErrorCode::RemoteConflict,
            message: message.into(),
            backup_path: None,
            backup_status: None,
            cleanup_warning: None,
            remote_mtime,
        }
    }

    pub fn error_code(&self) -> Option<&ErrorCode> {
        match self {
            Self::Business { code, .. } => Some(code),
            _ => None,
        }
    }
}

pub type Result<T> = std::result::Result<T, NextShellError>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Protocol {
    Local,
    Ssh,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AuthKind {
    None,
    Password,
    PrivateKey,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionGroup {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub color: Option<String>,
    pub order: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionConfig {
    pub id: String,
    pub name: String,
    pub group_id: Option<String>,
    pub protocol: Protocol,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_kind: AuthKind,
    /// Optional local shell path (for Protocol::Local)
    pub shell_program: Option<String>,
    /// Optional private key file path (for AuthKind::PrivateKey)
    pub private_key_path: Option<String>,
    /// Has encrypted secret stored in vault (never exposes secret directly in list responses)
    #[serde(default)]
    pub has_secret: bool,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub notes: String,
    #[serde(default = "default_keepalive")]
    pub keepalive_secs: u64,
    #[serde(default = "default_true")]
    pub enable_monitor: bool,
    pub last_connected_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

fn default_keepalive() -> u64 {
    30
}

fn default_true() -> bool {
    true
}

impl SessionConfig {
    pub fn new_ssh(name: impl Into<String>, host: impl Into<String>, port: u16, username: impl Into<String>) -> Self {
        let now = Utc::now();
        Self {
            id: Uuid::new_v4().to_string(),
            name: name.into(),
            group_id: None,
            protocol: Protocol::Ssh,
            host: host.into(),
            port,
            username: username.into(),
            auth_kind: AuthKind::Password,
            shell_program: None,
            private_key_path: None,
            has_secret: false,
            tags: Vec::new(),
            notes: String::new(),
            keepalive_secs: 30,
            enable_monitor: true,
            last_connected_at: None,
            created_at: now,
            updated_at: now,
        }
    }

    pub fn new_local(name: impl Into<String>, shell_program: Option<String>) -> Self {
        let now = Utc::now();
        Self {
            id: Uuid::new_v4().to_string(),
            name: name.into(),
            group_id: None,
            protocol: Protocol::Local,
            host: "localhost".into(),
            port: 0,
            username: String::new(),
            auth_kind: AuthKind::None,
            shell_program,
            private_key_path: None,
            has_secret: false,
            tags: vec!["local".into()],
            notes: String::new(),
            keepalive_secs: 0,
            enable_monitor: true,
            last_connected_at: None,
            created_at: now,
            updated_at: now,
        }
    }
}

/// Payload for creating or updating a session (includes optional plaintext secret to encrypt)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionUpsertInput {
    pub id: Option<String>,
    pub name: String,
    pub group_id: Option<String>,
    pub protocol: Protocol,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_kind: AuthKind,
    pub shell_program: Option<String>,
    pub private_key_path: Option<String>,
    /// Plaintext password or private-key passphrase; None means keep existing secret on update
    pub secret: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub notes: String,
    #[serde(default = "default_keepalive")]
    pub keepalive_secs: u64,
    #[serde(default = "default_true")]
    pub enable_monitor: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuickCommand {
    pub id: String,
    pub name: String,
    pub category: String,
    pub command: String,
    #[serde(default = "default_true")]
    pub auto_enter: bool,
    pub description: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KnownHostEntry {
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub trusted_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LocalShellProfile {
    pub name: String,
    pub program: String,
    pub args: Vec<String>,
}

fn default_ui_theme() -> String {
    "system".to_string()
}

fn default_theme_id() -> String {
    "system".to_string()
}

fn enabled_by_default() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppPreferences {
    #[serde(default = "default_ui_theme")]
    pub ui_theme: String,
    #[serde(default = "default_theme_id")]
    pub theme_id: String,
    pub font_family: String,
    pub font_size: u16,
    pub line_height: f32,
    pub cursor_style: String,
    pub monitor_interval_ms: u64,
    pub copy_on_select: bool,
    #[serde(default)]
    pub right_click_paste: bool,
    #[serde(default = "enabled_by_default")]
    pub smart_ctrl_c: bool,
    #[serde(default = "enabled_by_default")]
    pub ctrl_v_paste: bool,
    #[serde(default = "enabled_by_default")]
    pub confirm_multiline_paste: bool,
    #[serde(default)]
    pub ipdata_path: Option<String>,
    #[serde(default)]
    pub ipdata_global_path: Option<String>,
}

impl Default for AppPreferences {
    fn default() -> Self {
        Self {
            ui_theme: "system".to_string(),
            theme_id: "system".to_string(),
            font_family: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace".to_string(),
            font_size: 14,
            line_height: 1.25,
            cursor_style: "bar".to_string(),
            monitor_interval_ms: 2000,
            copy_on_select: true,
            right_click_paste: false,
            smart_ctrl_c: true,
            ctrl_v_paste: true,
            confirm_multiline_paste: true,
            ipdata_path: None,
            ipdata_global_path: None,
        }
    }
}

#[cfg(test)]
mod preference_tests {
    use super::AppPreferences;

    #[test]
    fn right_click_menu_is_default_and_saved_clipboard_preferences_survive() {
        let defaults = AppPreferences::default();
        assert!(!defaults.right_click_paste);
        assert!(defaults.copy_on_select);
        let mut json = serde_json::to_value(defaults).expect("serialize preferences");
        json["copy_on_select"] = false.into();
        for saved_value in [true, false] {
            json["right_click_paste"] = saved_value.into();
            let saved: AppPreferences =
                serde_json::from_value(json.clone()).expect("deserialize saved preferences");
            assert_eq!(saved.right_click_paste, saved_value);
            assert!(!saved.copy_on_select);
        }
        json.as_object_mut()
            .expect("preferences object")
            .remove("right_click_paste");
        let legacy: AppPreferences = serde_json::from_value(json)
            .expect("deserialize preferences without right-click option");
        assert!(!legacy.right_click_paste);
        assert!(!legacy.copy_on_select);
    }

    #[test]
    fn legacy_terminal_preferences_fill_only_missing_new_fields() {
        for saved_right_click in [true, false] {
            let mut legacy = serde_json::to_value(AppPreferences {
                copy_on_select: false,
                right_click_paste: saved_right_click,
                font_size: 19,
                ..AppPreferences::default()
            })
            .unwrap();
            for name in ["smart_ctrl_c", "ctrl_v_paste", "confirm_multiline_paste"] {
                legacy.as_object_mut().unwrap().remove(name);
            }
            let loaded: AppPreferences = serde_json::from_value(legacy).unwrap();
            assert!(loaded.smart_ctrl_c && loaded.ctrl_v_paste && loaded.confirm_multiline_paste);
            assert_eq!(loaded.right_click_paste, saved_right_click);
            assert!(!loaded.copy_on_select);
            assert_eq!(loaded.font_size, 19);
        }
    }

    #[test]
    fn disabled_terminal_preferences_round_trip_without_defaulting() {
        let disabled = AppPreferences {
            smart_ctrl_c: false,
            ctrl_v_paste: false,
            confirm_multiline_paste: false,
            ..AppPreferences::default()
        };
        let json = serde_json::to_string(&disabled).unwrap();
        let loaded: AppPreferences = serde_json::from_str(&json).unwrap();
        assert!(!loaded.smart_ctrl_c && !loaded.ctrl_v_paste && !loaded.confirm_multiline_paste);
        assert!(loaded.copy_on_select);
        assert!(!loaded.right_click_paste);
    }
}

/// Real-time server/host telemetry snapshot
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ServerMetrics {
    pub timestamp_ms: i64,
    pub source: String,
    pub hostname: String,
    pub os_info: String,
    pub kernel: String,
    pub uptime_secs: u64,
    pub load_avg: [f64; 3],
    pub cpu_total_percent: f32,
    pub cpu_cores_percent: Vec<f32>,
    pub mem_total_bytes: u64,
    pub mem_used_bytes: u64,
    pub mem_cached_bytes: u64,
    pub swap_total_bytes: u64,
    pub swap_used_bytes: u64,
    pub net_rx_bytes_per_sec: f64,
    pub net_tx_bytes_per_sec: f64,
    pub net_interfaces: Vec<NetInterfaceMetric>,
    pub disk_mounts: Vec<DiskMountMetric>,
    pub top_processes: Vec<ProcessMetric>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NetInterfaceMetric {
    pub name: String,
    pub rx_bytes_per_sec: f64,
    pub tx_bytes_per_sec: f64,
    pub total_rx_bytes: u64,
    pub total_tx_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DiskMountMetric {
    pub filesystem: String,
    pub mount_point: String,
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub avail_bytes: u64,
    pub use_percent: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ProcessMetric {
    pub pid: u32,
    pub user: String,
    pub cpu_percent: f32,
    pub mem_percent: f32,
    pub command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TerminalEvent {
    Output { data: Vec<u8> },
    Exit { code: Option<i32>, reason: String },
    Error { message: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HostKeyPrompt {
    pub host: String,
    pub port: u16,
    pub algorithm: String,
    pub fingerprint: String,
    pub previous_fingerprint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub permissions: String,
    pub permissions_octal: String,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
    pub modified_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpDirListing {
    pub path: String,
    pub entries: Vec<SftpEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpReadTextResult {
    pub path: String,
    pub content: String,
    pub size: u64,
    pub modified_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpWriteTextResult {
    pub bytes_written: u64,
    pub modified_secs: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TransferPhase {
    Preparing,
    AwaitingDecision,
    Transferring,
    Verifying,
    Committing,
    Recovering,
    Cancelling,
    Completed,
    Skipped,
    Cancelled,
    Failed,
    RecoveryRequired,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TransferBatchStats {
    pub total_files: usize,
    pub succeeded: usize,
    pub skipped: usize,
    pub failed: usize,
    pub cancelled: usize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BackupStatus {
    None,
    Active,
    Cleaned,
    Preserved,
    Unverified,
}

fn default_true_allow_overwrite() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TransferConflictPayload {
    pub conflict_id: String,
    pub transfer_id: String,
    pub tab_id: String,
    pub direction: String, // "upload" | "download"
    pub remote_path: String,
    pub local_path: String,
    pub file_name: String,
    pub existing_size: u64,
    pub existing_mtime: Option<u64>,
    pub new_size: u64,
    pub target_changed: bool,
    pub reason: Option<String>,
    pub can_apply_remaining: bool,
    #[serde(default = "default_true_allow_overwrite")]
    pub allow_overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum TransferConflictResolution {
    Skip {
        #[serde(default)]
        apply_to_remaining: bool,
    },
    SaveAs {
        new_name: String,
    },
    Overwrite {
        #[serde(default)]
        apply_to_remaining: bool,
    },
    Cancel,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpTransferProgress {
    pub transfer_id: String,
    pub direction: String,
    pub remote_path: String,
    pub local_path: String,
    pub transferred_bytes: u64,
    pub total_bytes: u64,
    pub speed_bps: f64,
    pub done: bool,
    pub cancelled: bool,
    pub error: Option<String>,
    #[serde(default)]
    pub error_code: Option<ErrorCode>,
    #[serde(default)]
    pub phase: Option<TransferPhase>,
    #[serde(default)]
    pub conflict: Option<TransferConflictPayload>,
    #[serde(default)]
    pub backup_path: Option<String>,
    #[serde(default)]
    pub backup_status: Option<BackupStatus>,
    #[serde(default)]
    pub cleanup_warning: Option<String>,
    #[serde(default)]
    pub stats: Option<TransferBatchStats>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpTransferResult {
    pub root_path: String,
    pub status: TransferPhase,
    pub stats: TransferBatchStats,
    pub message: Option<String>,
    pub backup_path: Option<String>,
    #[serde(default)]
    pub backup_status: Option<BackupStatus>,
    #[serde(default)]
    pub cleanup_warning: Option<String>,
    pub error_code: Option<ErrorCode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TcpingSample {
    pub seq: u32,
    pub host: String,
    pub port: u16,
    pub resolved_ip: Option<String>,
    pub reachable: bool,
    pub rtt_ms: Option<f64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PortScanResult {
    pub port: u16,
    pub open: bool,
    pub rtt_ms: Option<f64>,
    pub service: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpDbLookupEntry {
    pub format: String,
    pub location: String,
    pub isp: String,
    pub asn: Option<String>,
    pub db_path: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpGeoResult {
    pub query: String,
    pub resolved_ips: Vec<String>,
    pub ip: String,
    pub location: String,
    pub isp: String,
    pub asn: Option<String>,
    pub primary_source: String,
    pub cn_result: Option<IpDbLookupEntry>,
    pub global_result: Option<IpDbLookupEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportSummary {
    pub groups_added: usize,
    pub sessions_added: usize,
    pub sessions_skipped: usize,
    pub quick_commands_added: usize,
    pub known_hosts_added: usize,
}
