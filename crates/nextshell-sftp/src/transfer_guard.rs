use nextshell_core::{ErrorCode, NextShellError, Result, TransferConflictResolution};
use russh_sftp::protocol::FileAttributes;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::oneshot;

static UNIQUE_SEQ: AtomicU64 = AtomicU64::new(1);

/// Streaming SHA-256 content digest paired with exact byte length.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentDigest {
    pub len: u64,
    pub sha256: [u8; 32],
}

impl ContentDigest {
    pub fn from_hasher(len: u64, hasher: Sha256) -> Self {
        let raw = hasher.finalize();
        let mut sha256 = [0u8; 32];
        sha256.copy_from_slice(&raw);
        Self { len, sha256 }
    }

    pub fn to_hex(&self) -> String {
        let mut s = String::with_capacity(64);
        for b in &self.sha256 {
            use std::fmt::Write;
            let _ = write!(&mut s, "{b:02x}");
        }
        s
    }
}

/// Metadata + content basis captured when a user authorizes overwriting a remote file.
/// Detects even same-length, same-mtime, same-permission external modifications.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteTargetBasis {
    pub snapshot: RemoteTargetSnapshot,
    pub digest: ContentDigest,
}

/// Explicit object role separating user-owned formal files from task-owned sidecars.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteObjectRole {
    ExistingUserTarget,
    NewlyCreatedTarget,
    StagingSidecar,
    BackupSidecar,
}

/// Ownership record created ONLY after an exclusive (`WRITE|CREATE|EXCLUDE`) open succeeds.
#[derive(Debug, Clone)]
pub struct OwnedRemoteObject {
    pub role: RemoteObjectRole,
    pub path: String,
    pub created_meta: Option<FileAttributes>,
    pub written_bytes: u64,
    pub written_digest: Option<ContentDigest>,
}

/// Structured outcome of a protected in-place commit attempt (R01-P0-03).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommitPhaseReached {
    BeforeOpenTarget,
    OpenTargetTruncateSent,
    WritingTarget,
    FinalizingTarget,
    VerifyingTarget,
}

#[derive(Debug, Clone)]
pub struct CommitFailure {
    pub phase: CommitPhaseReached,
    /// True once a `WRITE | TRUNCATE` open request has been issued for the target.
    pub target_may_be_modified: bool,
    /// True only when our task obtained the open truncated handle AND the failure happened
    /// mid-write/finalize (NEVER after final readback mismatch or external edit!).
    pub confirmed_modified_by_us: bool,
    /// True ONLY when auto-restore is demonstrably safe (target is still our own
    /// truncated/partial write with no external modification or ambiguity).
    pub safe_to_auto_restore: bool,
    /// Exact byte count confirmed written (`write_all` + per-chunk `flush` returned `Ok`) before failure.
    pub written_bytes: u64,
    /// Upper bound of bytes our task attempted to write (includes failing chunk if write/flush failed).
    pub max_attempted_bytes: u64,
    /// Immutable streaming SHA-256 state of `[0..written_bytes)` confirmed written by our task (R04-N01).
    pub confirmed_prefix_hasher: Option<Box<Sha256>>,
    /// Bounded snapshot (`<= TRANSFER_CHUNK_SIZE`) of the single failing chunk `[written_bytes..max_attempted_bytes)`.
    pub failing_chunk_bytes: Option<Vec<u8>>,
    pub transport_broken: bool,
    pub message: String,
}

/// Structured outcome of attempting to remove a task-owned sidecar file (R02-N01 / R02-N06).
#[derive(Debug, Clone)]
pub struct CleanupOutcome {
    pub warning: Option<String>,
    pub residual_path: Option<String>,
    pub status: nextshell_core::BackupStatus,
}

impl CleanupOutcome {
    pub fn cleaned() -> Self {
        Self {
            warning: None,
            residual_path: None,
            status: nextshell_core::BackupStatus::Cleaned,
        }
    }

    pub fn preserved(path: String, warning: String) -> Self {
        Self {
            warning: Some(warning),
            residual_path: Some(path),
            status: nextshell_core::BackupStatus::Preserved,
        }
    }

    pub fn unverified(path: String, warning: String) -> Self {
        Self {
            warning: Some(warning),
            residual_path: Some(path),
            status: nextshell_core::BackupStatus::Unverified,
        }
    }
}

