pub mod local_fs;
pub mod transfer_guard;

pub use local_fs::{
    cleanup_owned_temp_file, commit_temp_file, commit_temp_file_with_basis,
    create_unique_temp_file, format_unique_temp_path, inspect_local_target,
    normalize_local_path_key, stream_digest_local, LocalTargetBasis, LocalTargetLockGuard,
    LocalTargetLockRegistry, LocalTargetSnapshot, LocalTargetState,
};
pub use transfer_guard::{
    classify_remote_attrs, format_remote_sidecar_path, normalize_remote_path_key,
    sidecar_permissions_are_safe, split_remote_parent_and_name, validate_remote_entry_name,
    CleanupOutcome, CommitFailure, CommitPhaseReached, ConflictRegistry, ContentDigest,
    OwnedRemoteObject, RemoteObjectRole, RemoteTargetBasis, RemoteTargetLockGuard,
    RemoteTargetLockRegistry, RemoteTargetSnapshot, UploadTargetState,
};

use nextshell_core::{
    BackupStatus, ErrorCode, NextShellError, Result, SftpDirListing, SftpEntry,
    SftpReadTextResult, SftpTransferProgress, SftpTransferResult, SftpWriteTextResult,
    TransferBatchStats, TransferConflictPayload, TransferConflictResolution, TransferPhase,
};
use nextshell_terminal::SshSession;
use russh_sftp::client::error::Error as SftpClientError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, OpenFlags, StatusCode};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{watch, RwLock};

const MAX_INLINE_EDIT_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB safety cap for inline editor
const TRANSFER_CHUNK_SIZE: usize = 64 * 1024;
const MAX_CONFLICT_RETRIES: usize = 8;
/// Upper bound for SFTP `flush`/`close`/`sync_all` operations.
/// Needed because `russh-sftp 2.4.0` does not clear shared `requests` on `UnexpectedEof`,
/// so `poll_drain_writes` can wait indefinitely if the SSH transport drops mid-write.
const SFTP_FILE_OP_TIMEOUT: Duration = Duration::from_secs(10);

async fn sftp_flush_bounded(file: &mut russh_sftp::client::fs::File) -> std::io::Result<()> {
    tokio::time::timeout(SFTP_FILE_OP_TIMEOUT, file.flush())
        .await
        .map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "SFTP flush timed out (connection may have dropped)",
            )
        })?
}

async fn sftp_close_bounded(file: russh_sftp::client::fs::File) -> std::io::Result<()> {
    tokio::time::timeout(SFTP_FILE_OP_TIMEOUT, file.close())
        .await
        .map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "SFTP close timed out (connection may have dropped)",
            )
        })?
}

enum SyncOutcome {
    Synced,
    Unsupported,
    Failed(String, bool),
}

async fn sftp_sync_bounded(file: &mut russh_sftp::client::fs::File) -> SyncOutcome {
    match tokio::time::timeout(SFTP_FILE_OP_TIMEOUT, file.sync_all()).await {
        Ok(Ok(())) => SyncOutcome::Synced,
        Ok(Err(e)) => {
            if is_status_code(&e, StatusCode::OpUnsupported) {
                SyncOutcome::Unsupported
            } else {
                SyncOutcome::Failed(e.to_string(), is_sftp_transport_error(&e))
            }
        }
        Err(_) => SyncOutcome::Failed(
            "SFTP fsync timed out (connection may have dropped)".into(),
            true,
        ),
    }
}

async fn wait_ssh_closed(rx: &mut watch::Receiver<bool>) {
    while !*rx.borrow() {
        if rx.changed().await.is_err() {
            return;
        }
    }
}

static CONFLICT_SEQ: AtomicU64 = AtomicU64::new(1);

/// Zero-config Linux probe to locate the active interactive shell's current working directory.
/// Finds the most recently active /dev/pts/* shell process owned by the current SSH user.
const CWD_PROBE_SCRIPT: &str = concat!(
    "for p in /proc/[0-9]*/fd/0; do ",
    "t=$(readlink \"$p\" 2>/dev/null); ",
    "case \"$t\" in /dev/pts/*) ",
    "pid=${p#/proc/}; pid=${pid%%/fd/0}; ",
    "comm=$(cat \"/proc/$pid/comm\" 2>/dev/null); ",
    "case \"$comm\" in bash|zsh|sh|ash|dash|fish|ksh|tcsh) ",
    "cwd=$(readlink \"/proc/$pid/cwd\" 2>/dev/null); ",
    "mt=$(stat -c %Y \"$t\" 2>/dev/null || echo 0); ",
    "[ -n \"$cwd\" ] && printf '%s\\t%s\\n' \"$mt\" \"$cwd\"; ",
    ";; esac;; esac; ",
    "done | sort -rn | head -n 1 | cut -f2-"
);

fn is_sftp_transport_error(err: &SftpClientError) -> bool {
    !matches!(err, SftpClientError::Status(_))
}

fn is_io_transport_error(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::BrokenPipe
            | std::io::ErrorKind::ConnectionReset
            | std::io::ErrorKind::ConnectionAborted
            | std::io::ErrorKind::NotConnected
            | std::io::ErrorKind::TimedOut
            | std::io::ErrorKind::UnexpectedEof
    )
}

fn is_status_code(err: &SftpClientError, code: StatusCode) -> bool {
    matches!(err, SftpClientError::Status(s) if s.status_code == code)
}

fn next_conflict_id(transfer_id: &str) -> String {
    let seq = CONFLICT_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("cf-{transfer_id}-{seq}")
}

#[derive(Clone, Copy)]
enum BatchConflictPolicy {
    Ask,
    SkipAll,
    OverwriteAll,
}

#[derive(Default)]
pub struct SftpManager {
    sessions: RwLock<HashMap<String, Arc<SftpSession>>>,
    cancellations: RwLock<HashMap<String, Arc<AtomicBool>>>,
    conflicts: ConflictRegistry,
    remote_locks: RemoteTargetLockRegistry,
    local_locks: LocalTargetLockRegistry,
}