/// Validates that a sidecar file's actual handle permissions do NOT grant wider access
/// than the original file (or `0600` when creating a sidecar for a new file).
/// **Fails closed**: returns `false` when `sidecar_mode` is missing (`None`)!
pub fn sidecar_permissions_are_safe(orig_mode: Option<u32>, sidecar_mode: Option<u32>) -> bool {
    let Some(sm) = sidecar_mode.map(|m| m & 0o7777) else {
        return false;
    };
    // Never grant setuid/setgid/sticky or group/other access on staging/backup sidecars.
    if (sm & 0o7077) != 0 {
        return false;
    }
    // Never grant owner execute bit on staging/backup sidecars.
    if (sm & 0o100) != 0 {
        return false;
    }
    if let Some(om) = orig_mode.map(|m| m & 0o7777) {
        // Must not grant owner bits beyond original (except owner rw needed to stage/copy).
        if (sm & !0o600) != 0 && (sm & !om) != 0 {
            return false;
        }
    }
    true
}

/// Snapshot of remote file metadata captured at conflict confirmation time
/// and verified again right before protected in-place commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteTargetSnapshot {
    pub size: Option<u64>,
    pub mtime: Option<u64>,
    pub permissions: Option<u32>,
    pub uid: Option<u32>,
    pub gid: Option<u32>,
}

impl RemoteTargetSnapshot {
    pub fn from_attrs(meta: &FileAttributes) -> Self {
        Self {
            size: meta.size,
            mtime: meta.mtime.map(|m| m as u64),
            permissions: meta.permissions,
            uid: meta.uid,
            gid: meta.gid,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UploadTargetState {
    Missing,
    RegularFile(RemoteTargetSnapshot),
    Directory,
    Symlink,
    Other,
}

pub fn classify_remote_attrs(meta: &FileAttributes) -> UploadTargetState {
    if meta.is_symlink() {
        UploadTargetState::Symlink
    } else if meta.is_dir() {
        UploadTargetState::Directory
    } else if meta.is_regular() {
        UploadTargetState::RegularFile(RemoteTargetSnapshot::from_attrs(meta))
    } else if meta.permissions.is_none() {
        // Some minimal SFTP servers omit permissions in stat; treat cautiously as Other
        UploadTargetState::Other
    } else {
        UploadTargetState::Other
    }
}

/// Validates a user-supplied remote filename (NOT a directory path).
/// Rejects empty/whitespace-only names, `.`, `..`, `/` or `\`, and NUL bytes.
/// Allows Chinese, spaces, and valid Unicode filenames.
pub fn validate_remote_entry_name(raw: &str) -> Result<&str> {
    if raw.is_empty() || raw.trim().is_empty() {
        return Err(NextShellError::business(
            ErrorCode::InvalidRemoteName,
            "文件名不能为空",
        ));
    }
    if raw == "." || raw == ".." {
        return Err(NextShellError::business(
            ErrorCode::InvalidRemoteName,
            "文件名不能为 \".\" 或 \"..\"",
        ));
    }
    if raw.contains('/') || raw.contains('\\') {
        return Err(NextShellError::business(
            ErrorCode::InvalidRemoteName,
            "文件名不能包含路径分隔符 '/' 或 '\\'",
        ));
    }
    if raw.contains('\0') {
        return Err(NextShellError::business(
            ErrorCode::InvalidRemoteName,
            "文件名不能包含空字符 (NUL)",
        ));
    }
    Ok(raw)
}

/// Generates a unique remote staging or backup filename in the same directory as `target`.
pub fn format_remote_sidecar_path(
    parent_dir: &str,
    file_name: &str,
    transfer_id: &str,
    ext: &str,
) -> String {
    let short_tid: String = transfer_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(16)
        .collect();
    let tid = if short_tid.is_empty() {
        "tx"
    } else {
        short_tid.as_str()
    };
    let seq = UNIQUE_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let token = format!("{nanos:08x}{seq:x}");
    let suffix = format!(".nextshell.{tid}.{token}.{ext}");
    let max_prefix = 180usize.saturating_sub(suffix.len() + 1);
    let prefix = truncate_utf8_bytes(file_name, max_prefix.max(8));
    let sidecar_name = format!(".{prefix}{suffix}");
    if parent_dir == "/" {
        format!("/{sidecar_name}")
    } else {
        format!("{}/{}", parent_dir.trim_end_matches('/'), sidecar_name)
    }
}

pub fn split_remote_parent_and_name(path: &str) -> (&str, &str) {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() || trimmed == "/" {
        return ("/", "");
    }
    match trimmed.rfind('/') {
        Some(0) => ("/", &trimmed[1..]),
        Some(idx) => (&trimmed[..idx], &trimmed[idx + 1..]),
        None => (".", trimmed),
    }
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Normalizes a remote POSIX path for per-session concurrency locking.
pub fn normalize_remote_path_key(path: &str) -> String {
    let mut parts = Vec::new();
    let absolute = path.starts_with('/');
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            parts.pop();
        } else {
            parts.push(seg);
        }
    }
    if absolute {
        format!("/{}", parts.join("/"))
    } else {
        parts.join("/")
    }
}

/// Per-session remote target lock preventing two concurrent upload tasks
/// from writing to the same remote path at the same time.
#[derive(Default, Clone)]
pub struct RemoteTargetLockRegistry {
    active: Arc<Mutex<HashSet<(String, String)>>>,
}

pub struct RemoteTargetLockGuard {
    registry: Arc<Mutex<HashSet<(String, String)>>>,
    key: (String, String),
}

impl Drop for RemoteTargetLockGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.registry.lock() {
            guard.remove(&self.key);
        }
    }
}

impl RemoteTargetLockRegistry {
    pub fn try_acquire(&self, tab_id: &str, remote_path: &str) -> Result<RemoteTargetLockGuard> {
        let key = (tab_id.to_string(), normalize_remote_path_key(remote_path));
        let mut guard = self
            .active
            .lock()
            .map_err(|_| NextShellError::Sftp("Remote lock registry poisoned".into()))?;
        if guard.contains(&key) {
            return Err(NextShellError::business(
                ErrorCode::TargetBusy,
                format!("远端目标「{remote_path}」正有另一个任务写入，请等待完成后重试"),
            ));
        }
        guard.insert(key.clone());
        Ok(RemoteTargetLockGuard {
            registry: self.active.clone(),
            key,
        })
    }
}

struct PendingConflictEntry {
    tab_id: String,
    transfer_id: String,
    sender: oneshot::Sender<TransferConflictResolution>,
}

/// Tracks pending per-conflict decision channels so closing a tab or cancelling a
/// transfer immediately wakes up awaiting tasks instead of leaking them forever.
#[derive(Default, Clone)]
pub struct ConflictRegistry {
    pending: Arc<Mutex<HashMap<String, PendingConflictEntry>>>,
}

impl ConflictRegistry {
    pub fn register(
        &self,
        conflict_id: String,
        tab_id: String,
        transfer_id: String,
    ) -> oneshot::Receiver<TransferConflictResolution> {
        let (tx, rx) = oneshot::channel();
        if let Ok(mut map) = self.pending.lock() {
            map.insert(
                conflict_id,
                PendingConflictEntry {
                    tab_id,
                    transfer_id,
                    sender: tx,
                },
            );
        }
        rx
    }

    pub fn resolve(
        &self,
        tab_id: &str,
        transfer_id: &str,
        conflict_id: &str,
        resolution: TransferConflictResolution,
    ) -> bool {
        let entry = if let Ok(mut map) = self.pending.lock() {
            if let Some(existing) = map.get(conflict_id) {
                if existing.tab_id == tab_id && existing.transfer_id == transfer_id {
                    map.remove(conflict_id)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };

        if let Some(e) = entry {
            e.sender.send(resolution).is_ok()
        } else {
            false
        }
    }

    pub fn cancel_for_transfer(&self, transfer_id: &str) {
        let to_cancel: Vec<PendingConflictEntry> = if let Ok(mut map) = self.pending.lock() {
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, v)| v.transfer_id == transfer_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        } else {
            Vec::new()
        };
        for e in to_cancel {
            let _ = e.sender.send(TransferConflictResolution::Cancel);
        }
    }

    pub fn cancel_for_tab(&self, tab_id: &str) {
        let to_cancel: Vec<PendingConflictEntry> = if let Ok(mut map) = self.pending.lock() {
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, v)| v.tab_id == tab_id)
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        } else {
            Vec::new()
        };
        for e in to_cancel {
            let _ = e.sender.send(TransferConflictResolution::Cancel);
        }
    }

    pub fn remove(&self, conflict_id: &str) {
        if let Ok(mut map) = self.pending.lock() {
            map.remove(conflict_id);
        }
    }
}