impl SftpManager {
    pub fn new() -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
            cancellations: RwLock::new(HashMap::new()),
            conflicts: ConflictRegistry::default(),
            remote_locks: RemoteTargetLockRegistry::default(),
            local_locks: LocalTargetLockRegistry::default(),
        }
    }

    async fn get_or_open(&self, tab_id: &str, ssh: &SshSession) -> Result<Arc<SftpSession>> {
        if let Some(existing) = self.sessions.read().await.get(tab_id).cloned() {
            return Ok(existing);
        }

        let channel = ssh.open_sftp_channel().await?;
        let sftp = SftpSession::new(channel.into_stream())
            .await
            .map_err(|e| NextShellError::Sftp(format!("Failed to initialize SFTP session: {e}")))?;
        let arc = Arc::new(sftp);
        self.sessions
            .write()
            .await
            .insert(tab_id.to_string(), arc.clone());
        Ok(arc)
    }

    pub async fn invalidate_session(&self, tab_id: &str) {
        self.sessions.write().await.remove(tab_id);
        self.conflicts.cancel_for_tab(tab_id);
    }

    pub async fn close(&self, tab_id: &str) {
        self.conflicts.cancel_for_tab(tab_id);
        if let Some(sess) = self.sessions.write().await.remove(tab_id) {
            let _ = sess.close().await;
        }
    }

    pub async fn cancel_transfer(&self, transfer_id: &str) -> bool {
        self.conflicts.cancel_for_transfer(transfer_id);
        if let Some(flag) = self.cancellations.read().await.get(transfer_id) {
            flag.store(true, Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    pub fn resolve_transfer_conflict(
        &self,
        tab_id: &str,
        transfer_id: &str,
        conflict_id: &str,
        resolution: TransferConflictResolution,
    ) -> bool {
        self.conflicts
            .resolve(tab_id, transfer_id, conflict_id, resolution)
    }

    async fn register_cancel_flag(&self, transfer_id: &str) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        self.cancellations
            .write()
            .await
            .insert(transfer_id.to_string(), flag.clone());
        flag
    }

    async fn unregister_cancel_flag(&self, transfer_id: &str) {
        self.cancellations.write().await.remove(transfer_id);
        self.conflicts.cancel_for_transfer(transfer_id);
    }

    pub async fn probe_remote_cwd(&self, ssh: &SshSession) -> Result<Option<String>> {
        let out = ssh.exec_command(CWD_PROBE_SCRIPT, 3).await?;
        let path = out.trim();
        if path.starts_with('/') {
            Ok(Some(path.to_string()))
        } else {
            Ok(None)
        }
    }

    pub async fn list_dir(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        requested_path: Option<&str>,
    ) -> Result<SftpDirListing> {
        let sftp = self.get_or_open(tab_id, ssh).await?;
        let raw_target = requested_path
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "~")
            .unwrap_or(".");

        let canonical = match sftp.canonicalize(raw_target).await {
            Ok(p) => p,
            Err(e) if raw_target == "." && !is_sftp_transport_error(&e) => "/".to_string(),
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "Cannot access path '{raw_target}': {e}"
                )));
            }
        };

        let dir_iter = match sftp.read_dir(&canonical).await {
            Ok(it) => it,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "Failed to list directory '{canonical}': {e}"
                )));
            }
        };

        let mut entries: Vec<SftpEntry> = Vec::new();
        for entry in dir_iter {
            let name = entry.file_name();
            if name == "." || name == ".." {
                continue;
            }
            let meta = entry.metadata();
            let full_path = join_remote_path(&canonical, &name);
            let mode = meta.permissions.unwrap_or(0);
            let is_symlink = meta.is_symlink();
            let mut is_dir = meta.is_dir();
            if is_symlink {
                if let Ok(target_meta) = sftp.metadata(&full_path).await {
                    is_dir = target_meta.is_dir();
                }
            }

            let (perm_str, perm_octal) = format_unix_permissions(mode, is_dir, is_symlink);
            entries.push(SftpEntry {
                name,
                path: full_path,
                is_dir,
                is_symlink,
                size: meta.size.unwrap_or(0),
                permissions: perm_str,
                permissions_octal: perm_octal,
                uid: meta.uid,
                gid: meta.gid,
                modified_secs: meta.mtime.map(|m| m as u64),
            });
        }

        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });

        Ok(SftpDirListing {
            path: canonical,
            entries,
        })
    }

    pub async fn read_text_file(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        remote_path: &str,
    ) -> Result<SftpReadTextResult> {
        let sftp = self.get_or_open(tab_id, ssh).await?;
        let meta = match sftp.metadata(remote_path).await {
            Ok(m) => m,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "Failed to stat '{remote_path}': {e}"
                )));
            }
        };

        if meta.is_dir() {
            return Err(NextShellError::Sftp(format!(
                "'{remote_path}' is a directory"
            )));
        }

        let size = meta.size.unwrap_or(0);
        if size > MAX_INLINE_EDIT_BYTES {
            return Err(NextShellError::Sftp(format!(
                "File is too large for inline editor ({:.2} MB > 2.00 MB limit). Please download it instead.",
                size as f64 / (1024.0 * 1024.0)
            )));
        }

        let mut file = match sftp.open(remote_path).await {
            Ok(f) => f,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "Failed to open '{remote_path}': {e}"
                )));
            }
        };

        let mut bytes = Vec::with_capacity(size as usize);
        if let Err(e) = file.read_to_end(&mut bytes).await {
            if is_io_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "Failed to read '{remote_path}': {e}"
            )));
        }

        if looks_like_binary(&bytes) {
            return Err(NextShellError::Sftp(
                "Binary file detected — cannot open in text editor. Use Download instead.".into(),
            ));
        }

        let content = String::from_utf8(bytes)
            .map_err(|_| NextShellError::Sftp("File is not valid UTF-8 text.".into()))?;

        Ok(SftpReadTextResult {
            path: remote_path.to_string(),
            content,
            size,
            modified_secs: meta.mtime.map(|m| m as u64),
        })
    }

    pub async fn write_text_file(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        remote_path: &str,
        content: &str,
        expected_mtime: Option<u64>,
    ) -> Result<SftpWriteTextResult> {
        let sftp = self.get_or_open(tab_id, ssh).await?;

        if let Some(expected) = expected_mtime {
            match sftp.metadata(remote_path).await {
                Ok(meta) => {
                    if let Some(current) = meta.mtime.map(|m| m as u64) {
                        if current != expected {
                            return Err(NextShellError::remote_conflict(
                                format!("REMOTE_CONFLICT:{current}"),
                                Some(current),
                            ));
                        }
                    }
                }
                Err(e) if is_sftp_transport_error(&e) => {
                    self.invalidate_session(tab_id).await;
                    return Err(NextShellError::Sftp(format!(
                        "Failed to verify '{remote_path}' before saving: {e}"
                    )));
                }
                Err(_) => {
                    // File may have been deleted externally or stat unsupported; allow write
                }
            }
        }

        let mut file = match sftp.create(remote_path).await {
            Ok(f) => f,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "Failed to open '{remote_path}' for writing: {e}"
                )));
            }
        };

        let bytes = content.as_bytes();
        if let Err(e) = file.write_all(bytes).await {
            if is_io_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "Failed to write '{remote_path}': {e}"
            )));
        }
        if let Err(e) = sftp_flush_bounded(&mut file).await {
            if is_io_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "Failed to flush '{remote_path}': {e}"
            )));
        }
        if let Err(e) = sftp_close_bounded(file).await {
            if is_io_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "Failed to close '{remote_path}': {e}"
            )));
        }

        let modified_secs = sftp
            .metadata(remote_path)
            .await
            .ok()
            .and_then(|m| m.mtime.map(|t| t as u64));

        Ok(SftpWriteTextResult {
            bytes_written: bytes.len() as u64,
            modified_secs,
        })
    }

    pub async fn create_dir(&self, tab_id: &str, ssh: &SshSession, path: &str) -> Result<()> {
        let sftp = self.get_or_open(tab_id, ssh).await?;
        if let Err(e) = sftp.create_dir(path).await {
            if is_sftp_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "Failed to create directory '{path}': {e}"
            )));
        }
        Ok(())
    }

    /// A01: Creates a brand-new remote file inside `dir` using validated `name`.
    /// Uses exclusive creation (`WRITE | CREATE | EXCLUDE`, never `TRUNCATE`).
    pub async fn create_file_in_dir(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        dir: &str,
        name: &str,
    ) -> Result<String> {
        let clean_name = validate_remote_entry_name(name)?;
        let clean_dir = dir.trim_end_matches('/');
        if clean_dir.is_empty() && dir != "/" {
            return Err(NextShellError::business(
                ErrorCode::InvalidRemoteName,
                "目标目录路径不能为空",
            ));
        }
        let target_path = join_remote_path(if dir == "/" { "/" } else { clean_dir }, clean_name);
        let sftp = self.get_or_open(tab_id, ssh).await?;
        self.create_file_exclusive_with_sftp(tab_id, &sftp, &target_path, clean_name)
            .await?;
        Ok(target_path)
    }

    /// A01: Backwards-compatible wrapper that validates the final path segment and
    /// delegates to exclusive creation (`WRITE | CREATE | EXCLUDE`, never `TRUNCATE`).
    pub async fn create_file(&self, tab_id: &str, ssh: &SshSession, path: &str) -> Result<()> {
        let (parent, name) = split_remote_parent_and_name(path);
        validate_remote_entry_name(name)?;
        let target_path = join_remote_path(parent, name);
        let sftp = self.get_or_open(tab_id, ssh).await?;
        self.create_file_exclusive_with_sftp(tab_id, &sftp, &target_path, name)
            .await
    }

    async fn create_file_exclusive_with_sftp(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        path: &str,
        display_name: &str,
    ) -> Result<()> {
        // Pre-flight lstat provides accurate messages for existing files, directories, and symlinks.
        // Actual concurrency safety is guaranteed by `CREATE | EXCLUDE` below.
        match sftp.symlink_metadata(path).await {
            Ok(meta) => {
                let msg = if meta.is_symlink() {
                    format!("已存在同名符号链接「{display_name}」。请使用其他名称。")
                } else if meta.is_dir() {
                    format!("已存在同名目录「{display_name}」。请使用其他名称。")
                } else {
                    format!("文件「{display_name}」已存在。请使用其他名称，或直接打开已有文件。")
                };
                return Err(NextShellError::business(
                    ErrorCode::RemoteAlreadyExists,
                    msg,
                ));
            }
            Err(e) if is_status_code(&e, StatusCode::NoSuchFile) => {}
            Err(e) if is_status_code(&e, StatusCode::PermissionDenied) => {
                return Err(NextShellError::Sftp(format!(
                    "没有权限访问目标路径「{path}」: {e}"
                )));
            }
            Err(e) if is_sftp_transport_error(&e) => {
                self.invalidate_session(tab_id).await;
                return Err(NextShellError::Sftp(format!(
                    "检查目标路径「{path}」时连接中断: {e}"
                )));
            }
            Err(e) if is_status_code(&e, StatusCode::OpUnsupported) => {
                return Err(NextShellError::business(
                    ErrorCode::RemoteCreateUnsupported,
                    format!("远端服务器不支持安全检查操作，已拒绝新建「{display_name}」: {e}"),
                ));
            }
            Err(_) => {
                // Other non-fatal status errors still proceed to exclusive create so the server
                // makes the authoritative decision without ever sending TRUNCATE.
            }
        }

        // Strict exclusive create: WRITE | CREATE | EXCLUDE (NEVER TRUNCATE).
        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let f = match sftp
            .open_with_flags_and_attributes(path, flags, FileAttributes::empty())
            .await
        {
            Ok(f) => f,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                    return Err(NextShellError::Sftp(format!(
                        "新建文件「{display_name}」时连接中断: {e}"
                    )));
                }
                if is_status_code(&e, StatusCode::OpUnsupported) {
                    return Err(NextShellError::business(
                        ErrorCode::RemoteCreateUnsupported,
                        format!(
                            "远端服务器不支持独占创建（CREATE|EXCLUDE），为防止覆盖已有文件已安全取消新建「{display_name}」: {e}"
                        ),
                    ));
                }
                if is_status_code(&e, StatusCode::PermissionDenied) {
                    return Err(NextShellError::Sftp(format!(
                        "没有权限在目标目录创建文件「{display_name}」: {e}"
                    )));
                }
                // Re-check existence after failure so concurrent creation races map cleanly
                // to `remote_already_exists` without misclassifying unrelated errors.
                if let Ok(meta) = sftp.symlink_metadata(path).await {
                    let msg = if meta.is_symlink() {
                        format!("已存在同名符号链接「{display_name}」。请使用其他名称。")
                    } else if meta.is_dir() {
                        format!("已存在同名目录「{display_name}」。请使用其他名称。")
                    } else {
                        format!("文件「{display_name}」已存在。请使用其他名称，或直接打开已有文件。")
                    };
                    return Err(NextShellError::business(
                        ErrorCode::RemoteAlreadyExists,
                        msg,
                    ));
                }
                let lower = e.to_string().to_ascii_lowercase();
                if lower.contains("already exist") || lower.contains("file exists") {
                    return Err(NextShellError::business(
                        ErrorCode::RemoteAlreadyExists,
                        format!("文件「{display_name}」已存在。请使用其他名称，或直接打开已有文件。"),
                    ));
                }
                return Err(NextShellError::Sftp(format!(
                    "创建文件「{display_name}」失败: {e}"
                )));
            }
        };

        if let Err(e) = f.close().await {
            if is_io_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "关闭新建文件「{display_name}」句柄失败: {e}"
            )));
        }
        Ok(())
    }

    pub async fn rename(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        old_path: &str,
        new_path: &str,
    ) -> Result<()> {
        let sftp = self.get_or_open(tab_id, ssh).await?;
        if let Err(e) = sftp.rename(old_path, new_path).await {
            if is_sftp_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "Failed to rename '{old_path}' -> '{new_path}': {e}"
            )));
        }
        Ok(())
    }

    pub async fn delete_entry(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        path: &str,
        _is_dir: bool,
    ) -> Result<()> {
        let sftp = self.get_or_open(tab_id, ssh).await?;
        // Always use lstat (symlink_metadata) so symlinks pointing to directories are unlinked
        // safely rather than recursively deleting the target directory contents.
        let lstat = match sftp.symlink_metadata(path).await {
            Ok(m) => m,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "Failed to inspect '{path}' before deletion: {e}"
                )));
            }
        };

        if lstat.is_symlink() || !lstat.is_dir() {
            if let Err(e) = sftp.remove_file(path).await {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "Failed to delete '{path}': {e}"
                )));
            }
            Ok(())
        } else {
            self.delete_dir_recursive(tab_id, &sftp, path).await
        }
    }

    async fn delete_dir_recursive(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        dir: &str,
    ) -> Result<()> {
        let mut stack: Vec<(String, bool)> = vec![(dir.to_string(), false)];
        while let Some((current, visited)) = stack.pop() {
            if visited {
                if let Err(e) = sftp.remove_dir(&current).await {
                    if is_sftp_transport_error(&e) {
                        self.invalidate_session(tab_id).await;
                    }
                    return Err(NextShellError::Sftp(format!(
                        "Failed to remove dir '{current}': {e}"
                    )));
                }
                continue;
            }
            stack.push((current.clone(), true));
            let entries = match sftp.read_dir(&current).await {
                Ok(e) => e,
                Err(e) => {
                    if is_sftp_transport_error(&e) {
                        self.invalidate_session(tab_id).await;
                    }
                    return Err(NextShellError::Sftp(format!(
                        "Failed to read dir '{current}': {e}"
                    )));
                }
            };
            for entry in entries {
                let name = entry.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                let child = join_remote_path(&current, &name);
                let meta = entry.metadata();
                if meta.is_dir() && !meta.is_symlink() {
                    stack.push((child, false));
                } else if let Err(e) = sftp.remove_file(&child).await {
                    if is_sftp_transport_error(&e) {
                        self.invalidate_session(tab_id).await;
                    }
                    return Err(NextShellError::Sftp(format!(
                        "Failed to delete '{child}': {e}"
                    )));
                }
            }
        }
        Ok(())
    }

    pub async fn chmod(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        path: &str,
        mode: u32,
    ) -> Result<()> {
        let sftp = self.get_or_open(tab_id, ssh).await?;
        let attrs = FileAttributes {
            permissions: Some(mode & 0o7777),
            ..Default::default()
        };
        if let Err(e) = sftp.set_metadata(path, attrs).await {
            if is_sftp_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "Failed to chmod '{path}': {e}"
            )));
        }
        Ok(())
    }

    /// A02: Uploads a single file OR recursively uploads a local directory into `remote_dir`
    /// with strict new-vs-overwrite separation, content-bound conflict resolution, exclusive staging,
    /// verified recovery backup, cancellation safety, and per-target concurrency locking.
    pub async fn upload_path<F>(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        transfer_id: &str,
        local_path: &str,
        remote_dir: &str,
        mut on_progress: F,
    ) -> Result<SftpTransferResult>
    where
        F: FnMut(SftpTransferProgress),
    {
        self.upload_path_checked(tab_id, ssh, transfer_id, local_path, remote_dir, |p| {
            on_progress(p);
            true
        })
        .await
    }

    /// Variant of `upload_path` whose progress callback returns `false` when the IPC channel
    /// has been lost, allowing the backend to release pending conflicts and locks immediately.
    pub async fn upload_path_checked<F>(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        transfer_id: &str,
        local_path: &str,
        remote_dir: &str,
        mut on_progress: F,
    ) -> Result<SftpTransferResult>
    where
        F: FnMut(SftpTransferProgress) -> bool,
    {
        let cancel = self.register_cancel_flag(transfer_id).await;
        let mut ssh_closed = ssh.subscribe_closed();
        let sftp = match self.get_or_open(tab_id, ssh).await {
            Ok(s) => s,
            Err(e) => {
                self.unregister_cancel_flag(transfer_id).await;
                return Err(e);
            }
        };
        let res = self
            .upload_path_inner(
                tab_id,
                &sftp,
                transfer_id,
                local_path,
                remote_dir,
                cancel,
                &mut ssh_closed,
                &mut on_progress,
            )
            .await;
        self.unregister_cancel_flag(transfer_id).await;
        res
    }

    async fn classify_remote_target(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        path: &str,
    ) -> Result<UploadTargetState> {
        match sftp.symlink_metadata(path).await {
            Ok(meta) => Ok(classify_remote_attrs(&meta)),
            Err(e) if is_status_code(&e, StatusCode::NoSuchFile) => Ok(UploadTargetState::Missing),
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                Err(NextShellError::Sftp(format!(
                    "无法可靠确认远端目标「{path}」状态: {e}"
                )))
            }
        }
    }

    /// Streams a remote regular file in 64 KiB chunks to compute its exact byte length and SHA-256.
    /// Rejects non-regular files and verifies metadata remained stable before/after hashing.
    async fn stream_digest_remote(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        path: &str,
        cancel: Option<&AtomicBool>,
    ) -> Result<RemoteTargetBasis> {
        let UploadTargetState::RegularFile(before) =
            self.classify_remote_target(tab_id, sftp, path).await?
        else {
            return Err(NextShellError::business(
                ErrorCode::UploadConflict,
                format!("远端路径「{path}」不是普通文件，无法进行内容校验"),
            ));
        };

        let mut file = match sftp.open(path).await {
            Ok(f) => f,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "无法读取远端文件「{path}」进行内容校验: {e}"
                )));
            }
        };

        let mut hasher = Sha256::new();
        let mut total = 0u64;
        let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];
        let read_res: Result<()> = async {
            loop {
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                    return Err(NextShellError::business(
                        ErrorCode::TransferCancelled,
                        "已取消传输",
                    ));
                }
                let n = match tokio::time::timeout(SFTP_FILE_OP_TIMEOUT, file.read(&mut buf)).await
                {
                    Ok(Ok(n)) => n,
                    Ok(Err(e)) => {
                        if is_io_transport_error(&e) {
                            self.invalidate_session(tab_id).await;
                        }
                        return Err(NextShellError::Sftp(format!(
                            "校验读取远端文件「{path}」失败: {e}"
                        )));
                    }
                    Err(_) => {
                        self.invalidate_session(tab_id).await;
                        return Err(NextShellError::Sftp(format!(
                            "校验读取远端文件「{path}」超时（连接可能已中断）"
                        )));
                    }
                };
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
                total += n as u64;
            }
            Ok(())
        }
        .await;

        let _ = sftp_close_bounded(file).await;
        read_res?;

        let UploadTargetState::RegularFile(after) =
            self.classify_remote_target(tab_id, sftp, path).await?
        else {
            return Err(NextShellError::business(
                ErrorCode::TargetChanged,
                format!("校验期间远端目标「{path}」类型发生变化或已消失"),
            ));
        };
        if after != before || before.size.is_some_and(|sz| sz != total) {
            return Err(NextShellError::business(
                ErrorCode::TargetChanged,
                format!("校验期间远端目标「{path}」已被外部修改"),
            ));
        }

        Ok(RemoteTargetBasis {
            snapshot: after,
            digest: ContentDigest::from_hasher(total, hasher),
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn await_conflict_decision<F>(
        &self,
        tab_id: &str,
        transfer_id: &str,
        direction: &str,
        remote_path: &str,
        local_path: &str,
        file_name: &str,
        existing_size: u64,
        existing_mtime: Option<u64>,
        new_size: u64,
        target_changed: bool,
        reason: Option<String>,
        can_apply_remaining: bool,
        allow_overwrite: bool,
        transferred: u64,
        total_bytes: u64,
        cancel: &AtomicBool,
        ssh_closed: &mut watch::Receiver<bool>,
        on_progress: &mut F,
    ) -> TransferConflictResolution
    where
        F: FnMut(SftpTransferProgress) -> bool,
    {
        if cancel.load(Ordering::Relaxed) || *ssh_closed.borrow() {
            return TransferConflictResolution::Cancel;
        }
        let conflict_id = next_conflict_id(transfer_id);
        let mut rx = self.conflicts.register(
            conflict_id.clone(),
            tab_id.to_string(),
            transfer_id.to_string(),
        );
        let delivered = on_progress(SftpTransferProgress {
            transfer_id: transfer_id.to_string(),
            direction: direction.into(),
            remote_path: remote_path.to_string(),
            local_path: local_path.to_string(),
            transferred_bytes: transferred,
            total_bytes,
            speed_bps: 0.0,
            done: false,
            cancelled: false,
            error: None,
            error_code: Some(if target_changed {
                ErrorCode::TargetChanged
            } else {
                ErrorCode::UploadConflict
            }),
            phase: Some(TransferPhase::AwaitingDecision),
            conflict: Some(TransferConflictPayload {
                conflict_id: conflict_id.clone(),
                transfer_id: transfer_id.to_string(),
                tab_id: tab_id.to_string(),
                direction: direction.into(),
                remote_path: remote_path.to_string(),
                local_path: local_path.to_string(),
                file_name: file_name.to_string(),
                existing_size,
                existing_mtime,
                new_size,
                target_changed,
                reason,
                can_apply_remaining,
                allow_overwrite,
            }),
            backup_path: None,
            backup_status: None,
            cleanup_warning: None,
            stats: None,
        });

        // If the frontend progress channel is dead, abort immediately instead of hanging forever.
        if !delivered {
            self.conflicts.remove(&conflict_id);
            return TransferConflictResolution::Cancel;
        }

        // Re-check cancel / disconnect right after registering so we never miss a racing close.
        if cancel.load(Ordering::Relaxed) || *ssh_closed.borrow() {
            self.conflicts.remove(&conflict_id);
            return TransferConflictResolution::Cancel;
        }

        let decision = tokio::select! {
            res = &mut rx => res.unwrap_or(TransferConflictResolution::Cancel),
            _ = wait_ssh_closed(ssh_closed) => {
                self.invalidate_session(tab_id).await;
                TransferConflictResolution::Cancel
            }
        };
        self.conflicts.remove(&conflict_id);
        decision
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_path_inner<F>(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        transfer_id: &str,
        local_path: &str,
        remote_dir: &str,
        cancel: Arc<AtomicBool>,
        ssh_closed: &mut watch::Receiver<bool>,
        on_progress: &mut F,
    ) -> Result<SftpTransferResult>
    where
        F: FnMut(SftpTransferProgress) -> bool,
    {
        if cancel.load(Ordering::Relaxed) {
            let stats = TransferBatchStats {
                cancelled: 1,
                ..Default::default()
            };
            emit_phase(
                on_progress,
                transfer_id,
                "upload",
                remote_dir,
                local_path,
                0,
                0,
                0.0,
                TransferPhase::Cancelled,
                true,
                Some("已取消传输".into()),
                Some(ErrorCode::TransferCancelled),
                None,
                Some(stats.clone()),
            );
            return Err(NextShellError::business(
                ErrorCode::TransferCancelled,
                "已取消传输",
            ));
        }

        let local = PathBuf::from(local_path);
        let file_name = local
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| NextShellError::Sftp("Invalid local path".into()))?
            .to_string();
        let root_remote = join_remote_path(remote_dir, &file_name);

        emit_phase(
            on_progress,
            transfer_id,
            "upload",
            &root_remote,
            local_path,
            0,
            0,
            0.0,
            TransferPhase::Preparing,
            false,
            None,
            None,
            None,
            None,
        );

        let meta = tokio::fs::symlink_metadata(&local)
            .await
            .map_err(|e| NextShellError::Sftp(format!("Cannot read local path: {e}")))?;

        let (dirs_to_create, files) = if meta.is_dir() {
            let local_clone = local.clone();
            let root_clone = root_remote.clone();
            let cancel_clone = cancel.clone();
            let scan_res = tokio::task::spawn_blocking(move || {
                collect_local_tree_cancellable(&local_clone, &root_clone, &cancel_clone)
            })
            .await
            .map_err(|e| NextShellError::Sftp(format!("Failed to scan local folder: {e}")))?;
            match scan_res {
                Ok(pair) => pair,
                Err(e) if e.error_code() == Some(&ErrorCode::TransferCancelled) => {
                    let stats = TransferBatchStats {
                        cancelled: 1,
                        ..Default::default()
                    };
                    emit_phase(
                        on_progress,
                        transfer_id,
                        "upload",
                        &root_remote,
                        local_path,
                        0,
                        0,
                        0.0,
                        TransferPhase::Cancelled,
                        true,
                        Some("已取消传输".into()),
                        Some(ErrorCode::TransferCancelled),
                        None,
                        Some(stats),
                    );
                    return Err(e);
                }
                Err(e) => return Err(e),
            }
        } else {
            let file_meta = tokio::fs::metadata(&local)
                .await
                .map_err(|e| NextShellError::Sftp(format!("Cannot read local file: {e}")))?;
            (
                Vec::new(),
                vec![(local, root_remote.clone(), file_meta.len())],
            )
        };

        let total_bytes: u64 = files.iter().map(|(_, _, sz)| *sz).sum();
        let mut stats = TransferBatchStats {
            total_files: files.len(),
            ..Default::default()
        };

        for d in &dirs_to_create {
            if cancel.load(Ordering::Relaxed) {
                stats.cancelled = stats.total_files;
                emit_phase(
                    on_progress,
                    transfer_id,
                    "upload",
                    &root_remote,
                    local_path,
                    0,
                    total_bytes,
                    0.0,
                    TransferPhase::Cancelled,
                    true,
                    Some("已取消传输".into()),
                    Some(ErrorCode::TransferCancelled),
                    None,
                    Some(stats),
                );
                return Err(NextShellError::business(
                    ErrorCode::TransferCancelled,
                    "已取消传输",
                ));
            }
            match self.classify_remote_target(tab_id, sftp, d).await? {
                UploadTargetState::Directory => {}
                UploadTargetState::Symlink => {
                    return Err(NextShellError::business(
                        ErrorCode::UploadConflict,
                        format!("远端目录路径「{d}」是符号链接，拒绝写入"),
                    ));
                }
                UploadTargetState::RegularFile(_) | UploadTargetState::Other => {
                    return Err(NextShellError::business(
                        ErrorCode::UploadConflict,
                        format!("远端路径「{d}」已存在同名文件，无法创建目录"),
                    ));
                }
                UploadTargetState::Missing => {
                    if let Err(e) = sftp.create_dir(d).await {
                        if is_sftp_transport_error(&e) {
                            self.invalidate_session(tab_id).await;
                        }
                        return Err(NextShellError::Sftp(format!(
                            "Failed to create remote dir '{d}': {e}"
                        )));
                    }
                }
            }
        }

        let mut transferred = 0u64;
        let start = Instant::now();
        let mut last_emit = Instant::now();
        let mut policy = BatchConflictPolicy::Ask;
        let multi_file = files.len() > 1;
        let mut final_root_remote = root_remote.clone();
        let mut saw_protected_overwrite = false;
        let mut batch_backup_status = BackupStatus::None;
        let mut batch_backup_path: Option<String> = None;
        let mut batch_cleanup_warnings: Vec<String> = Vec::new();

        for (idx, (src_path, initial_dst_remote, local_size)) in files.iter().enumerate() {
            if cancel.load(Ordering::Relaxed) {
                stats.cancelled = files.len().saturating_sub(idx);
                let batch_warn = (!batch_cleanup_warnings.is_empty())
                    .then(|| batch_cleanup_warnings.join("；"));
                let batch_bs = (batch_backup_status != BackupStatus::None)
                    .then_some(batch_backup_status);
                emit_phase_full(
                    on_progress,
                    transfer_id,
                    "upload",
                    &final_root_remote,
                    local_path,
                    transferred,
                    total_bytes,
                    0.0,
                    TransferPhase::Cancelled,
                    true,
                    Some("已取消传输".into()),
                    Some(ErrorCode::TransferCancelled),
                    batch_backup_path.clone(),
                    batch_bs,
                    batch_warn.clone(),
                    Some(stats),
                );
                return Err(NextShellError::Business {
                    code: ErrorCode::TransferCancelled,
                    message: "已取消传输".into(),
                    backup_path: batch_backup_path,
                    backup_status: batch_bs,
                    cleanup_warning: batch_warn,
                    remote_mtime: None,
                });
            }

            let mut target_remote = initial_dst_remote.clone();
            let mut confirmed_basis: Option<RemoteTargetBasis> = None;
            let mut force_reprompt_reason: Option<String> = None;
            let mut file_skipped = false;
            let mut retry_count = 0usize;

            loop {
                retry_count += 1;
                if retry_count > MAX_CONFLICT_RETRIES {
                    return Err(NextShellError::business(
                        ErrorCode::UploadConflict,
                        "冲突重试次数过多，已停止本次上传",
                    ));
                }

                // Lock ONLY this specific remote target path so unrelated files proceed freely.
                let _remote_lock = self.remote_locks.try_acquire(tab_id, &target_remote)?;
                let target_state = self
                    .classify_remote_target(tab_id, sftp, &target_remote)
                    .await?;

                match target_state {
                    UploadTargetState::Directory => {
                        return Err(NextShellError::business(
                            ErrorCode::UploadConflict,
                            format!("远端路径「{target_remote}」是目录，拒绝覆盖"),
                        ));
                    }
                    UploadTargetState::Symlink => {
                        return Err(NextShellError::business(
                            ErrorCode::UploadConflict,
                            format!("远端路径「{target_remote}」是符号链接，拒绝危险覆盖"),
                        ));
                    }
                    UploadTargetState::Other => {
                        return Err(NextShellError::business(
                            ErrorCode::UploadConflict,
                            format!("远端路径「{target_remote}」不是普通文件，拒绝覆盖"),
                        ));
                    }
                    UploadTargetState::Missing => {
                        // A02-02 / R01-P0-01 / R01-P0-02: Brand-new file path (isolated .part staging,
                        // SHA-256 readback, SFTP v3 no-clobber rename, final readback verification).
                        match self
                            .upload_new_remote_file(
                                tab_id,
                                sftp,
                                transfer_id,
                                src_path,
                                &target_remote,
                                &root_remote,
                                local_path,
                                *local_size,
                                &mut transferred,
                                total_bytes,
                                start,
                                &mut last_emit,
                                &cancel,
                                on_progress,
                            )
                            .await
                        {
                            Ok(()) => {
                                if files.len() == 1 {
                                    final_root_remote = target_remote.clone();
                                }
                                stats.succeeded += 1;
                                break;
                            }
                            Err(e) if e.error_code() == Some(&ErrorCode::RemoteAlreadyExists) => {
                                // Racing creation appeared before rename: re-enter conflict loop.
                                continue;
                            }
                            Err(e) if e.error_code() == Some(&ErrorCode::TransferCancelled) => {
                                stats.cancelled = files.len().saturating_sub(idx);
                                let (err_bp, err_bs, err_cw) = extract_error_backup_details(&e);
                                emit_phase_full(
                                    on_progress,
                                    transfer_id,
                                    "upload",
                                    &final_root_remote,
                                    local_path,
                                    transferred,
                                    total_bytes,
                                    0.0,
                                    TransferPhase::Cancelled,
                                    true,
                                    Some(e.to_string()),
                                    Some(ErrorCode::TransferCancelled),
                                    err_bp.or_else(|| batch_backup_path.clone()),
                                    err_bs.or((batch_backup_status != BackupStatus::None)
                                        .then_some(batch_backup_status)),
                                    combine_notes(
                                        (!batch_cleanup_warnings.is_empty())
                                            .then(|| batch_cleanup_warnings.join("；")),
                                        err_cw,
                                    ),
                                    Some(stats),
                                );
                                return Err(e);
                            }
                            Err(e) => {
                                stats.failed += 1;
                                let (err_bp, err_bs, err_cw) = extract_error_backup_details(&e);
                                let merged_bs = err_bs
                                    .map(|s| merge_backup_status(batch_backup_status, s))
                                    .or((batch_backup_status != BackupStatus::None)
                                        .then_some(batch_backup_status));
                                emit_phase_full(
                                    on_progress,
                                    transfer_id,
                                    "upload",
                                    &final_root_remote,
                                    local_path,
                                    transferred,
                                    total_bytes,
                                    0.0,
                                    TransferPhase::Failed,
                                    true,
                                    Some(e.to_string()),
                                    e.error_code().cloned(),
                                    err_bp.or_else(|| batch_backup_path.clone()),
                                    merged_bs,
                                    combine_notes(
                                        (!batch_cleanup_warnings.is_empty())
                                            .then(|| batch_cleanup_warnings.join("；")),
                                        err_cw,
                                    ),
                                    Some(stats),
                                );
                                return Err(e);
                            }
                        }
                    }
                    UploadTargetState::RegularFile(snapshot) => {
                        let (_, cur_name) = split_remote_parent_and_name(&target_remote);
                        // R01-P0-04: Capture content-bound SHA-256 basis BEFORE asking user to overwrite.
                        let (current_basis, allow_overwrite, basis_error_reason) = match self
                            .stream_digest_remote(tab_id, sftp, &target_remote, Some(&cancel))
                            .await
                        {
                            Ok(b) => (Some(b), true, None),
                            Err(e) if e.error_code() == Some(&ErrorCode::TransferCancelled) => {
                                stats.cancelled = files.len().saturating_sub(idx);
                                let (err_bp, err_bs, err_cw) = extract_error_backup_details(&e);
                                let merged_bp = err_bp.or_else(|| batch_backup_path.clone());
                                let merged_bs = err_bs
                                    .map(|s| merge_backup_status(batch_backup_status, s))
                                    .or((batch_backup_status != BackupStatus::None)
                                        .then_some(batch_backup_status));
                                let merged_cw = combine_notes(
                                    (!batch_cleanup_warnings.is_empty())
                                        .then(|| batch_cleanup_warnings.join("；")),
                                    err_cw,
                                );
                                emit_phase_full(
                                    on_progress,
                                    transfer_id,
                                    "upload",
                                    &final_root_remote,
                                    local_path,
                                    transferred,
                                    total_bytes,
                                    0.0,
                                    TransferPhase::Cancelled,
                                    true,
                                    Some(e.to_string()),
                                    Some(ErrorCode::TransferCancelled),
                                    merged_bp.clone(),
                                    merged_bs,
                                    merged_cw.clone(),
                                    Some(stats),
                                );
                                return Err(NextShellError::Business {
                                    code: ErrorCode::TransferCancelled,
                                    message: e.to_string(),
                                    backup_path: merged_bp,
                                    backup_status: merged_bs,
                                    cleanup_warning: merged_cw,
                                    remote_mtime: None,
                                });
                            }
                            Err(e) => (
                                None,
                                false,
                                Some(format!(
                                    "无法可靠读取并校验原文件，已禁用危险覆盖（可跳过、另存为或取消）: {e}"
                                )),
                            ),
                        };

                        let is_changed = force_reprompt_reason.is_some()
                            || match (&confirmed_basis, &current_basis) {
                                (Some(prev), Some(cur)) => prev != cur,
                                (Some(_), None) => true,
                                _ => false,
                            };

                        // Batch "apply to remaining" MUST NEVER bypass a changed or unverifiable target!
                        let decision = if !is_changed
                            && matches!(policy, BatchConflictPolicy::SkipAll)
                        {
                            TransferConflictResolution::Skip {
                                apply_to_remaining: true,
                            }
                        } else if !is_changed
                            && allow_overwrite
                            && matches!(policy, BatchConflictPolicy::OverwriteAll)
                        {
                            TransferConflictResolution::Overwrite {
                                apply_to_remaining: true,
                            }
                        } else {
                            let reason = force_reprompt_reason
                                .take()
                                .or(basis_error_reason)
                                .or_else(|| {
                                    if is_changed {
                                        Some(
                                            "远端文件在传输或等待确认期间已被外部修改（内容校验不一致），请重新确认"
                                                .into(),
                                        )
                                    } else {
                                        None
                                    }
                                });
                            self.await_conflict_decision(
                                tab_id,
                                transfer_id,
                                "upload",
                                &target_remote,
                                local_path,
                                cur_name,
                                snapshot.size.unwrap_or(0),
                                snapshot.mtime,
                                *local_size,
                                is_changed,
                                reason,
                                multi_file,
                                allow_overwrite,
                                transferred,
                                total_bytes,
                                &cancel,
                                ssh_closed,
                                on_progress,
                            )
                            .await
                        };

                        match decision {
                            TransferConflictResolution::Skip { apply_to_remaining } => {
                                if apply_to_remaining {
                                    policy = BatchConflictPolicy::SkipAll;
                                }
                                stats.skipped += 1;
                                file_skipped = true;
                                break;
                            }
                            TransferConflictResolution::Cancel => {
                                stats.cancelled = files.len().saturating_sub(idx);
                                let batch_warn = (!batch_cleanup_warnings.is_empty())
                                    .then(|| batch_cleanup_warnings.join("；"));
                                let batch_bs = (batch_backup_status != BackupStatus::None)
                                    .then_some(batch_backup_status);
                                emit_phase_full(
                                    on_progress,
                                    transfer_id,
                                    "upload",
                                    &final_root_remote,
                                    local_path,
                                    transferred,
                                    total_bytes,
                                    0.0,
                                    TransferPhase::Cancelled,
                                    true,
                                    Some("已取消传输".into()),
                                    Some(ErrorCode::TransferCancelled),
                                    batch_backup_path.clone(),
                                    batch_bs,
                                    batch_warn.clone(),
                                    Some(stats),
                                );
                                return Err(NextShellError::Business {
                                    code: ErrorCode::TransferCancelled,
                                    message: "已取消传输".into(),
                                    backup_path: batch_backup_path,
                                    backup_status: batch_bs,
                                    cleanup_warning: batch_warn,
                                    remote_mtime: None,
                                });
                            }
                            TransferConflictResolution::SaveAs { new_name } => {
                                let valid_name = validate_remote_entry_name(&new_name)?;
                                let (parent, _) = split_remote_parent_and_name(&target_remote);
                                target_remote = join_remote_path(parent, valid_name);
                                confirmed_basis = None;
                                force_reprompt_reason = None;
                                continue;
                            }
                            TransferConflictResolution::Overwrite { apply_to_remaining } => {
                                let Some(ref basis) = current_basis else {
                                    // Refuse overwrite if we do not have a verified content basis.
                                    force_reprompt_reason = Some(
                                        "缺少已验证的原文件内容基准，已拒绝覆盖；请选择跳过、另存为或取消"
                                            .into(),
                                    );
                                    continue;
                                };
                                if apply_to_remaining {
                                    policy = BatchConflictPolicy::OverwriteAll;
                                }
                                confirmed_basis = Some(basis.clone());
                                match self
                                    .protected_overwrite_remote_file(
                                        tab_id,
                                        sftp,
                                        transfer_id,
                                        src_path,
                                        &target_remote,
                                        &root_remote,
                                        local_path,
                                        *local_size,
                                        basis,
                                        &mut transferred,
                                        total_bytes,
                                        start,
                                        &mut last_emit,
                                        &cancel,
                                        on_progress,
                                    )
                                    .await
                                {
                                    Ok(outcome) => {
                                        saw_protected_overwrite = true;
                                        if files.len() == 1 {
                                            final_root_remote = target_remote.clone();
                                        }
                                        stats.succeeded += 1;
                                        batch_backup_status = merge_backup_status(
                                            batch_backup_status,
                                            outcome.cleanup.status,
                                        );
                                        if outcome.cleanup.residual_path.is_some() {
                                            batch_backup_path =
                                                outcome.cleanup.residual_path.clone();
                                        }
                                        if let Some(warn) = outcome.cleanup.warning.clone() {
                                            batch_cleanup_warnings.push(warn.clone());
                                            emit_phase_full(
                                                on_progress,
                                                transfer_id,
                                                "upload",
                                                &final_root_remote,
                                                local_path,
                                                transferred,
                                                total_bytes,
                                                0.0,
                                                TransferPhase::Verifying,
                                                false,
                                                None,
                                                None,
                                                outcome.cleanup.residual_path,
                                                Some(outcome.cleanup.status),
                                                Some(warn),
                                                None,
                                            );
                                        }
                                        break;
                                    }
                                    Err(e)
                                        if e.error_code() == Some(&ErrorCode::TargetChanged) =>
                                    {
                                        // Target changed after user confirmed; force fresh conflict prompt.
                                        force_reprompt_reason = Some(e.to_string());
                                        continue;
                                    }
                                    Err(e)
                                        if e.error_code()
                                            == Some(&ErrorCode::TransferCancelled) =>
                                    {
                                        stats.cancelled = files.len().saturating_sub(idx);
                                        let (err_bp, err_bs, err_cw) =
                                            extract_error_backup_details(&e);
                                        let merged_bs = err_bs
                                            .map(|s| merge_backup_status(batch_backup_status, s))
                                            .or((batch_backup_status != BackupStatus::None)
                                                .then_some(batch_backup_status));
                                        let merged_bp = err_bp.or_else(|| batch_backup_path.clone());
                                        let merged_cw = combine_notes(
                                            (!batch_cleanup_warnings.is_empty())
                                                .then(|| batch_cleanup_warnings.join("；")),
                                            err_cw,
                                        );
                                        emit_phase_full(
                                            on_progress,
                                            transfer_id,
                                            "upload",
                                            &final_root_remote,
                                            local_path,
                                            transferred,
                                            total_bytes,
                                            0.0,
                                            TransferPhase::Cancelled,
                                            true,
                                            Some(e.to_string()),
                                            Some(ErrorCode::TransferCancelled),
                                            merged_bp,
                                            merged_bs,
                                            merged_cw,
                                            Some(stats),
                                        );
                                        return Err(e);
                                    }
                                    Err(e) => {
                                        stats.failed += 1;
                                        let (err_bp, err_bs, err_cw) =
                                            extract_error_backup_details(&e);
                                        let merged_bp = err_bp.or_else(|| batch_backup_path.clone());
                                        let merged_cw = combine_notes(
                                            (!batch_cleanup_warnings.is_empty())
                                                .then(|| batch_cleanup_warnings.join("；")),
                                            err_cw,
                                        );
                                        if e.error_code() == Some(&ErrorCode::RecoveryRequired) {
                                            let merged_bs = Some(merge_backup_status(
                                                batch_backup_status,
                                                err_bs.unwrap_or(BackupStatus::Preserved),
                                            ));
                                            emit_phase_full(
                                                on_progress,
                                                transfer_id,
                                                "upload",
                                                &final_root_remote,
                                                local_path,
                                                transferred,
                                                total_bytes,
                                                0.0,
                                                TransferPhase::RecoveryRequired,
                                                true,
                                                Some(e.to_string()),
                                                Some(ErrorCode::RecoveryRequired),
                                                merged_bp,
                                                merged_bs,
                                                merged_cw,
                                                Some(stats),
                                            );
                                        } else {
                                            let default_bs = if !batch_cleanup_warnings.is_empty()
                                                || err_bs.is_some()
                                            {
                                                batch_backup_status
                                            } else if saw_protected_overwrite {
                                                BackupStatus::Cleaned
                                            } else {
                                                BackupStatus::None
                                            };
                                            let merged_bs = Some(merge_backup_status(
                                                default_bs,
                                                err_bs.unwrap_or(BackupStatus::None),
                                            ));
                                            emit_phase_full(
                                                on_progress,
                                                transfer_id,
                                                "upload",
                                                &final_root_remote,
                                                local_path,
                                                transferred,
                                                total_bytes,
                                                0.0,
                                                TransferPhase::Failed,
                                                true,
                                                Some(e.to_string()),
                                                e.error_code().cloned(),
                                                merged_bp,
                                                merged_bs,
                                                merged_cw,
                                                Some(stats),
                                            );
                                        }
                                        return Err(e);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if file_skipped {
                continue;
            }
        }

        let final_status = if stats.succeeded == 0 && stats.skipped > 0 {
            TransferPhase::Skipped
        } else {
            TransferPhase::Completed
        };
        let final_backup_warning = (!batch_cleanup_warnings.is_empty())
            .then(|| batch_cleanup_warnings.join("；"));
        let final_backup_status = if batch_backup_status != BackupStatus::None {
            batch_backup_status
        } else if saw_protected_overwrite {
            BackupStatus::Cleaned
        } else {
            BackupStatus::None
        };
        let secs = start.elapsed().as_secs_f64().max(0.05);
        emit_phase_full(
            on_progress,
            transfer_id,
            "upload",
            &final_root_remote,
            local_path,
            transferred,
            total_bytes.max(transferred),
            transferred as f64 / secs,
            final_status.clone(),
            true,
            None,
            None,
            batch_backup_path.clone(),
            Some(final_backup_status),
            final_backup_warning.clone(),
            Some(stats.clone()),
        );

        Ok(SftpTransferResult {
            root_path: final_root_remote,
            status: final_status,
            stats,
            message: None,
            backup_path: batch_backup_path,
            backup_status: Some(final_backup_status),
            cleanup_warning: final_backup_warning,
            error_code: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_new_remote_file<F>(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        transfer_id: &str,
        src_path: &Path,
        dst_remote: &str,
        root_remote: &str,
        local_root_str: &str,
        local_size: u64,
        transferred: &mut u64,
        total_bytes: u64,
        start: Instant,
        last_emit: &mut Instant,
        cancel: &AtomicBool,
        on_progress: &mut F,
    ) -> Result<()>
    where
        F: FnMut(SftpTransferProgress) -> bool,
    {
        if cancel.load(Ordering::Relaxed) {
            return Err(NextShellError::business(
                ErrorCode::TransferCancelled,
                "已取消传输",
            ));
        }

        // R01-P0-01 / R01-P0-02: Stage brand-new uploads into an isolated exclusive `.part`
        // sidecar so cancellation or replacement races NEVER touch or delete the formal path.
        let (parent_dir, file_name) = split_remote_parent_and_name(dst_remote);
        let staging_path = format_remote_sidecar_path(parent_dir, file_name, transfer_id, "part");
        let sidecar_attrs = FileAttributes {
            permissions: Some(0o600),
            ..Default::default()
        };

        let base_transferred = *transferred;
        let (owned_staging, local_digest) = match self
            .stage_local_to_remote_sidecar(
                tab_id,
                sftp,
                transfer_id,
                src_path,
                &staging_path,
                root_remote,
                local_root_str,
                local_size,
                None,
                sidecar_attrs,
                transferred,
                total_bytes,
                start,
                last_emit,
                cancel,
                on_progress,
            )
            .await
        {
            Ok(pair) => pair,
            Err(e) => {
                *transferred = base_transferred;
                return Err(e);
            }
        };

        // Re-check cancellation before committing the new file name.
        if cancel.load(Ordering::Relaxed) {
            let outcome = self
                .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                .await;
            *transferred = base_transferred;
            return Err(append_cleanup_outcome(
                NextShellError::business(ErrorCode::TransferCancelled, "已取消传输"),
                outcome,
            ));
        }

        // Ensure target still does not exist before SFTP v3 no-clobber rename.
        match self.classify_remote_target(tab_id, sftp, dst_remote).await {
            Ok(UploadTargetState::Missing) => {}
            Ok(_) => {
                let outcome = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                    .await;
                *transferred = base_transferred;
                return Err(append_cleanup_outcome(
                    NextShellError::business(
                        ErrorCode::RemoteAlreadyExists,
                        format!("远端文件「{dst_remote}」在提交前已出现"),
                    ),
                    outcome,
                ));
            }
            Err(e) => {
                let outcome = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                    .await;
                *transferred = base_transferred;
                return Err(append_cleanup_outcome(e, outcome));
            }
        }

        emit_phase(
            on_progress,
            transfer_id,
            "upload",
            root_remote,
            local_root_str,
            *transferred,
            total_bytes,
            0.0,
            TransferPhase::Committing,
            false,
            None,
            None,
            None,
            None,
        );

        // Standard SFTP v3 `SSH_FXP_RENAME` does NOT overwrite an existing target.
        if let Err(e) = tokio::time::timeout(
            SFTP_FILE_OP_TIMEOUT,
            sftp.rename(&owned_staging.path, dst_remote),
        )
        .await
        .map_err(|_| {
            SftpClientError::UnexpectedBehavior("SFTP rename timed out".to_string())
        })
        .and_then(|r| r)
        {
            if is_sftp_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            if is_status_code(&e, StatusCode::OpUnsupported) {
                let outcome = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                    .await;
                return Err(append_cleanup_outcome(
                    NextShellError::business(
                        ErrorCode::RemoteCreateUnsupported,
                        format!("远端服务器不支持安全提交新文件，已停止上传: {e}"),
                    ),
                    outcome,
                ));
            }
            let target_now = self.classify_remote_target(tab_id, sftp, dst_remote).await.ok();
            let outcome = self
                .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                .await;
            if matches!(target_now, Some(UploadTargetState::RegularFile(_)))
                || matches!(target_now, Some(UploadTargetState::Directory))
                || matches!(target_now, Some(UploadTargetState::Symlink))
            {
                return Err(append_cleanup_outcome(
                    NextShellError::business(
                        ErrorCode::RemoteAlreadyExists,
                        format!("远端目标「{dst_remote}」已存在，未覆盖"),
                    ),
                    outcome,
                ));
            }
            return Err(append_cleanup_outcome(
                NextShellError::Sftp(format!("提交新文件「{dst_remote}」失败: {e}")),
                outcome,
            ));
        }

        // R01-P0-02 (F01-T04): Independently verify final remote target exists, is regular,
        // and matches exact local byte length and SHA-256. Never delete `dst_remote` on failure!
        let final_basis = self
            .stream_digest_remote(tab_id, sftp, dst_remote, None)
            .await
            .map_err(|e| {
                NextShellError::business(
                    ErrorCode::TransferIncomplete,
                    format!(
                        "新文件「{dst_remote}」提交后无法完成独立内容校验（未误删远端路径）: {e}"
                    ),
                )
            })?;
        if final_basis.digest != local_digest {
            return Err(NextShellError::business(
                ErrorCode::TransferIncomplete,
                format!(
                    "新文件「{dst_remote}」最终内容校验不一致（预期 {} 字节 / {}，实际 {} 字节 / {}），已阻止标记完成且未删除远端对象",
                    local_digest.len,
                    local_digest.to_hex(),
                    final_basis.digest.len,
                    final_basis.digest.to_hex()
                ),
            ));
        }
        Ok(())
    }

    /// Removes a remote sidecar ONLY when ALL ownership and integrity proofs pass:
    /// 1) `role` is strictly `StagingSidecar` or `BackupSidecar` (NEVER a user/formal target path).
    /// 2) `still_needed_for_recovery` is `false`.
    /// 3) `symlink_metadata` succeeds, is a regular file (not dir/symlink/other), and ALL
    ///    ownership attributes (`uid`, `gid`, `permissions`) are present on BOTH creation and
    ///    current metadata and match exactly (R02-N01: never treat `(None, None)` as equal).
    /// 4) Exact `size == written_bytes` (never `<=`).
    /// 5) When `written_digest` is present, streaming SHA-256 readback matches exactly.
    ///
    /// If ANY proof is missing or mismatched, issues **ZERO** `remove_file` requests and
    /// returns `CleanupOutcome::unverified` disclosing the residual path.
    async fn cleanup_owned_sidecar(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        owned: &OwnedRemoteObject,
        still_needed_for_recovery: bool,
    ) -> CleanupOutcome {
        if still_needed_for_recovery {
            return CleanupOutcome::preserved(
                owned.path.clone(),
                format!(
                    "远端恢复副本「{}」仍可能用于恢复，已按策略保留",
                    owned.path
                ),
            );
        }
        match owned.role {
            RemoteObjectRole::ExistingUserTarget | RemoteObjectRole::NewlyCreatedTarget => {
                return CleanupOutcome::unverified(
                    owned.path.clone(),
                    format!(
                        "安全策略拒绝在清理阶段删除正式目标路径「{}」，请手动检查残留",
                        owned.path
                    ),
                );
            }
            RemoteObjectRole::StagingSidecar | RemoteObjectRole::BackupSidecar => {}
        }
        let Some(orig) = owned.created_meta.as_ref() else {
            return CleanupOutcome::unverified(
                owned.path.clone(),
                format!(
                    "缺少远端临时对象「{}」创建元数据，无法确认归属，已保留未删除，请手动检查",
                    owned.path
                ),
            );
        };
        let cur = match tokio::time::timeout(
            SFTP_FILE_OP_TIMEOUT,
            sftp.symlink_metadata(&owned.path),
        )
        .await
        {
            Ok(Ok(m)) => m,
            _ => {
                return CleanupOutcome::unverified(
                    owned.path.clone(),
                    format!(
                        "清理前无法核实远端临时对象「{}」属性，已保守保留未删除，请手动检查",
                        owned.path
                    ),
                );
            }
        };
        if cur.is_symlink() || !cur.is_regular() {
            return CleanupOutcome::unverified(
                owned.path.clone(),
                format!(
                    "远端路径「{}」已不是普通文件（可能已被外部替换），已保留未删除",
                    owned.path
                ),
            );
        }
        match (orig.uid, cur.uid) {
            (Some(o_uid), Some(c_uid)) if o_uid == c_uid => {}
            _ => {
                return CleanupOutcome::unverified(
                    owned.path.clone(),
                    format!(
                        "远端对象「{}」属主（uid）缺失或不匹配，无法确认归属，已保留未删除",
                        owned.path
                    ),
                );
            }
        }
        match (orig.gid, cur.gid) {
            (Some(o_gid), Some(c_gid)) if o_gid == c_gid => {}
            _ => {
                return CleanupOutcome::unverified(
                    owned.path.clone(),
                    format!(
                        "远端对象「{}」属组（gid）缺失或不匹配，无法确认归属，已保留未删除",
                        owned.path
                    ),
                );
            }
        }
        match (
            orig.permissions.map(|p| p & 0o7777),
            cur.permissions.map(|p| p & 0o7777),
        ) {
            (Some(o_perm), Some(c_perm)) if o_perm == c_perm => {}
            _ => {
                return CleanupOutcome::unverified(
                    owned.path.clone(),
                    format!(
                        "远端对象「{}」权限缺失或发生变化，无法确认归属，已保留未删除",
                        owned.path
                    ),
                );
            }
        }
        if cur.size != Some(owned.written_bytes) {
            return CleanupOutcome::unverified(
                owned.path.clone(),
                format!(
                    "远端对象「{}」大小与本任务实际写入不一致（预期 {} 字节，当前 {:?}），已保留未删除",
                    owned.path, owned.written_bytes, cur.size
                ),
            );
        }
        if let Some(expected_digest) = owned.written_digest.as_ref() {
            match self
                .stream_digest_remote(tab_id, sftp, &owned.path, None)
                .await
            {
                Ok(actual) if actual.digest == *expected_digest => {}
                Ok(_) => {
                    return CleanupOutcome::unverified(
                        owned.path.clone(),
                        format!(
                            "远端对象「{}」内容校验不一致（可能已被外部等长替换），已保留未删除",
                            owned.path
                        ),
                    );
                }
                Err(e) => {
                    return CleanupOutcome::unverified(
                        owned.path.clone(),
                        format!(
                            "清理前无法校验远端对象「{}」内容（{e}），已保守保留未删除",
                            owned.path
                        ),
                    );
                }
            }
        } else {
            return CleanupOutcome::unverified(
                owned.path.clone(),
                format!(
                    "缺少远端对象「{}」写入内容摘要，无法证明归属，已保守保留未删除",
                    owned.path
                ),
            );
        }

        match tokio::time::timeout(SFTP_FILE_OP_TIMEOUT, sftp.remove_file(&owned.path)).await {
            Ok(Ok(())) => CleanupOutcome::cleaned(),
            Ok(Err(e)) => CleanupOutcome::unverified(
                owned.path.clone(),
                format!(
                    "未能清理本任务创建的远端临时文件「{}」: {e}",
                    owned.path
                ),
            ),
            Err(_) => CleanupOutcome::unverified(
                owned.path.clone(),
                format!(
                    "清理本任务远端临时文件「{}」超时，请手动检查残留",
                    owned.path
                ),
            ),
        }
    }

    /// A02-04 / R01-P0-02 / R01-P0-03 / R01-P0-04: Four-phase protected overwrite:
    /// 1) Stage into exclusive unique `.part`, stream-hash local source, independently read back
    ///    `.part` and verify exact SHA-256 + safe permissions.
    /// 2) Re-verify target metadata AND SHA-256 against user-confirmed `RemoteTargetBasis`.
    /// 3) Create and independently verify `.bak` recovery copy (digest + permissions). Re-check
    ///    target basis AND cancellation right before issuing `WRITE | TRUNCATE`.
    /// 4) On failure, decide recovery strictly from structured `CommitFailure`:
    ///    - If target was never touched (`!target_may_be_modified`), NEVER write back to target!
    ///    - If outcome is ambiguous or transport broke, preserve `.bak` and return `RecoveryRequired`.
    ///      - If confirmed modified by us, re-verify `.bak`, restore in-place, and independently
    ///        read back `dst_remote` to confirm `sha256 == confirmed_basis.digest` before reporting restored.
    ///
    /// Returns `Ok(OverwriteOutcome)` carrying structured cleanup status and any residual path.
    #[allow(clippy::too_many_arguments)]
    async fn protected_overwrite_remote_file<F>(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        transfer_id: &str,
        src_path: &Path,
        dst_remote: &str,
        root_remote: &str,
        local_root_str: &str,
        local_size: u64,
        confirmed_basis: &RemoteTargetBasis,
        transferred: &mut u64,
        total_bytes: u64,
        start: Instant,
        last_emit: &mut Instant,
        cancel: &AtomicBool,
        on_progress: &mut F,
    ) -> Result<OverwriteOutcome>
    where
        F: FnMut(SftpTransferProgress) -> bool,
    {
        let (parent_dir, file_name) = split_remote_parent_and_name(dst_remote);
        let orig_mode = confirmed_basis.snapshot.permissions;
        let sidecar_mode = orig_mode.map(|p| p & 0o600).unwrap_or(0o600);
        let sidecar_attrs = FileAttributes {
            permissions: Some(sidecar_mode),
            ..Default::default()
        };

        // --- Phase ①: Stage into unique exclusive .part file & verify SHA-256 readback ---
        let staging_path = format_remote_sidecar_path(parent_dir, file_name, transfer_id, "part");
        let base_transferred = *transferred;
        let (owned_staging, local_digest) = match self
            .stage_local_to_remote_sidecar(
                tab_id,
                sftp,
                transfer_id,
                src_path,
                &staging_path,
                root_remote,
                local_root_str,
                local_size,
                orig_mode,
                sidecar_attrs.clone(),
                transferred,
                total_bytes,
                start,
                last_emit,
                cancel,
                on_progress,
            )
            .await
        {
            Ok(pair) => pair,
            Err(e) => {
                *transferred = base_transferred;
                return Err(e);
            }
        };

        // --- Phase ②: Pre-commit metadata + SHA-256 verification ---
        emit_phase(
            on_progress,
            transfer_id,
            "upload",
            root_remote,
            local_root_str,
            *transferred,
            total_bytes,
            0.0,
            TransferPhase::Verifying,
            false,
            None,
            None,
            None,
            None,
        );

        if cancel.load(Ordering::Relaxed) {
            let outcome = self
                .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                .await;
            *transferred = base_transferred;
            return Err(append_cleanup_outcome(
                NextShellError::business(ErrorCode::TransferCancelled, "已取消传输"),
                outcome,
            ));
        }

        let current_basis = match self
            .stream_digest_remote(tab_id, sftp, dst_remote, Some(cancel))
            .await
        {
            Ok(b) => b,
            Err(e) => {
                let outcome = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                    .await;
                *transferred = base_transferred;
                return Err(append_cleanup_outcome(e, outcome));
            }
        };
        if current_basis != *confirmed_basis {
            let outcome = self
                .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                .await;
            *transferred = base_transferred;
            return Err(append_cleanup_outcome(
                NextShellError::business(
                    ErrorCode::TargetChanged,
                    format!("远端文件「{dst_remote}」在覆盖前已被外部修改（内容或属性变化），已暂停提交"),
                ),
                outcome,
            ));
        }

        // --- Phase ③: Create & independently verify recovery backup copy ---
        if confirmed_basis.snapshot.size.is_none() {
            let outcome = self
                .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                .await;
            *transferred = base_transferred;
            return Err(append_cleanup_outcome(
                NextShellError::business(
                    ErrorCode::RemoteCreateUnsupported,
                    "远端服务器未返回原文件大小，无法验证恢复副本，已安全拒绝覆盖",
                ),
                outcome,
            ));
        }

        let backup_path = format_remote_sidecar_path(parent_dir, file_name, transfer_id, "bak");
        let owned_backup = match self
            .copy_remote_file_exclusive(
                tab_id,
                sftp,
                dst_remote,
                &backup_path,
                confirmed_basis,
                orig_mode,
                sidecar_attrs,
                cancel,
            )
            .await
        {
            Ok(owned) => owned,
            Err(e) => {
                let outcome = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                    .await;
                *transferred = base_transferred;
                return Err(append_cleanup_outcome(e, outcome));
            }
        };

        // Re-verify target basis & check cancel right AFTER the last async verification step.
        match self
            .stream_digest_remote(tab_id, sftp, dst_remote, Some(cancel))
            .await
        {
            Ok(latest) if latest == *confirmed_basis => {}
            Ok(_) => {
                let c1 = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                    .await;
                let c2 = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_backup, false)
                    .await;
                *transferred = base_transferred;
                return Err(append_cleanup_outcome(
                    NextShellError::business(
                        ErrorCode::TargetChanged,
                        format!("建立恢复副本后发现目标「{dst_remote}」发生变化，已拒绝覆盖提交"),
                    ),
                    combine_cleanup(c1, c2),
                ));
            }
            Err(e) => {
                let c1 = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                    .await;
                let c2 = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_backup, false)
                    .await;
                *transferred = base_transferred;
                return Err(append_cleanup_outcome(e, combine_cleanup(c1, c2)));
            }
        }

        if cancel.load(Ordering::Relaxed) {
            let c1 = self
                .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                .await;
            let c2 = self
                .cleanup_owned_sidecar(tab_id, sftp, &owned_backup, false)
                .await;
            *transferred = base_transferred;
            return Err(append_cleanup_outcome(
                NextShellError::business(ErrorCode::TransferCancelled, "已取消传输"),
                combine_cleanup(c1, c2),
            ));
        }

        // --- Entering protected in-place COMMIT phase (do NOT abort mid-write on cancel!) ---
        emit_phase_full(
            on_progress,
            transfer_id,
            "upload",
            root_remote,
            local_root_str,
            *transferred,
            total_bytes,
            0.0,
            TransferPhase::Committing,
            false,
            None,
            None,
            Some(backup_path.clone()),
            Some(BackupStatus::Active),
            None,
            None,
        );

        let commit_res = self
            .copy_remote_in_place_verified(
                tab_id,
                sftp,
                &staging_path,
                dst_remote,
                &local_digest,
                Some(confirmed_basis),
            )
            .await;

        match commit_res {
            Ok(()) => {
                // Ensure original permission bits are preserved if server supports chmod.
                if let Some(orig_perm) = orig_mode {
                    if let Ok(post_meta) = sftp.symlink_metadata(dst_remote).await {
                        if let Some(post_mode) = post_meta.permissions {
                            if (post_mode & 0o7777) != (orig_perm & 0o7777) {
                                let _ = sftp
                                    .set_metadata(
                                        dst_remote,
                                        FileAttributes {
                                            permissions: Some(orig_perm & 0o7777),
                                            ..Default::default()
                                        },
                                    )
                                    .await;
                            }
                        }
                    }
                }
                let c1 = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                    .await;
                let c2 = self
                    .cleanup_owned_sidecar(tab_id, sftp, &owned_backup, false)
                    .await;
                Ok(OverwriteOutcome {
                    cleanup: combine_cleanup(c1, c2),
                })
            }
            Err(failure) => {
                if failure.transport_broken {
                    self.invalidate_session(tab_id).await;
                }

                // R01-P0-03 (F01-T05): Target was definitively NOT touched (e.g. staging open failed).
                // NEVER open the target for a recovery write!
                if !failure.target_may_be_modified {
                    let c1 = self
                        .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                        .await;
                    let c2 = self
                        .cleanup_owned_sidecar(tab_id, sftp, &owned_backup, false)
                        .await;
                    return Err(append_cleanup_outcome(
                        NextShellError::Sftp(format!(
                            "覆盖提交前已安全停止，原目标「{dst_remote}」未被本任务修改: {}",
                            failure.message
                        )),
                        combine_cleanup(c1, c2),
                    ));
                }

                // R02-N02 (F02-V01): Auto-restore is ONLY allowed when `safe_to_auto_restore` is true
                // (never on ambiguous open, transport break, or final readback mismatch/error!).
                if failure.transport_broken
                    || !failure.confirmed_modified_by_us
                    || !failure.safe_to_auto_restore
                {
                    return Err(NextShellError::recovery_required_with_status(
                        format!(
                            "覆盖提交「{dst_remote}」结果不确定、校验不一致或连接中断（{:?}）：{}。已停止自动写入并保留恢复副本「{backup_path}」与暂存文件「{staging_path}」，请核实后手动恢复。",
                            failure.phase, failure.message
                        ),
                        Some(backup_path),
                        BackupStatus::Preserved,
                        None,
                    ));
                }

                // --- Phase ④: Controlled Auto-Recovery ---
                emit_phase_full(
                    on_progress,
                    transfer_id,
                    "upload",
                    root_remote,
                    local_root_str,
                    *transferred,
                    total_bytes,
                    0.0,
                    TransferPhase::Recovering,
                    false,
                    Some("覆盖提交失败，正在校验恢复副本并还原原文件...".into()),
                    None,
                    Some(backup_path.clone()),
                    Some(BackupStatus::Active),
                    None,
                    None,
                );

                // R03-N01 (F03-V01): Strictly prove current target is STILL our own partial write:
                // 1) Regular file with NON-NONE matching (uid, gid, permissions) on BOTH original & current.
                // 2) Independently stream-read current target digest & length.
                // 3) Verify current length is within `[failure.written_bytes, failure.max_attempted_bytes]`
                //    AND its exact bytes match the corresponding prefix of our verified `.part` staging file!
                // 4) Pass `Some(&current_target_basis)` to `copy_remote_in_place_verified` so it re-verifies
                //    right before issuing `WRITE | TRUNCATE`.
                let current_target_basis = match self
                    .stream_digest_remote(tab_id, sftp, dst_remote, None)
                    .await
                {
                    Ok(cur) => {
                        let orig_s = &confirmed_basis.snapshot;
                        let cur_s = &cur.snapshot;
                        let uid_ok = matches!((orig_s.uid, cur_s.uid), (Some(o), Some(c)) if o == c);
                        let gid_ok = matches!((orig_s.gid, cur_s.gid), (Some(o), Some(c)) if o == c);
                        let perm_ok = matches!(
                            (
                                orig_s.permissions.map(|p| p & 0o7777),
                                cur_s.permissions.map(|p| p & 0o7777)
                            ),
                            (Some(o), Some(c)) if o == c
                        );
                        if !uid_ok || !gid_ok || !perm_ok {
                            return Err(NextShellError::recovery_required_with_status(
                                format!(
                                    "覆盖「{dst_remote}」失败（{}），且当前目标属主/属组/权限缺失或已变化，已禁止自动还原并保留恢复副本「{backup_path}」，请手动核查。",
                                    failure.message
                                ),
                                Some(backup_path),
                                BackupStatus::Preserved,
                                None,
                            ));
                        }
                        // R03-N01: Because `copy_remote_in_place_verified` flushes each chunk before sending
                        // the next, `failure.written_bytes` is strictly server-acknowledged and
                        // `failure.max_attempted_bytes` bounds the single failing chunk.
                        if cur.digest.len < failure.written_bytes
                            || cur.digest.len > failure.max_attempted_bytes
                        {
                            return Err(NextShellError::recovery_required_with_status(
                                format!(
                                    "覆盖「{dst_remote}」失败（{}），且当前目标长度（{} 字节）超出本任务已确认写入范围（{}..={} 字节），疑似存在并发外部修改，已禁止自动还原并保留恢复副本「{backup_path}」。",
                                    failure.message,
                                    cur.digest.len,
                                    failure.written_bytes,
                                    failure.max_attempted_bytes
                                ),
                                Some(backup_path),
                                BackupStatus::Preserved,
                                None,
                            ));
                        }
                        // R04-N01: Compute expected digest for `cur.digest.len` STRICTLY from our
                        // immutable in-memory streaming prefix hasher + bounded failing chunk snapshot
                        // (NEVER trust mutable remote `.part` as the sole truth!).
                        let expected_cur_digest = match failure.confirmed_prefix_hasher.clone() {
                            Some(h) => {
                                let mut h = *h;
                                let tail_len = (cur.digest.len - failure.written_bytes) as usize;
                                if tail_len == 0 {
                                    Some(ContentDigest::from_hasher(cur.digest.len, h))
                                } else {
                                    failure.failing_chunk_bytes.as_ref().and_then(|chunk| {
                                        if tail_len <= chunk.len() {
                                            h.update(&chunk[..tail_len]);
                                            Some(ContentDigest::from_hasher(cur.digest.len, h))
                                        } else {
                                            None
                                        }
                                    })
                                }
                            }
                            None => None,
                        };
                        let Some(expected_cur_digest) = expected_cur_digest else {
                            return Err(NextShellError::recovery_required_with_status(
                                format!(
                                    "覆盖「{dst_remote}」失败（{}），且缺少本任务不可变写入前缀依据，已禁止自动还原并保留恢复副本「{backup_path}」。",
                                    failure.message
                                ),
                                Some(backup_path),
                                BackupStatus::Preserved,
                                None,
                            ));
                        };
                        if cur.digest != expected_cur_digest {
                            return Err(NextShellError::recovery_required_with_status(
                                format!(
                                    "覆盖「{dst_remote}」失败（{}），且当前目标内容与本任务不可变上传前缀不一致，疑似存在并发外部修改，已禁止自动还原并保留恢复副本「{backup_path}」。",
                                    failure.message
                                ),
                                Some(backup_path),
                                BackupStatus::Preserved,
                                None,
                            ));
                        }
                        // R04-N01: ALSO independently verify remote `.part` full SHA-256 still equals
                        // original `local_digest` (detects synchronized target + `.part` tampering!).
                        match self
                            .stream_digest_remote(tab_id, sftp, &staging_path, None)
                            .await
                        {
                            Ok(staged_now) if staged_now.digest == local_digest => cur,
                            Ok(_) => {
                                return Err(NextShellError::recovery_required_with_status(
                                    format!(
                                        "覆盖「{dst_remote}」失败（{}），且远端暂存文件「{staging_path}」内容与最初上传摘要不一致，疑似已被外部篡改，已禁止自动还原并保留恢复副本「{backup_path}」。",
                                        failure.message
                                    ),
                                    Some(backup_path),
                                    BackupStatus::Preserved,
                                    None,
                                ));
                            }
                            Err(e) => {
                                return Err(NextShellError::recovery_required_with_status(
                                    format!(
                                        "覆盖「{dst_remote}」失败（{}），且无法复核远端暂存文件「{staging_path}」（{e}），已禁止自动还原并保留恢复副本「{backup_path}」。",
                                        failure.message
                                    ),
                                    Some(backup_path),
                                    BackupStatus::Preserved,
                                    None,
                                ));
                            }
                        }
                    }
                    Err(e) => {
                        return Err(NextShellError::recovery_required_with_status(
                            format!(
                                "覆盖「{dst_remote}」失败（{}），且无法核实当前目标状态（{e}），已禁止自动还原并保留恢复副本「{backup_path}」，请手动核查。",
                                failure.message
                            ),
                            Some(backup_path),
                            BackupStatus::Preserved,
                            None,
                        ));
                    }
                };

                // R01-P0-02 (F01-T02): Re-verify backup copy against CONFIRMED ORIGINAL digest
                // BEFORE attempting restore! Never write a corrupted `.bak` back to target.
                match self
                    .stream_digest_remote(tab_id, sftp, &backup_path, None)
                    .await
                {
                    Ok(bak_now) if bak_now.digest == confirmed_basis.digest => {}
                    Ok(_) => {
                        return Err(NextShellError::recovery_required_with_status(
                            format!(
                                "覆盖「{dst_remote}」失败（{}），且恢复副本「{backup_path}」内容校验已损坏，已禁止自动还原，请手动核查。",
                                failure.message
                            ),
                            Some(backup_path),
                            BackupStatus::Unverified,
                            None,
                        ));
                    }
                    Err(e) => {
                        return Err(NextShellError::recovery_required_with_status(
                            format!(
                                "覆盖「{dst_remote}」失败（{}），且无法校验恢复副本「{backup_path}」（{e}），已禁止自动还原，请手动核查。",
                                failure.message
                            ),
                            Some(backup_path),
                            BackupStatus::Unverified,
                            None,
                        ));
                    }
                }

                // Write `.bak` back to target while re-checking `current_target_basis` right before TRUNCATE,
                // then independently verify target readback == confirmed_basis.digest!
                match self
                    .copy_remote_in_place_verified(
                        tab_id,
                        sftp,
                        &backup_path,
                        dst_remote,
                        &confirmed_basis.digest,
                        Some(&current_target_basis),
                    )
                    .await
                {
                    Ok(()) => {
                        let c1 = self
                            .cleanup_owned_sidecar(tab_id, sftp, &owned_staging, false)
                            .await;
                        let c2 = self
                            .cleanup_owned_sidecar(tab_id, sftp, &owned_backup, false)
                            .await;
                        Err(append_cleanup_outcome(
                            NextShellError::Sftp(format!(
                                "覆盖提交失败，但已通过独立 SHA-256 校验确认原文件「{dst_remote}」已还原: {}",
                                failure.message
                            )),
                            combine_cleanup(c1, c2),
                        ))
                    }
                    Err(restore_fail) => {
                        if restore_fail.transport_broken {
                            self.invalidate_session(tab_id).await;
                        }
                        // NEVER delete the only verified recovery copy!
                        Err(NextShellError::recovery_required_with_status(
                            format!(
                                "覆盖「{dst_remote}」失败且自动恢复未能确认成功（提交错误: {}；恢复错误: {}）。已保留唯一可用恢复副本「{backup_path}」，请立即手动恢复。",
                                failure.message, restore_fail.message
                            ),
                            Some(backup_path),
                            BackupStatus::Preserved,
                            None,
                        ))
                    }
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn stage_local_to_remote_sidecar<F>(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        transfer_id: &str,
        src_path: &Path,
        staging_path: &str,
        root_remote: &str,
        local_root_str: &str,
        local_size: u64,
        orig_target_mode: Option<u32>,
        sidecar_attrs: FileAttributes,
        transferred: &mut u64,
        total_bytes: u64,
        start: Instant,
        last_emit: &mut Instant,
        cancel: &AtomicBool,
        on_progress: &mut F,
    ) -> Result<(OwnedRemoteObject, ContentDigest)>
    where
        F: FnMut(SftpTransferProgress) -> bool,
    {
        if cancel.load(Ordering::Relaxed) {
            return Err(NextShellError::business(
                ErrorCode::TransferCancelled,
                "已取消传输",
            ));
        }

        let mut src = tokio::fs::File::open(src_path)
            .await
            .map_err(|e| NextShellError::Sftp(format!("Failed to open local file: {e}")))?;

        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let mut dst = match sftp
            .open_with_flags_and_attributes(staging_path, flags, sidecar_attrs)
            .await
        {
            Ok(f) => f,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                if is_status_code(&e, StatusCode::OpUnsupported) {
                    return Err(NextShellError::business(
                        ErrorCode::RemoteCreateUnsupported,
                        format!("远端服务器不支持创建独占暂存文件，已安全拒绝覆盖: {e}"),
                    ));
                }
                return Err(NextShellError::Sftp(format!(
                    "创建暂存文件「{staging_path}」失败（原文件保持完整）: {e}"
                )));
            }
        };

        // R02-N08 (F02-V03): Verify actual open-handle type & permissions BEFORE writing the first byte!
        let staging_meta = match tokio::time::timeout(SFTP_FILE_OP_TIMEOUT, dst.metadata()).await {
            Ok(Ok(m))
                if !m.is_symlink()
                    && m.is_regular()
                    && sidecar_permissions_are_safe(orig_target_mode, m.permissions) =>
            {
                m
            }
            Ok(Ok(m)) => {
                let close_ok = sftp_close_bounded(dst).await.is_ok();
                let owned_empty = OwnedRemoteObject {
                    role: RemoteObjectRole::StagingSidecar,
                    path: staging_path.to_string(),
                    created_meta: Some(m.clone()),
                    written_bytes: 0,
                    written_digest: Some(ContentDigest::from_hasher(0, Sha256::new())),
                };
                let outcome = if close_ok {
                    self.cleanup_owned_sidecar(tab_id, sftp, &owned_empty, false)
                        .await
                } else {
                    CleanupOutcome::unverified(
                        staging_path.to_string(),
                        format!("暂存句柄未能正常关闭，可能残留空暂存文件「{staging_path}」"),
                    )
                };
                return Err(append_cleanup_outcome(
                    NextShellError::business(
                        ErrorCode::RemoteCreateUnsupported,
                        format!(
                            "远端暂存文件「{staging_path}」权限缺失、类型异常或超出安全范围（{:?}），已在首字节写入前拒绝继续",
                            m.permissions
                        ),
                    ),
                    outcome,
                ));
            }
            Ok(Err(e)) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                let _ = sftp_close_bounded(dst).await;
                let msg = format!(
                    "写入前无法核实远端暂存文件「{staging_path}」属性（可能残留空文件）: {e}"
                );
                return Err(append_cleanup_outcome(
                    NextShellError::business(ErrorCode::RemoteCreateUnsupported, msg.clone()),
                    CleanupOutcome::unverified(staging_path.to_string(), msg),
                ));
            }
            Err(_) => {
                drop(dst);
                let msg = format!(
                    "写入前核实远端暂存文件「{staging_path}」属性超时（可能残留空文件），已拒绝写入"
                );
                return Err(append_cleanup_outcome(
                    NextShellError::business(ErrorCode::RemoteCreateUnsupported, msg.clone()),
                    CleanupOutcome::unverified(staging_path.to_string(), msg),
                ));
            }
        };
        let mut hasher = Sha256::new();
        let mut written = 0u64;
        let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];

        let stream_res: Result<()> = async {
            loop {
                if cancel.load(Ordering::Relaxed) {
                    return Err(NextShellError::business(
                        ErrorCode::TransferCancelled,
                        "已取消传输",
                    ));
                }
                let n = src
                    .read(&mut buf)
                    .await
                    .map_err(|e| NextShellError::Sftp(format!("Local read error: {e}")))?;
                if n == 0 {
                    break;
                }
                if let Err(e) = dst.write_all(&buf[..n]).await {
                    if is_io_transport_error(&e) {
                        self.invalidate_session(tab_id).await;
                    }
                    return Err(NextShellError::Sftp(format!(
                        "暂存写入失败（原文件保持完整）: {e}"
                    )));
                }
                hasher.update(&buf[..n]);
                written += n as u64;
                *transferred += n as u64;

                if last_emit.elapsed().as_millis() >= 80 || *transferred == total_bytes {
                    let secs = start.elapsed().as_secs_f64().max(0.05);
                    emit_phase(
                        on_progress,
                        transfer_id,
                        "upload",
                        root_remote,
                        local_root_str,
                        *transferred,
                        total_bytes,
                        *transferred as f64 / secs,
                        TransferPhase::Transferring,
                        false,
                        None,
                        None,
                        None,
                        None,
                    );
                    *last_emit = Instant::now();
                }
            }
            if let Err(e) = sftp_flush_bounded(&mut dst).await {
                if is_io_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "暂存刷新失败（原文件保持完整）: {e}"
                )));
            }
            if let SyncOutcome::Failed(msg, broken) = sftp_sync_bounded(&mut dst).await {
                if broken {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "暂存同步落盘失败（原文件保持完整）: {msg}"
                )));
            }
            Ok(())
        }
        .await;

        let local_digest = ContentDigest::from_hasher(written, hasher);
        let owned = OwnedRemoteObject {
            role: RemoteObjectRole::StagingSidecar,
            path: staging_path.to_string(),
            created_meta: Some(staging_meta),
            written_bytes: written,
            written_digest: Some(local_digest.clone()),
        };

        if let Err(err) = stream_res {
            let skip_close = err.to_string().contains("timed out");
            let close_ok = if skip_close {
                false
            } else {
                sftp_close_bounded(dst).await.is_ok()
            };
            let outcome = if close_ok {
                self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await
            } else {
                CleanupOutcome::unverified(
                    staging_path.to_string(),
                    format!(
                        "暂存句柄未能正常关闭，可能残留暂存文件「{staging_path}」（原文件保持完整）"
                    ),
                )
            };
            return Err(append_cleanup_outcome(err, outcome));
        }

        if let Err(e) = sftp_close_bounded(dst).await {
            if is_io_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "关闭暂存文件「{staging_path}」失败（原文件保持完整）: {e}"
            )));
        }

        if written != local_size {
            let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
            return Err(append_cleanup_outcome(
                NextShellError::business(
                    ErrorCode::TransferIncomplete,
                    format!("读取本地源文件字节数与预期不一致（预期 {local_size}，实际 {written}），已安全停止"),
                ),
                outcome,
            ));
        }

        // Re-verify staging permissions after close (fail closed if stat fails or widens).
        match tokio::time::timeout(SFTP_FILE_OP_TIMEOUT, sftp.symlink_metadata(staging_path)).await {
            Ok(Ok(cur_meta))
                if !cur_meta.is_symlink()
                    && cur_meta.is_regular()
                    && sidecar_permissions_are_safe(orig_target_mode, cur_meta.permissions) => {}
            Ok(Ok(_)) => {
                let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
                return Err(append_cleanup_outcome(
                    NextShellError::business(
                        ErrorCode::RemoteCreateUnsupported,
                        format!("远端暂存文件「{staging_path}」关闭后权限超出安全范围或类型变化，已拒绝继续"),
                    ),
                    outcome,
                ));
            }
            _ => {
                let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
                return Err(append_cleanup_outcome(
                    NextShellError::business(
                        ErrorCode::RemoteCreateUnsupported,
                        format!("无法复核远端暂存文件「{staging_path}」关闭后权限，已保守拒绝继续"),
                    ),
                    outcome,
                ));
            }
        }

        // R01-P0-02 (F01-T03): Independently read back staged `.part` and verify exact SHA-256!
        let staged_basis = match self
            .stream_digest_remote(tab_id, sftp, staging_path, Some(cancel))
            .await
        {
            Ok(b) => b,
            Err(e) => {
                let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
                return Err(append_cleanup_outcome(e, outcome));
            }
        };
        if staged_basis.digest != local_digest {
            let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
            return Err(append_cleanup_outcome(
                NextShellError::business(
                    ErrorCode::TransferIncomplete,
                    format!(
                        "暂存文件内容校验不一致（预期 {} 字节 / {}，实际 {} 字节 / {}），已拒绝覆盖并保留原文件",
                        local_digest.len,
                        local_digest.to_hex(),
                        staged_basis.digest.len,
                        staged_basis.digest.to_hex()
                    ),
                ),
                outcome,
            ));
        }
        Ok((owned, local_digest))
    }

    #[allow(clippy::too_many_arguments)]
    async fn copy_remote_file_exclusive(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        src_remote: &str,
        bak_remote: &str,
        confirmed_basis: &RemoteTargetBasis,
        orig_target_mode: Option<u32>,
        sidecar_attrs: FileAttributes,
        cancel: &AtomicBool,
    ) -> Result<OwnedRemoteObject> {
        let mut src = match sftp.open(src_remote).await {
            Ok(f) => f,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "无法读取原文件以建立恢复副本，已拒绝覆盖「{src_remote}」: {e}"
                )));
            }
        };

        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let mut dst = match sftp
            .open_with_flags_and_attributes(bak_remote, flags, sidecar_attrs)
            .await
        {
            Ok(f) => f,
            Err(e) => {
                let _ = sftp_close_bounded(src).await;
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "无法创建恢复副本「{bak_remote}」，已拒绝覆盖提交: {e}"
                )));
            }
        };

        // R02-N08 (F02-V03): Verify actual open-handle type & permissions BEFORE writing the first byte!
        let bak_meta = match tokio::time::timeout(SFTP_FILE_OP_TIMEOUT, dst.metadata()).await {
            Ok(Ok(m))
                if !m.is_symlink()
                    && m.is_regular()
                    && sidecar_permissions_are_safe(orig_target_mode, m.permissions) =>
            {
                m
            }
            Ok(Ok(m)) => {
                let close_ok = sftp_close_bounded(dst).await.is_ok();
                let _ = sftp_close_bounded(src).await;
                let owned_empty = OwnedRemoteObject {
                    role: RemoteObjectRole::BackupSidecar,
                    path: bak_remote.to_string(),
                    created_meta: Some(m.clone()),
                    written_bytes: 0,
                    written_digest: Some(ContentDigest::from_hasher(0, Sha256::new())),
                };
                let outcome = if close_ok {
                    self.cleanup_owned_sidecar(tab_id, sftp, &owned_empty, false)
                        .await
                } else {
                    CleanupOutcome::unverified(
                        bak_remote.to_string(),
                        format!("恢复副本句柄未能正常关闭，可能残留空文件「{bak_remote}」"),
                    )
                };
                return Err(append_cleanup_outcome(
                    NextShellError::business(
                        ErrorCode::RemoteCreateUnsupported,
                        format!(
                            "恢复副本「{bak_remote}」权限缺失、类型异常或超出安全范围（{:?}），已在首字节写入前拒绝覆盖",
                            m.permissions
                        ),
                    ),
                    outcome,
                ));
            }
            Ok(Err(e)) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                let _ = sftp_close_bounded(dst).await;
                let _ = sftp_close_bounded(src).await;
                let msg = format!(
                    "写入前无法核实恢复副本「{bak_remote}」属性（可能残留空文件），已拒绝覆盖: {e}"
                );
                return Err(append_cleanup_outcome(
                    NextShellError::business(ErrorCode::RemoteCreateUnsupported, msg.clone()),
                    CleanupOutcome::unverified(bak_remote.to_string(), msg),
                ));
            }
            Err(_) => {
                drop(dst);
                let _ = sftp_close_bounded(src).await;
                let msg = format!(
                    "写入前核实恢复副本「{bak_remote}」属性超时（可能残留空文件），已拒绝覆盖"
                );
                return Err(append_cleanup_outcome(
                    NextShellError::business(ErrorCode::RemoteCreateUnsupported, msg.clone()),
                    CleanupOutcome::unverified(bak_remote.to_string(), msg),
                ));
            }
        };
        let mut hasher = Sha256::new();
        let mut copied = 0u64;
        let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];

        let res: Result<()> = async {
            loop {
                if cancel.load(Ordering::Relaxed) {
                    return Err(NextShellError::business(
                        ErrorCode::TransferCancelled,
                        "已取消传输",
                    ));
                }
                let n = src
                    .read(&mut buf)
                    .await
                    .map_err(|e| NextShellError::Sftp(format!("读取原文件创建恢复副本失败: {e}")))?;
                if n == 0 {
                    break;
                }
                dst.write_all(&buf[..n])
                    .await
                    .map_err(|e| NextShellError::Sftp(format!("写入恢复副本失败: {e}")))?;
                hasher.update(&buf[..n]);
                copied += n as u64;
            }
            sftp_flush_bounded(&mut dst)
                .await
                .map_err(|e| NextShellError::Sftp(format!("刷新恢复副本失败: {e}")))?;
            if let SyncOutcome::Failed(msg, broken) = sftp_sync_bounded(&mut dst).await {
                if broken {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!("同步恢复副本失败: {msg}")));
            }
            Ok(())
        }
        .await;

        let _ = sftp_close_bounded(src).await;
        let copied_digest = ContentDigest::from_hasher(copied, hasher);
        let owned = OwnedRemoteObject {
            role: RemoteObjectRole::BackupSidecar,
            path: bak_remote.to_string(),
            created_meta: Some(bak_meta),
            written_bytes: copied,
            written_digest: Some(copied_digest.clone()),
        };

        if let Err(err) = res {
            let skip_close = err.to_string().contains("timed out");
            let outcome = if skip_close {
                drop(dst);
                CleanupOutcome::unverified(
                    bak_remote.to_string(),
                    format!(
                        "恢复副本句柄未能正常关闭，可能残留「{bak_remote}」（原文件保持完整）"
                    ),
                )
            } else {
                let _ = sftp_close_bounded(dst).await;
                self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await
            };
            return Err(append_cleanup_outcome(err, outcome));
        }
        if let Err(e) = sftp_close_bounded(dst).await {
            if is_io_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
            return Err(append_cleanup_outcome(
                NextShellError::Sftp(format!("关闭恢复副本失败，已拒绝覆盖: {e}")),
                outcome,
            ));
        }

        if copied_digest != confirmed_basis.digest {
            let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
            return Err(append_cleanup_outcome(
                NextShellError::business(
                    ErrorCode::TargetChanged,
                    "复制原文件建立恢复副本时内容与用户确认基准不一致，已拒绝覆盖",
                ),
                outcome,
            ));
        }

        let stat = match tokio::time::timeout(SFTP_FILE_OP_TIMEOUT, sftp.symlink_metadata(bak_remote))
            .await
        {
            Ok(Ok(s)) => s,
            _ => {
                let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
                return Err(append_cleanup_outcome(
                    NextShellError::business(
                        ErrorCode::RemoteCreateUnsupported,
                        format!("无法复核恢复副本「{bak_remote}」属性，已拒绝覆盖"),
                    ),
                    outcome,
                ));
            }
        };
        if stat.is_symlink()
            || !stat.is_regular()
            || !sidecar_permissions_are_safe(orig_target_mode, stat.permissions)
        {
            let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
            return Err(append_cleanup_outcome(
                NextShellError::business(
                    ErrorCode::RemoteCreateUnsupported,
                    format!("恢复副本「{bak_remote}」关闭后权限超出原文件安全范围或类型异常，已拒绝覆盖"),
                ),
                outcome,
            ));
        }

        // R01-P0-02 (F01-T02): Independently read back `.bak` and verify exact SHA-256 == confirmed original!
        let bak_basis = match self
            .stream_digest_remote(tab_id, sftp, bak_remote, Some(cancel))
            .await
        {
            Ok(b) => b,
            Err(e) => {
                let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
                return Err(append_cleanup_outcome(
                    NextShellError::Sftp(format!("无法回读校验恢复副本「{bak_remote}」，已拒绝覆盖: {e}")),
                    outcome,
                ));
            }
        };
        if bak_basis.digest != confirmed_basis.digest {
            let outcome = self.cleanup_owned_sidecar(tab_id, sftp, &owned, false).await;
            return Err(append_cleanup_outcome(
                NextShellError::business(
                    ErrorCode::TransferIncomplete,
                    format!(
                        "恢复副本回读校验不一致（预期 {} 字节 / {}，实际 {} 字节 / {}），已拒绝覆盖",
                        confirmed_basis.digest.len,
                        confirmed_basis.digest.to_hex(),
                        bak_basis.digest.len,
                        bak_basis.digest.to_hex()
                    ),
                ),
                outcome,
            ));
        }

        Ok(owned)
    }

    /// In-place overwrite (`WRITE | TRUNCATE`, WITHOUT `CREATE`) from a verified remote
    /// sidecar file (`staging_path` or `backup_path`), returning a structured `CommitFailure`
    /// so the caller knows EXACTLY whether the target may have been modified (R01-P0-03).
    async fn copy_remote_in_place_verified(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        src_remote: &str,
        dst_remote: &str,
        expected_digest: &ContentDigest,
        expected_target_basis: Option<&RemoteTargetBasis>,
    ) -> std::result::Result<(), CommitFailure> {
        let mut src = sftp.open(src_remote).await.map_err(|e| CommitFailure {
            phase: CommitPhaseReached::BeforeOpenTarget,
            target_may_be_modified: false,
            confirmed_modified_by_us: false,
            safe_to_auto_restore: false,
            written_bytes: 0,
            max_attempted_bytes: 0,
            confirmed_prefix_hasher: None,
            failing_chunk_bytes: None,
            transport_broken: is_sftp_transport_error(&e),
            message: format!("打开源副本失败: {e}"),
        })?;

        if let Some(exp_basis) = expected_target_basis {
            match self.stream_digest_remote(tab_id, sftp, dst_remote, None).await {
                Ok(now) if now == *exp_basis => {}
                Ok(_) => {
                    let _ = sftp_close_bounded(src).await;
                    return Err(CommitFailure {
                        phase: CommitPhaseReached::BeforeOpenTarget,
                        target_may_be_modified: false,
                        confirmed_modified_by_us: false,
                        safe_to_auto_restore: false,
                        written_bytes: 0,
                        max_attempted_bytes: 0,
                        confirmed_prefix_hasher: None,
                        failing_chunk_bytes: None,
                        transport_broken: false,
                        message: "打开目标前检测到外部变更，已停止提交".into(),
                    });
                }
                Err(e) => {
                    let _ = sftp_close_bounded(src).await;
                    return Err(CommitFailure {
                        phase: CommitPhaseReached::BeforeOpenTarget,
                        target_may_be_modified: false,
                        confirmed_modified_by_us: false,
                        safe_to_auto_restore: false,
                        written_bytes: 0,
                        max_attempted_bytes: 0,
                        confirmed_prefix_hasher: None,
                        failing_chunk_bytes: None,
                        transport_broken: false,
                        message: format!("打开目标前无法复核目标状态: {e}"),
                    });
                }
            }
        }

        // IMPORTANT: No CREATE flag so a deleted target is never silently re-created with wrong attrs.
        // Once we send `WRITE | TRUNCATE`, treat `target_may_be_modified = true`!
        let mut dst = sftp
            .open_with_flags_and_attributes(
                dst_remote,
                OpenFlags::WRITE | OpenFlags::TRUNCATE,
                FileAttributes::empty(),
            )
            .await
            .map_err(|e| {
                let _ = &src;
                CommitFailure {
                    phase: CommitPhaseReached::OpenTargetTruncateSent,
                    target_may_be_modified: true,
                    confirmed_modified_by_us: false,
                    safe_to_auto_restore: false,
                    written_bytes: 0,
                    max_attempted_bytes: 0,
                    confirmed_prefix_hasher: None,
                    failing_chunk_bytes: None,
                    transport_broken: is_sftp_transport_error(&e),
                    message: format!("打开目标文件原位提交失败: {e}"),
                }
            })?;

        let mut hasher = Sha256::new();
        let mut written = 0u64;
        let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];
        loop {
            let n = match src.read(&mut buf).await {
                Ok(n) => n,
                Err(e) => {
                    let broken = is_io_transport_error(&e);
                    let _ = sftp_close_bounded(dst).await;
                    let _ = sftp_close_bounded(src).await;
                    return Err(CommitFailure {
                        phase: CommitPhaseReached::WritingTarget,
                        target_may_be_modified: true,
                        confirmed_modified_by_us: !broken,
                        safe_to_auto_restore: !broken,
                        written_bytes: written,
                        max_attempted_bytes: written,
                        confirmed_prefix_hasher: Some(Box::new(hasher)),
                        failing_chunk_bytes: None,
                        transport_broken: broken,
                        message: format!("读取源副本失败: {e}"),
                    });
                }
            };
            if n == 0 {
                break;
            }
            if let Err(e) = dst.write_all(&buf[..n]).await {
                let broken = is_io_transport_error(&e);
                if !broken {
                    let _ = sftp_close_bounded(dst).await;
                    let _ = sftp_close_bounded(src).await;
                }
                return Err(CommitFailure {
                    phase: CommitPhaseReached::WritingTarget,
                    target_may_be_modified: true,
                    confirmed_modified_by_us: !broken,
                    safe_to_auto_restore: !broken,
                    written_bytes: written,
                    max_attempted_bytes: written.saturating_add(n as u64),
                    confirmed_prefix_hasher: Some(Box::new(hasher)),
                    failing_chunk_bytes: Some(buf[..n].to_vec()),
                    transport_broken: broken,
                    message: format!("原位写入目标失败: {e}"),
                });
            }
            // R03-N01: Flush each chunk before sending the next so `russh-sftp` never pipelines
            // later chunks past a failed write (prevents sparse zero-holes and makes
            // `[written_bytes, max_attempted_bytes]` exact for Phase ④ recovery verification).
            if let Err(e) = sftp_flush_bounded(&mut dst).await {
                let broken = is_io_transport_error(&e);
                if !broken && e.kind() != std::io::ErrorKind::TimedOut {
                    let _ = sftp_close_bounded(dst).await;
                    let _ = sftp_close_bounded(src).await;
                }
                return Err(CommitFailure {
                    phase: CommitPhaseReached::WritingTarget,
                    target_may_be_modified: true,
                    confirmed_modified_by_us: !broken,
                    safe_to_auto_restore: !broken,
                    written_bytes: written,
                    max_attempted_bytes: written.saturating_add(n as u64),
                    confirmed_prefix_hasher: Some(Box::new(hasher)),
                    failing_chunk_bytes: Some(buf[..n].to_vec()),
                    transport_broken: broken,
                    message: format!("原位写入目标失败: {e}"),
                });
            }
            hasher.update(&buf[..n]);
            written += n as u64;
        }

        if let Err(e) = sftp_flush_bounded(&mut dst).await {
            let broken = is_io_transport_error(&e);
            if e.kind() != std::io::ErrorKind::TimedOut {
                let _ = sftp_close_bounded(dst).await;
                let _ = sftp_close_bounded(src).await;
            }
            return Err(CommitFailure {
                phase: CommitPhaseReached::FinalizingTarget,
                target_may_be_modified: true,
                confirmed_modified_by_us: !broken,
                safe_to_auto_restore: !broken,
                written_bytes: written,
                max_attempted_bytes: written,
                confirmed_prefix_hasher: Some(Box::new(hasher)),
                failing_chunk_bytes: None,
                transport_broken: broken,
                message: format!("刷新目标失败: {e}"),
            });
        }
        if let SyncOutcome::Failed(msg, broken) = sftp_sync_bounded(&mut dst).await {
            if !broken {
                let _ = sftp_close_bounded(dst).await;
                let _ = sftp_close_bounded(src).await;
            }
            return Err(CommitFailure {
                phase: CommitPhaseReached::FinalizingTarget,
                target_may_be_modified: true,
                confirmed_modified_by_us: !broken,
                safe_to_auto_restore: !broken,
                written_bytes: written,
                max_attempted_bytes: written,
                confirmed_prefix_hasher: Some(Box::new(hasher)),
                failing_chunk_bytes: None,
                transport_broken: broken,
                message: format!("目标同步落盘失败: {msg}"),
            });
        }
        if let Err(e) = sftp_close_bounded(dst).await {
            let broken = is_io_transport_error(&e);
            if e.kind() != std::io::ErrorKind::TimedOut {
                let _ = sftp_close_bounded(src).await;
            }
            return Err(CommitFailure {
                phase: CommitPhaseReached::FinalizingTarget,
                target_may_be_modified: true,
                confirmed_modified_by_us: !broken,
                safe_to_auto_restore: !broken,
                written_bytes: written,
                max_attempted_bytes: written,
                confirmed_prefix_hasher: Some(Box::new(hasher)),
                failing_chunk_bytes: None,
                transport_broken: broken,
                message: format!("关闭目标句柄失败: {e}"),
            });
        }
        let _ = sftp_close_bounded(src).await;

        let written_digest = ContentDigest::from_hasher(written, hasher);
        if written_digest != *expected_digest {
            // R02-N02: Digest mismatch after close cannot prove target has no concurrent external edits.
            return Err(CommitFailure {
                phase: CommitPhaseReached::VerifyingTarget,
                target_may_be_modified: true,
                confirmed_modified_by_us: false,
                safe_to_auto_restore: false,
                written_bytes: written,
                max_attempted_bytes: written,
                confirmed_prefix_hasher: None,
                failing_chunk_bytes: None,
                transport_broken: false,
                message: format!(
                    "提交写入内容与预期不一致（预期 {} 字节，实际 {} 字节）",
                    expected_digest.len, written
                ),
            });
        }

        // R01-P0-02 / R02-N02 (F02-V01): Independent readback verification of final target!
        // On readback mismatch, NEVER auto-restore over a potential concurrent external edit!
        match self.stream_digest_remote(tab_id, sftp, dst_remote, None).await {
            Ok(actual) if actual.digest == *expected_digest => Ok(()),
            Ok(actual) => Err(CommitFailure {
                phase: CommitPhaseReached::VerifyingTarget,
                target_may_be_modified: true,
                confirmed_modified_by_us: false,
                safe_to_auto_restore: false,
                written_bytes: written,
                max_attempted_bytes: written,
                confirmed_prefix_hasher: None,
                failing_chunk_bytes: None,
                transport_broken: false,
                message: format!(
                    "最终目标内容回读校验失败（预期 {} 字节 / {}，实际 {} 字节 / {}）",
                    expected_digest.len,
                    expected_digest.to_hex(),
                    actual.digest.len,
                    actual.digest.to_hex()
                ),
            }),
            Err(e) => Err(CommitFailure {
                phase: CommitPhaseReached::VerifyingTarget,
                target_may_be_modified: true,
                confirmed_modified_by_us: false,
                safe_to_auto_restore: false,
                written_bytes: written,
                max_attempted_bytes: written,
                confirmed_prefix_hasher: None,
                failing_chunk_bytes: None,
                transport_broken: false,
                message: format!("最终目标回读校验失败: {e}"),
            }),
        }
    }

    /// A03 / R01-P0-05: Downloads a single remote file OR recursively downloads a remote directory
    /// to `local_path` using unique exclusive temp files, normalized local target locking acquired
    /// BEFORE inspecting/prompting, SHA-256 content-bound conflict confirmation (NO bare boolean
    /// overwrite bypass!), strict no-clobber/verified replacement, and channel-loss/SSH-disconnect
    /// cancellation safety.
    #[allow(clippy::too_many_arguments)]
    pub async fn download_path<F>(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        transfer_id: &str,
        remote_path: &str,
        local_path: &str,
        mut on_progress: F,
    ) -> Result<SftpTransferResult>
    where
        F: FnMut(SftpTransferProgress),
    {
        self.download_path_checked(
            tab_id,
            ssh,
            transfer_id,
            remote_path,
            local_path,
            |p| {
                on_progress(p);
                true
            },
        )
        .await
    }

    /// Variant of `download_path` whose progress callback returns `false` when the IPC channel
    /// is dead, immediately releasing pending conflicts and local locks.
    #[allow(clippy::too_many_arguments)]
    pub async fn download_path_checked<F>(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        transfer_id: &str,
        remote_path: &str,
        local_path: &str,
        mut on_progress: F,
    ) -> Result<SftpTransferResult>
    where
        F: FnMut(SftpTransferProgress) -> bool,
    {
        let cancel = self.register_cancel_flag(transfer_id).await;
        let mut ssh_closed = ssh.subscribe_closed();
        let sftp = match self.get_or_open(tab_id, ssh).await {
            Ok(s) => s,
            Err(e) => {
                self.unregister_cancel_flag(transfer_id).await;
                return Err(e);
            }
        };
        let res = self
            .download_path_inner(
                tab_id,
                &sftp,
                transfer_id,
                remote_path,
                local_path,
                &cancel,
                &mut ssh_closed,
                &mut on_progress,
            )
            .await;
        self.unregister_cancel_flag(transfer_id).await;
        res
    }

    #[allow(clippy::too_many_arguments)]
    async fn download_path_inner<F>(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        transfer_id: &str,
        remote_path: &str,
        local_path: &str,
        cancel: &AtomicBool,
        ssh_closed: &mut watch::Receiver<bool>,
        on_progress: &mut F,
    ) -> Result<SftpTransferResult>
    where
        F: FnMut(SftpTransferProgress) -> bool,
    {
        if cancel.load(Ordering::Relaxed) {
            let stats = TransferBatchStats {
                cancelled: 1,
                ..Default::default()
            };
            emit_phase(
                on_progress,
                transfer_id,
                "download",
                remote_path,
                local_path,
                0,
                0,
                0.0,
                TransferPhase::Cancelled,
                true,
                Some("已取消传输".into()),
                Some(ErrorCode::TransferCancelled),
                None,
                Some(stats),
            );
            return Err(NextShellError::business(
                ErrorCode::TransferCancelled,
                "已取消传输",
            ));
        }

        let meta = match sftp.metadata(remote_path).await {
            Ok(m) => m,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "Failed to stat '{remote_path}': {e}"
                )));
            }
        };

        let mut files: Vec<(String, PathBuf, Option<u64>)> = Vec::new();
        let mut local_dirs: Vec<PathBuf> = Vec::new();

        if meta.is_dir() {
            self.collect_remote_tree(
                tab_id,
                sftp,
                remote_path,
                Path::new(local_path),
                cancel,
                &mut local_dirs,
                &mut files,
            )
            .await?;
        } else {
            files.push((
                remote_path.to_string(),
                PathBuf::from(local_path),
                meta.size,
            ));
        }

        let total_bytes: u64 = files.iter().filter_map(|(_, _, sz)| *sz).sum();
        let mut stats = TransferBatchStats {
            total_files: files.len(),
            ..Default::default()
        };

        for d in &local_dirs {
            if cancel.load(Ordering::Relaxed) {
                stats.cancelled = stats.total_files;
                emit_phase(
                    on_progress,
                    transfer_id,
                    "download",
                    remote_path,
                    local_path,
                    0,
                    total_bytes,
                    0.0,
                    TransferPhase::Cancelled,
                    true,
                    Some("已取消传输".into()),
                    Some(ErrorCode::TransferCancelled),
                    None,
                    Some(stats),
                );
                return Err(NextShellError::business(
                    ErrorCode::TransferCancelled,
                    "已取消传输",
                ));
            }
            tokio::fs::create_dir_all(d)
                .await
                .map_err(|e| NextShellError::Sftp(format!("Failed to create local dir: {e}")))?;
        }

        let mut transferred = 0u64;
        let start = Instant::now();
        let mut last_emit = Instant::now();
        let mut policy = BatchConflictPolicy::Ask;
        let multi_file = files.len() > 1;
        let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];

        for (idx, (src_remote, initial_dst_local, expected_remote_size)) in
            files.iter().enumerate()
        {
            if cancel.load(Ordering::Relaxed) {
                stats.cancelled = files.len().saturating_sub(idx);
                emit_phase(
                    on_progress,
                    transfer_id,
                    "download",
                    remote_path,
                    local_path,
                    transferred,
                    total_bytes,
                    0.0,
                    TransferPhase::Cancelled,
                    true,
                    Some("已取消传输".into()),
                    Some(ErrorCode::TransferCancelled),
                    None,
                    Some(stats),
                );
                return Err(NextShellError::business(
                    ErrorCode::TransferCancelled,
                    "已取消传输",
                ));
            }

            let mut dst_local = initial_dst_local.clone();
            let mut retry_count = 0usize;
            let mut skip_file = false;
            let mut force_reprompt_reason: Option<String> = None;

            // R01-P0-05: Acquire per-target normalized local lock BEFORE inspecting/prompting,
            // and bind any replacement approval to BOTH path and exact SHA-256 `LocalTargetBasis`.
            let (local_lock, allow_replace, expected_basis) = loop {
                retry_count += 1;
                if retry_count > MAX_CONFLICT_RETRIES {
                    return Err(NextShellError::business(
                        ErrorCode::UploadConflict,
                        "下载冲突重试次数过多，已停止下载",
                    ));
                }

                let lock = self.local_locks.try_acquire(&dst_local)?;
                let state = inspect_local_target(&dst_local)?;
                match state {
                    LocalTargetState::Missing => break (Some(lock), false, None),
                    LocalTargetState::Directory => {
                        return Err(NextShellError::business(
                            ErrorCode::LocalReplaceFailed,
                            format!("本地目标「{}」是目录，拒绝覆盖", dst_local.display()),
                        ));
                    }
                    LocalTargetState::Symlink => {
                        return Err(NextShellError::business(
                            ErrorCode::LocalReplaceFailed,
                            format!("本地目标「{}」是符号链接，默认拒绝危险替换", dst_local.display()),
                        ));
                    }
                    LocalTargetState::Other => {
                        return Err(NextShellError::business(
                            ErrorCode::LocalReplaceFailed,
                            format!("本地目标「{}」不是普通文件，拒绝覆盖", dst_local.display()),
                        ));
                    }
                    LocalTargetState::RegularFile(snap) => {
                        let (basis_opt, allow_overwrite, basis_err) = match stream_digest_local(&dst_local) {
                            Ok(b) => (Some(b), true, None),
                            Err(e) => (
                                None,
                                false,
                                Some(format!(
                                    "无法可靠读取并校验本地已有文件，已禁用危险覆盖（可跳过、另存为或取消）: {e}"
                                )),
                            ),
                        };
                        let is_changed = force_reprompt_reason.is_some();
                        let decision = if !is_changed && matches!(policy, BatchConflictPolicy::SkipAll) {
                            TransferConflictResolution::Skip {
                                apply_to_remaining: true,
                            }
                        } else if !is_changed
                            && allow_overwrite
                            && matches!(policy, BatchConflictPolicy::OverwriteAll)
                        {
                            TransferConflictResolution::Overwrite {
                                apply_to_remaining: true,
                            }
                        } else {
                            let fname = dst_local
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("file")
                                .to_string();
                            let existing_mtime = snap.modified_ns.map(|ns| (ns / 1_000_000_000) as u64);
                            let reason = force_reprompt_reason.take().or(basis_err);
                            self.await_conflict_decision(
                                tab_id,
                                transfer_id,
                                "download",
                                src_remote,
                                &dst_local.to_string_lossy(),
                                &fname,
                                snap.len,
                                existing_mtime,
                                expected_remote_size.unwrap_or(0),
                                is_changed,
                                reason,
                                multi_file,
                                allow_overwrite,
                                transferred,
                                total_bytes,
                                cancel,
                                ssh_closed,
                                on_progress,
                            )
                            .await
                        };

                        match decision {
                            TransferConflictResolution::Skip { apply_to_remaining } => {
                                if apply_to_remaining {
                                    policy = BatchConflictPolicy::SkipAll;
                                }
                                stats.skipped += 1;
                                skip_file = true;
                                break (None, false, None);
                            }
                            TransferConflictResolution::Cancel => {
                                stats.cancelled = files.len().saturating_sub(idx);
                                emit_phase(
                                    on_progress,
                                    transfer_id,
                                    "download",
                                    remote_path,
                                    local_path,
                                    transferred,
                                    total_bytes,
                                    0.0,
                                    TransferPhase::Cancelled,
                                    true,
                                    Some("已取消传输".into()),
                                    Some(ErrorCode::TransferCancelled),
                                    None,
                                    Some(stats),
                                );
                                return Err(NextShellError::business(
                                    ErrorCode::TransferCancelled,
                                    "已取消传输",
                                ));
                            }
                            TransferConflictResolution::SaveAs { new_name } => {
                                let valid = validate_remote_entry_name(&new_name)?;
                                let parent = dst_local.parent().unwrap_or_else(|| Path::new("."));
                                dst_local = parent.join(valid);
                                drop(lock);
                                continue;
                            }
                            TransferConflictResolution::Overwrite { apply_to_remaining } => {
                                let Some(basis) = basis_opt else {
                                    force_reprompt_reason = Some(
                                        "缺少已验证的本地文件内容基准，已拒绝覆盖；请选择跳过、另存为或取消"
                                            .into(),
                                    );
                                    drop(lock);
                                    continue;
                                };
                                if apply_to_remaining {
                                    policy = BatchConflictPolicy::OverwriteAll;
                                }
                                break (Some(lock), true, Some(basis));
                            }
                        }
                    }
                }
            };

            if skip_file {
                continue;
            }
            let _local_lock = local_lock;

            let mut src = match sftp.open(src_remote).await {
                Ok(f) => f,
                Err(e) => {
                    if is_sftp_transport_error(&e) {
                        self.invalidate_session(tab_id).await;
                    }
                    return Err(NextShellError::Sftp(format!(
                        "Failed to open '{src_remote}': {e}"
                    )));
                }
            };

            let (temp_path, std_file) = create_unique_temp_file(&dst_local, transfer_id)?;
            let mut dst = tokio::fs::File::from_std(std_file);
            let mut written_this_file = 0u64;

            emit_phase(
                on_progress,
                transfer_id,
                "download",
                remote_path,
                local_path,
                transferred,
                total_bytes,
                0.0,
                TransferPhase::Transferring,
                false,
                None,
                None,
                None,
                None,
            );

            let stream_res: Result<()> = async {
                loop {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(NextShellError::business(
                            ErrorCode::TransferCancelled,
                            "已取消传输",
                        ));
                    }
                    let n = match src.read(&mut buf).await {
                        Ok(n) => n,
                        Err(e) => {
                            if is_io_transport_error(&e) {
                                self.invalidate_session(tab_id).await;
                            }
                            return Err(NextShellError::Sftp(format!("Remote read error: {e}")));
                        }
                    };
                    if n == 0 {
                        break;
                    }
                    dst.write_all(&buf[..n])
                        .await
                        .map_err(|e| NextShellError::Sftp(format!("Local write error: {e}")))?;
                    written_this_file += n as u64;
                    transferred += n as u64;
                    #[cfg(test)]
                    if let Some(err) = maybe_inject_download_write_error(written_this_file) {
                        return Err(NextShellError::Sftp(format!("Local write error: {err}")));
                    }

                    if last_emit.elapsed().as_millis() >= 80 || transferred == total_bytes {
                        let secs = start.elapsed().as_secs_f64().max(0.05);
                        emit_phase(
                            on_progress,
                            transfer_id,
                            "download",
                            remote_path,
                            local_path,
                            transferred,
                            total_bytes,
                            transferred as f64 / secs,
                            TransferPhase::Transferring,
                            false,
                            None,
                            None,
                            None,
                            None,
                        );
                        last_emit = Instant::now();
                    }
                }
                dst.flush()
                    .await
                    .map_err(|e| NextShellError::Sftp(format!("Local flush error: {e}")))?;
                dst.sync_all()
                    .await
                    .map_err(|e| NextShellError::Sftp(format!("Local sync error: {e}")))?;
                Ok(())
            }
            .await;

            let _ = src.close().await;
            drop(dst);

            if let Err(err) = stream_res {
                let note = cleanup_owned_temp_file(&temp_path);
                if err.error_code() == Some(&ErrorCode::TransferCancelled) {
                    stats.cancelled = files.len().saturating_sub(idx);
                    emit_phase(
                        on_progress,
                        transfer_id,
                        "download",
                        remote_path,
                        local_path,
                        transferred,
                        total_bytes,
                        0.0,
                        TransferPhase::Cancelled,
                        true,
                        Some(append_cleanup_note(err, note.clone()).to_string()),
                        Some(ErrorCode::TransferCancelled),
                        None,
                        Some(stats),
                    );
                    return Err(append_cleanup_note(
                        NextShellError::business(ErrorCode::TransferCancelled, "已取消传输"),
                        note,
                    ));
                }
                return Err(append_cleanup_note(err, note));
            }

            // Verify byte count against known remote regular file size before committing
            if let Some(expected_sz) = expected_remote_size {
                if written_this_file != *expected_sz {
                    let note = cleanup_owned_temp_file(&temp_path);
                    let err = NextShellError::business(
                        ErrorCode::TransferIncomplete,
                        format!(
                            "下载内容不完整（预期 {expected_sz} 字节，实际写入 {written_this_file} 字节），已拒绝提交以保护本地文件"
                        ),
                    );
                    return Err(append_cleanup_note(err, note));
                }
            }

            // Re-check cancellation right before final local commit
            if cancel.load(Ordering::Relaxed) {
                let note = cleanup_owned_temp_file(&temp_path);
                stats.cancelled = files.len().saturating_sub(idx);
                emit_phase(
                    on_progress,
                    transfer_id,
                    "download",
                    remote_path,
                    local_path,
                    transferred,
                    total_bytes,
                    0.0,
                    TransferPhase::Cancelled,
                    true,
                    Some("已取消传输".into()),
                    Some(ErrorCode::TransferCancelled),
                    None,
                    Some(stats),
                );
                return Err(append_cleanup_note(
                    NextShellError::business(ErrorCode::TransferCancelled, "已取消传输"),
                    note,
                ));
            }

            emit_phase(
                on_progress,
                transfer_id,
                "download",
                remote_path,
                local_path,
                transferred,
                total_bytes,
                0.0,
                TransferPhase::Committing,
                false,
                None,
                None,
                None,
                None,
            );

            // A03-03 / R01-P0-05: Commit WITHOUT EVER deleting original target on failure,
            // verifying full SHA-256 `expected_basis` before replacing.
            if let Err(err) = commit_temp_file_with_basis(
                &temp_path,
                &dst_local,
                allow_replace,
                expected_basis.as_ref().map(|b| &b.snapshot),
                expected_basis.as_ref(),
            ) {
                let note = cleanup_owned_temp_file(&temp_path);
                return Err(append_cleanup_note(err, note));
            }

            stats.succeeded += 1;
        }

        let final_status = if stats.succeeded == 0 && stats.skipped > 0 {
            TransferPhase::Skipped
        } else {
            TransferPhase::Completed
        };
        let secs = start.elapsed().as_secs_f64().max(0.05);
        emit_phase_full(
            on_progress,
            transfer_id,
            "download",
            remote_path,
            local_path,
            transferred,
            total_bytes.max(transferred),
            transferred as f64 / secs,
            final_status.clone(),
            true,
            None,
            None,
            None,
            Some(BackupStatus::None),
            None,
            Some(stats.clone()),
        );

        Ok(SftpTransferResult {
            root_path: local_path.to_string(),
            status: final_status,
            stats,
            message: None,
            backup_path: None,
            backup_status: Some(BackupStatus::None),
            cleanup_warning: None,
            error_code: None,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn collect_remote_tree(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        remote_root: &str,
        local_root: &Path,
        cancel: &AtomicBool,
        local_dirs: &mut Vec<PathBuf>,
        files: &mut Vec<(String, PathBuf, Option<u64>)>,
    ) -> Result<()> {
        let mut stack = vec![(remote_root.to_string(), local_root.to_path_buf())];
        while let Some((rdir, ldir)) = stack.pop() {
            if cancel.load(Ordering::Relaxed) {
                return Err(NextShellError::business(
                    ErrorCode::TransferCancelled,
                    "已取消传输",
                ));
            }
            local_dirs.push(ldir.clone());
            let entries = match sftp.read_dir(&rdir).await {
                Ok(e) => e,
                Err(e) => {
                    if is_sftp_transport_error(&e) {
                        self.invalidate_session(tab_id).await;
                    }
                    return Err(NextShellError::Sftp(format!(
                        "Failed to read remote dir '{rdir}': {e}"
                    )));
                }
            };
            for entry in entries {
                if cancel.load(Ordering::Relaxed) {
                    return Err(NextShellError::business(
                        ErrorCode::TransferCancelled,
                        "已取消传输",
                    ));
                }
                let name = entry.file_name();
                if name == "." || name == ".." {
                    continue;
                }
                let child_remote = join_remote_path(&rdir, &name);
                let child_local = ldir.join(&name);
                let meta = entry.metadata();
                if meta.is_dir() && !meta.is_symlink() {
                    stack.push((child_remote, child_local));
                } else if !meta.is_symlink() {
                    files.push((child_remote, child_local, meta.size));
                }
            }
        }
        Ok(())
    }
}

struct OverwriteOutcome {
    cleanup: CleanupOutcome,
}

fn backup_status_rank(s: BackupStatus) -> u8 {
    match s {
        BackupStatus::None => 0,
        BackupStatus::Cleaned => 1,
        BackupStatus::Active => 2,
        BackupStatus::Unverified => 3,
        BackupStatus::Preserved => 4,
    }
}

fn merge_backup_status(a: BackupStatus, b: BackupStatus) -> BackupStatus {
    if backup_status_rank(b) > backup_status_rank(a) {
        b
    } else {
        a
    }
}

fn combine_cleanup(a: CleanupOutcome, b: CleanupOutcome) -> CleanupOutcome {
    CleanupOutcome {
        warning: combine_notes(a.warning, b.warning),
        residual_path: b.residual_path.or(a.residual_path),
        status: merge_backup_status(a.status, b.status),
    }
}

fn extract_error_backup_details(
    err: &NextShellError,
) -> (Option<String>, Option<BackupStatus>, Option<String>) {
    match err {
        NextShellError::Business {
            backup_path,
            backup_status,
            cleanup_warning,
            ..
        } => (backup_path.clone(), *backup_status, cleanup_warning.clone()),
        NextShellError::SftpWithDetails {
            backup_path,
            backup_status,
            cleanup_warning,
            ..
        } => (backup_path.clone(), *backup_status, cleanup_warning.clone()),
        _ => (None, None, None),
    }
}

fn append_cleanup_outcome(err: NextShellError, outcome: CleanupOutcome) -> NextShellError {
    let Some(extra) = outcome.warning else {
        return err;
    };
    match err {
        NextShellError::Business {
            code,
            message,
            backup_path,
            backup_status,
            cleanup_warning,
            remote_mtime,
        } => NextShellError::Business {
            code,
            message: format!("{message}；{extra}"),
            backup_path: backup_path.or(outcome.residual_path),
            backup_status: Some(merge_backup_status(
                backup_status.unwrap_or(BackupStatus::None),
                outcome.status,
            )),
            cleanup_warning: combine_notes(cleanup_warning, Some(extra)),
            remote_mtime,
        },
        NextShellError::SftpWithDetails {
            message,
            backup_path,
            backup_status,
            cleanup_warning,
        } => NextShellError::sftp_with_details(
            format!("{message}；{extra}"),
            backup_path.or(outcome.residual_path),
            merge_backup_status(backup_status.unwrap_or(BackupStatus::None), outcome.status),
            combine_notes(cleanup_warning, Some(extra)),
        ),
        NextShellError::Sftp(msg) => NextShellError::sftp_with_details(
            format!("{msg}；{extra}"),
            outcome.residual_path,
            outcome.status,
            Some(extra),
        ),
        other => NextShellError::sftp_with_details(
            format!("{other}；{extra}"),
            outcome.residual_path,
            outcome.status,
            Some(extra),
        ),
    }
}

fn append_cleanup_note(err: NextShellError, note: Option<String>) -> NextShellError {
    let Some(extra) = note else {
        return err;
    };
    match err {
        NextShellError::Business {
            code,
            message,
            backup_path,
            backup_status,
            cleanup_warning,
            remote_mtime,
        } => NextShellError::Business {
            code,
            message: format!("{message}；{extra}"),
            backup_path,
            backup_status,
            cleanup_warning: combine_notes(cleanup_warning, Some(extra)),
            remote_mtime,
        },
        NextShellError::SftpWithDetails {
            message,
            backup_path,
            backup_status,
            cleanup_warning,
        } => NextShellError::sftp_with_details(
            format!("{message}；{extra}"),
            backup_path,
            backup_status.unwrap_or(BackupStatus::None),
            combine_notes(cleanup_warning, Some(extra)),
        ),
        NextShellError::Sftp(msg) => NextShellError::Sftp(format!("{msg}；{extra}")),
        other => NextShellError::Sftp(format!("{other}；{extra}")),
    }
}

fn combine_notes(a: Option<String>, b: Option<String>) -> Option<String> {
    match (a, b) {
        (Some(x), Some(y)) => Some(format!("{x}；{y}")),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_phase<F: FnMut(SftpTransferProgress) -> bool>(
    on_progress: &mut F,
    transfer_id: &str,
    direction: &str,
    remote_path: &str,
    local_path: &str,
    transferred: u64,
    total: u64,
    speed_bps: f64,
    phase: TransferPhase,
    done: bool,
    error: Option<String>,
    error_code: Option<ErrorCode>,
    backup_path: Option<String>,
    stats: Option<TransferBatchStats>,
) {
    emit_phase_full(
        on_progress,
        transfer_id,
        direction,
        remote_path,
        local_path,
        transferred,
        total,
        speed_bps,
        phase,
        done,
        error,
        error_code,
        backup_path,
        None,
        None,
        stats,
    );
}

#[allow(clippy::too_many_arguments)]
fn emit_phase_full<F: FnMut(SftpTransferProgress) -> bool>(
    on_progress: &mut F,
    transfer_id: &str,
    direction: &str,
    remote_path: &str,
    local_path: &str,
    transferred: u64,
    total: u64,
    speed_bps: f64,
    phase: TransferPhase,
    done: bool,
    error: Option<String>,
    error_code: Option<ErrorCode>,
    backup_path: Option<String>,
    backup_status: Option<BackupStatus>,
    cleanup_warning: Option<String>,
    stats: Option<TransferBatchStats>,
) {
    let cancelled = phase == TransferPhase::Cancelled;
    let _ = on_progress(SftpTransferProgress {
        transfer_id: transfer_id.to_string(),
        direction: direction.into(),
        remote_path: remote_path.to_string(),
        local_path: local_path.to_string(),
        transferred_bytes: transferred,
        total_bytes: total,
        speed_bps,
        done,
        cancelled,
        error,
        error_code,
        phase: Some(phase),
        conflict: None,
        backup_path,
        backup_status,
        cleanup_warning,
        stats,
    });
}

type LocalTreeScan = (Vec<String>, Vec<(PathBuf, String, u64)>);

fn collect_local_tree_cancellable(
    local_root: &Path,
    remote_root: &str,
    cancel: &AtomicBool,
) -> Result<LocalTreeScan> {
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let mut stack = vec![(local_root.to_path_buf(), remote_root.to_string())];
    while let Some((ldir, rdir)) = stack.pop() {
        if cancel.load(Ordering::Relaxed) {
            return Err(NextShellError::business(
                ErrorCode::TransferCancelled,
                "已取消传输",
            ));
        }
        dirs.push(rdir.clone());
        let rd = std::fs::read_dir(&ldir)
            .map_err(|e| NextShellError::Sftp(format!("Failed to read local dir: {e}")))?;
        for entry in rd.flatten() {
            if cancel.load(Ordering::Relaxed) {
                return Err(NextShellError::business(
                    ErrorCode::TransferCancelled,
                    "已取消传输",
                ));
            }
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            // Use symlink_metadata (lstat) to avoid following symlink loops during recursive upload.
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            let child_remote = join_remote_path(&rdir, name);
            if meta.is_dir() {
                stack.push((path, child_remote));
            } else if meta.is_file() {
                files.push((path, child_remote, meta.len()));
            }
            #[cfg(test)]
            notify_local_scan_entry(files.len(), dirs.len());
        }
    }
    Ok((dirs, files))
}

#[cfg(test)]
type ScanEntryHook = Arc<dyn Fn(usize, usize) + Send + Sync>;

#[cfg(test)]
type DownloadWriteHook = Arc<dyn Fn(u64) -> Option<std::io::Error> + Send + Sync>;

#[cfg(test)]
static TEST_SCAN_ENTRY_HOOK: std::sync::Mutex<Option<ScanEntryHook>> = std::sync::Mutex::new(None);

#[cfg(test)]
static TEST_DOWNLOAD_WRITE_HOOK: std::sync::Mutex<Option<DownloadWriteHook>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
fn notify_local_scan_entry(files_seen: usize, dirs_seen: usize) {
    let hook = TEST_SCAN_ENTRY_HOOK
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    if let Some(f) = hook {
        f(files_seen, dirs_seen);
    }
}

#[cfg(test)]
fn maybe_inject_download_write_error(bytes_written: u64) -> Option<std::io::Error> {
    let hook = TEST_DOWNLOAD_WRITE_HOOK
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    hook.and_then(|f| f(bytes_written))
}

pub fn join_remote_path(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", dir.trim_end_matches('/'), name)
    }
}

pub fn format_unix_permissions(mode: u32, is_dir: bool, is_symlink: bool) -> (String, String) {
    let prefix = if is_symlink {
        'l'
    } else if is_dir {
        'd'
    } else {
        '-'
    };
    let bits = [
        (0o400, 'r'),
        (0o200, 'w'),
        (0o100, 'x'),
        (0o040, 'r'),
        (0o020, 'w'),
        (0o010, 'x'),
        (0o004, 'r'),
        (0o002, 'w'),
        (0o001, 'x'),
    ];
    let mut s = String::with_capacity(10);
    s.push(prefix);
    for (mask, ch) in bits {
        s.push(if mode & mask != 0 { ch } else { '-' });
    }
    let octal = format!("{:03o}", mode & 0o777);
    (s, octal)
}

pub fn looks_like_binary(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(8192)];
    sample.contains(&0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_permissions_and_paths() {
        assert_eq!(join_remote_path("/", "etc"), "/etc");
        assert_eq!(
            join_remote_path("/etc/nginx/", "nginx.conf"),
            "/etc/nginx/nginx.conf"
        );

        let (s1, o1) = format_unix_permissions(0o100644, false, false);
        assert_eq!(s1, "-rw-r--r--");
        assert_eq!(o1, "644");

        let (s2, o2) = format_unix_permissions(0o040755, true, false);
        assert_eq!(s2, "drwxr-xr-x");
        assert_eq!(o2, "755");
    }

    #[test]
    fn detects_binary_content() {
        assert!(!looks_like_binary(b"hello world\nkey=value\n"));
        assert!(looks_like_binary(b"\x7fELF\x02\x01\x01\x00"));
    }

    #[test]
    fn validates_remote_entry_names() {
        assert!(validate_remote_entry_name("nginx.conf").is_ok());
        assert!(validate_remote_entry_name("中文 配置 1.yaml").is_ok());
        assert!(validate_remote_entry_name("").is_err());
        assert!(validate_remote_entry_name("   ").is_err());
        assert!(validate_remote_entry_name(".").is_err());
        assert!(validate_remote_entry_name("..").is_err());
        assert!(validate_remote_entry_name("a/b").is_err());
        assert!(validate_remote_entry_name(r"a\b").is_err());
        assert!(validate_remote_entry_name("a\0b").is_err());
    }

    #[test]
    fn generates_unique_temp_part_paths_safely() {
        let p1 = format_unique_temp_path(Path::new("/tmp/archive.tar.gz"), "dl-123", "aaa111");
        let p2 = format_unique_temp_path(Path::new("/tmp/archive.tar.gz"), "dl-123", "bbb222");
        assert_ne!(p1, p2);
        assert!(p1.to_string_lossy().ends_with(".part"));
        assert!(p1.file_name().unwrap().to_string_lossy().len() <= 120);
    }

    struct HookReset(&'static std::sync::Mutex<Option<ScanEntryHook>>);
    impl Drop for HookReset {
        fn drop(&mut self) {
            *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
        }
    }

    struct DownloadHookReset;
    impl Drop for DownloadHookReset {
        fn drop(&mut self) {
            *TEST_DOWNLOAD_WRITE_HOOK
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = None;
        }
    }

    #[derive(Clone, Default)]
    struct MinimalRemoteFs {
        data: Arc<Vec<u8>>,
        mkdir_calls: Arc<AtomicU64>,
        open_calls: Arc<AtomicU64>,
        read_offsets: Arc<std::sync::Mutex<HashMap<String, u64>>>,
    }

    impl russh_sftp::server::Handler for MinimalRemoteFs {
        type Error = StatusCode;

        fn unimplemented(&self) -> Self::Error {
            StatusCode::OpUnsupported
        }

        async fn stat(
            &mut self,
            id: u32,
            path: String,
        ) -> std::result::Result<russh_sftp::protocol::Attrs, Self::Error> {
            if path == "/remote/payload.bin" {
                Ok(russh_sftp::protocol::Attrs {
                    id,
                    attrs: FileAttributes {
                        size: Some(self.data.len() as u64),
                        permissions: Some(0o100644),
                        uid: Some(1000),
                        gid: Some(1000),
                        mtime: Some(1_700_000_000),
                        ..Default::default()
                    },
                })
            } else {
                Err(StatusCode::NoSuchFile)
            }
        }

        async fn lstat(
            &mut self,
            id: u32,
            path: String,
        ) -> std::result::Result<russh_sftp::protocol::Attrs, Self::Error> {
            self.stat(id, path).await
        }

        async fn mkdir(
            &mut self,
            id: u32,
            _path: String,
            _attrs: FileAttributes,
        ) -> std::result::Result<russh_sftp::protocol::Status, Self::Error> {
            self.mkdir_calls.fetch_add(1, Ordering::Relaxed);
            Ok(russh_sftp::protocol::Status {
                id,
                status_code: StatusCode::Ok,
                error_message: String::new(),
                language_tag: String::new(),
            })
        }

        async fn open(
            &mut self,
            id: u32,
            path: String,
            _pflags: OpenFlags,
            _attrs: FileAttributes,
        ) -> std::result::Result<russh_sftp::protocol::Handle, Self::Error> {
            self.open_calls.fetch_add(1, Ordering::Relaxed);
            if path == "/remote/payload.bin" {
                let handle = format!("h-{id}");
                self.read_offsets.lock().unwrap().insert(handle.clone(), 0);
                Ok(russh_sftp::protocol::Handle { id, handle })
            } else {
                Err(StatusCode::NoSuchFile)
            }
        }

        async fn read(
            &mut self,
            id: u32,
            handle: String,
            offset: u64,
            len: u32,
        ) -> std::result::Result<russh_sftp::protocol::Data, Self::Error> {
            let _ = self.read_offsets.lock().unwrap().get(&handle).ok_or(StatusCode::Failure)?;
            let start = offset as usize;
            if start >= self.data.len() {
                return Err(StatusCode::Eof);
            }
            let end = start.saturating_add(len as usize).min(self.data.len());
            Ok(russh_sftp::protocol::Data {
                id,
                data: self.data[start..end].to_vec(),
            })
        }

        async fn close(
            &mut self,
            id: u32,
            handle: String,
        ) -> std::result::Result<russh_sftp::protocol::Status, Self::Error> {
            self.read_offsets.lock().unwrap().remove(&handle);
            Ok(russh_sftp::protocol::Status {
                id,
                status_code: StatusCode::Ok,
                error_message: String::new(),
                language_tag: String::new(),
            })
        }
    }

    #[tokio::test]
    async fn a02_t16_collect_local_tree_cancellable_stops_mid_scan_with_zero_remote_ops() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("scan_root");
        for i in 0..6 {
            let sub = root.join(format!("sub_{i}"));
            std::fs::create_dir_all(&sub).unwrap();
            std::fs::write(sub.join(format!("f_{i}.txt")), b"payload").unwrap();
        }

        let cancel = Arc::new(AtomicBool::new(false));
        let seen_at_cancel = Arc::new(AtomicU64::new(0));
        let total_entries_seen = Arc::new(AtomicU64::new(0));

        {
            let cancel_cb = cancel.clone();
            let seen_cb = seen_at_cancel.clone();
            let total_cb = total_entries_seen.clone();
            *TEST_SCAN_ENTRY_HOOK.lock().unwrap() = Some(Arc::new(move |files_seen, dirs_seen| {
                let count = (files_seen + dirs_seen) as u64;
                total_cb.store(count, Ordering::Relaxed);
                if count >= 2 && !cancel_cb.swap(true, Ordering::Relaxed) {
                    seen_cb.store(count, Ordering::Relaxed);
                }
            }));
            let _reset = HookReset(&TEST_SCAN_ENTRY_HOOK);

            let (client_io, server_io) = tokio::io::duplex(64 * 1024);
            let fs = MinimalRemoteFs::default();
            let mkdir_calls = fs.mkdir_calls.clone();
            let open_calls = fs.open_calls.clone();
            let srv = tokio::spawn(async move {
                russh_sftp::server::run(server_io, fs).await;
            });
            let sftp = SftpSession::new(client_io).await.unwrap();
            let mgr = SftpManager::new();
            let (_tx, mut rx) = watch::channel(false);
            let mut terminal = None;
            let err = mgr
                .upload_path_inner(
                    "t-scan",
                    &sftp,
                    "up-mid-scan",
                    root.to_str().unwrap(),
                    "/remote",
                    cancel.clone(),
                    &mut rx,
                    &mut |p| {
                        if p.done {
                            terminal = Some(p);
                        }
                        true
                    },
                )
                .await
                .unwrap_err();
            assert_eq!(err.error_code(), Some(&ErrorCode::TransferCancelled));
            assert!(
                total_entries_seen.load(Ordering::Relaxed) < 12,
                "scan must stop early before visiting all 12 entries (got {})",
                total_entries_seen.load(Ordering::Relaxed)
            );
            assert!(seen_at_cancel.load(Ordering::Relaxed) >= 2);
            assert_eq!(mkdir_calls.load(Ordering::Relaxed), 0);
            assert_eq!(open_calls.load(Ordering::Relaxed), 0);
            assert_eq!(
                terminal.and_then(|p| p.phase),
                Some(TransferPhase::Cancelled)
            );
            drop(sftp);
            let _ = srv.await;
        }
    }

    #[tokio::test]
    async fn a03_t05_real_download_path_inner_write_failure_cleans_part_and_preserves_target() {
        let dir = tempfile::tempdir().unwrap();
        let dst = dir.path().join("target.bin");
        let original = b"LOCAL-ORIGINAL-SHA256-MUST-STAY-INTACT".to_vec();
        std::fs::write(&dst, &original).unwrap();
        let orig_digest = local_fs::stream_digest_local(&dst).unwrap();

        let remote_payload = vec![b'R'; 256 * 1024];
        let injected_after_bytes = Arc::new(AtomicU64::new(0));
        let inj_cb = injected_after_bytes.clone();
        *TEST_DOWNLOAD_WRITE_HOOK.lock().unwrap() = Some(Arc::new(move |written| {
            if written > 0
                && inj_cb
                    .compare_exchange(0, written, Ordering::Relaxed, Ordering::Relaxed)
                    .is_ok()
            {
                Some(std::io::Error::new(
                    std::io::ErrorKind::StorageFull,
                    "injected mid-write storage full",
                ))
            } else {
                None
            }
        }));
        let _reset = DownloadHookReset;

        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let fs = MinimalRemoteFs {
            data: Arc::new(remote_payload),
            ..Default::default()
        };
        let srv = tokio::spawn(async move {
            russh_sftp::server::run(server_io, fs).await;
        });
        let sftp = SftpSession::new(client_io).await.unwrap();
        let mgr = Arc::new(SftpManager::new());
        let cancel = AtomicBool::new(false);
        let (_tx, mut rx) = watch::channel(false);
        let (cf_tx, mut cf_rx) = tokio::sync::mpsc::unbounded_channel::<TransferConflictPayload>();
        let m_res = mgr.clone();
        let responder = tokio::spawn(async move {
            let cf = cf_rx.recv().await.unwrap();
            m_res.resolve_transfer_conflict(
                &cf.tab_id,
                &cf.transfer_id,
                &cf.conflict_id,
                TransferConflictResolution::Overwrite {
                    apply_to_remaining: false,
                },
            );
        });

        let err = mgr
            .download_path_inner(
                "t-dl-disk",
                &sftp,
                "dl-mid-write-fail",
                "/remote/payload.bin",
                dst.to_str().unwrap(),
                &cancel,
                &mut rx,
                &mut |p| {
                    if let Some(c) = p.conflict {
                        let _ = cf_tx.send(c);
                    }
                    true
                },
            )
            .await
            .unwrap_err();
        responder.await.unwrap();

        assert!(err.to_string().contains("Local write error"), "got: {err}");
        assert!(
            injected_after_bytes.load(Ordering::Relaxed) > 0,
            "at least 1 real chunk must be written to .part before injecting failure"
        );
        let after_digest = local_fs::stream_digest_local(&dst).unwrap();
        assert_eq!(after_digest, orig_digest);
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().ends_with(".part"))
            .collect();
        assert!(leftovers.is_empty(), ".part file must be cleaned on write failure");
        drop(sftp);
        let _ = srv.await;
    }

    #[tokio::test]
    async fn sidecar_permissions_safety_check() {
        assert!(sidecar_permissions_are_safe(Some(0o640), Some(0o600)));
        assert!(sidecar_permissions_are_safe(Some(0o644), Some(0o600)));
        assert!(!sidecar_permissions_are_safe(Some(0o600), Some(0o644)));
        assert!(!sidecar_permissions_are_safe(Some(0o640), Some(0o644)));
        assert!(!sidecar_permissions_are_safe(Some(0o600), Some(0o666)));
        assert!(!sidecar_permissions_are_safe(Some(0o600), None));
        assert!(!sidecar_permissions_are_safe(None, None));
        assert!(!sidecar_permissions_are_safe(Some(0o755), Some(0o700)));
    }
}
