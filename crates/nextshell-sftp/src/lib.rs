use nextshell_core::{
    NextShellError, Result, SftpDirListing, SftpEntry, SftpReadTextResult, SftpTransferProgress,
    SftpWriteTextResult,
};
use nextshell_terminal::SshSession;
use russh_sftp::client::error::Error as SftpClientError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::FileAttributes;
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::RwLock;

const MAX_INLINE_EDIT_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB safety cap for inline editor
const TRANSFER_CHUNK_SIZE: usize = 64 * 1024;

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
            | std::io::ErrorKind::Other
    )
}

#[derive(Default)]
pub struct SftpManager {
    sessions: RwLock<HashMap<String, Arc<SftpSession>>>,
    cancellations: RwLock<HashMap<String, Arc<AtomicBool>>>,
}

impl SftpManager {
    pub fn new() -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
            cancellations: RwLock::new(HashMap::new()),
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

    async fn invalidate_session(&self, tab_id: &str) {
        self.sessions.write().await.remove(tab_id);
    }

    pub async fn close(&self, tab_id: &str) {
        if let Some(sess) = self.sessions.write().await.remove(tab_id) {
            let _ = sess.close().await;
        }
    }

    pub async fn cancel_transfer(&self, transfer_id: &str) -> bool {
        if let Some(flag) = self.cancellations.read().await.get(transfer_id) {
            flag.store(true, Ordering::Relaxed);
            true
        } else {
            false
        }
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
                            return Err(NextShellError::Sftp(format!(
                                "REMOTE_CONFLICT:{current}"
                            )));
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
        if let Err(e) = file.flush().await {
            if is_io_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "Failed to flush '{remote_path}': {e}"
            )));
        }
        drop(file);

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

    pub async fn create_file(&self, tab_id: &str, ssh: &SshSession, path: &str) -> Result<()> {
        let sftp = self.get_or_open(tab_id, ssh).await?;
        let mut f = match sftp.create(path).await {
            Ok(f) => f,
            Err(e) => {
                if is_sftp_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                }
                return Err(NextShellError::Sftp(format!(
                    "Failed to create file '{path}': {e}"
                )));
            }
        };
        if let Err(e) = f.flush().await {
            if is_io_transport_error(&e) {
                self.invalidate_session(tab_id).await;
            }
            return Err(NextShellError::Sftp(format!(
                "Failed to flush '{path}': {e}"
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

    /// Uploads a single file OR recursively uploads a local directory into `remote_dir`.
    pub async fn upload_path<F>(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        transfer_id: &str,
        local_path: &str,
        remote_dir: &str,
        mut on_progress: F,
    ) -> Result<String>
    where
        F: FnMut(SftpTransferProgress),
    {
        let sftp = self.get_or_open(tab_id, ssh).await?;
        let cancel = self.register_cancel_flag(transfer_id).await;
        let res = self
            .upload_path_inner(
                tab_id,
                &sftp,
                transfer_id,
                local_path,
                remote_dir,
                &cancel,
                &mut on_progress,
            )
            .await;
        self.unregister_cancel_flag(transfer_id).await;
        res
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_path_inner<F>(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        transfer_id: &str,
        local_path: &str,
        remote_dir: &str,
        cancel: &AtomicBool,
        on_progress: &mut F,
    ) -> Result<String>
    where
        F: FnMut(SftpTransferProgress),
    {
        let local = PathBuf::from(local_path);
        let file_name = local
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| NextShellError::Sftp("Invalid local path".into()))?
            .to_string();
        let root_remote = join_remote_path(remote_dir, &file_name);

        let meta = tokio::fs::symlink_metadata(&local)
            .await
            .map_err(|e| NextShellError::Sftp(format!("Cannot read local path: {e}")))?;

        let (dirs_to_create, files) = if meta.is_dir() {
            let local_clone = local.clone();
            let root_clone = root_remote.clone();
            tokio::task::spawn_blocking(move || collect_local_tree(&local_clone, &root_clone))
                .await
                .map_err(|e| NextShellError::Sftp(format!("Failed to scan local folder: {e}")))??
        } else {
            let file_meta = tokio::fs::metadata(&local)
                .await
                .map_err(|e| NextShellError::Sftp(format!("Cannot read local file: {e}")))?;
            (Vec::new(), vec![(local, root_remote.clone(), file_meta.len())])
        };

        let total_bytes: u64 = files.iter().map(|(_, _, sz)| *sz).sum();

        for d in &dirs_to_create {
            if cancel.load(Ordering::Relaxed) {
                emit_cancelled(
                    on_progress,
                    transfer_id,
                    "upload",
                    &root_remote,
                    local_path,
                    0,
                    total_bytes,
                );
                return Err(NextShellError::Sftp("Transfer cancelled".into()));
            }
            match sftp.metadata(d).await {
                Ok(existing) if existing.is_dir() => {}
                Ok(_) => {
                    return Err(NextShellError::Sftp(format!(
                        "Remote path '{d}' already exists as a file"
                    )));
                }
                Err(e) if is_sftp_transport_error(&e) => {
                    self.invalidate_session(tab_id).await;
                    return Err(NextShellError::Sftp(format!(
                        "Failed to inspect remote dir '{d}': {e}"
                    )));
                }
                Err(_) => {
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
        let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];

        for (src_path, dst_remote, _) in files {
            let mut src = tokio::fs::File::open(&src_path)
                .await
                .map_err(|e| NextShellError::Sftp(format!("Failed to open local file: {e}")))?;
            let mut dst = match sftp.create(&dst_remote).await {
                Ok(f) => f,
                Err(e) => {
                    if is_sftp_transport_error(&e) {
                        self.invalidate_session(tab_id).await;
                    }
                    return Err(NextShellError::Sftp(format!(
                        "Failed to create remote file '{dst_remote}': {e}"
                    )));
                }
            };

            loop {
                if cancel.load(Ordering::Relaxed) {
                    drop(dst);
                    let _ = sftp.remove_file(&dst_remote).await;
                    emit_cancelled(
                        on_progress,
                        transfer_id,
                        "upload",
                        &root_remote,
                        local_path,
                        transferred,
                        total_bytes,
                    );
                    return Err(NextShellError::Sftp("Transfer cancelled".into()));
                }
                let n = match src.read(&mut buf).await {
                    Ok(n) => n,
                    Err(e) => {
                        drop(dst);
                        let _ = sftp.remove_file(&dst_remote).await;
                        return Err(NextShellError::Sftp(format!("Local read error: {e}")));
                    }
                };
                if n == 0 {
                    break;
                }
                if let Err(e) = dst.write_all(&buf[..n]).await {
                    drop(dst);
                    if is_io_transport_error(&e) {
                        self.invalidate_session(tab_id).await;
                    } else {
                        let _ = sftp.remove_file(&dst_remote).await;
                    }
                    return Err(NextShellError::Sftp(format!("Remote write error: {e}")));
                }
                transferred += n as u64;

                if last_emit.elapsed().as_millis() >= 80 || transferred == total_bytes {
                    let secs = start.elapsed().as_secs_f64().max(0.05);
                    on_progress(SftpTransferProgress {
                        transfer_id: transfer_id.to_string(),
                        direction: "upload".into(),
                        remote_path: root_remote.clone(),
                        local_path: local_path.to_string(),
                        transferred_bytes: transferred,
                        total_bytes,
                        speed_bps: transferred as f64 / secs,
                        done: false,
                        cancelled: false,
                        error: None,
                    });
                    last_emit = Instant::now();
                }
            }
            if let Err(e) = dst.flush().await {
                drop(dst);
                if is_io_transport_error(&e) {
                    self.invalidate_session(tab_id).await;
                } else {
                    let _ = sftp.remove_file(&dst_remote).await;
                }
                return Err(NextShellError::Sftp(format!("Remote flush error: {e}")));
            }
        }

        let secs = start.elapsed().as_secs_f64().max(0.05);
        on_progress(SftpTransferProgress {
            transfer_id: transfer_id.to_string(),
            direction: "upload".into(),
            remote_path: root_remote.clone(),
            local_path: local_path.to_string(),
            transferred_bytes: transferred,
            total_bytes: total_bytes.max(transferred),
            speed_bps: transferred as f64 / secs,
            done: true,
            cancelled: false,
            error: None,
        });

        Ok(root_remote)
    }

    /// Downloads a single remote file OR recursively downloads a remote directory to `local_path`.
    pub async fn download_path<F>(
        &self,
        tab_id: &str,
        ssh: &SshSession,
        transfer_id: &str,
        remote_path: &str,
        local_path: &str,
        mut on_progress: F,
    ) -> Result<()>
    where
        F: FnMut(SftpTransferProgress),
    {
        let sftp = self.get_or_open(tab_id, ssh).await?;
        let cancel = self.register_cancel_flag(transfer_id).await;
        let res = self
            .download_path_inner(
                tab_id,
                &sftp,
                transfer_id,
                remote_path,
                local_path,
                &cancel,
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
        on_progress: &mut F,
    ) -> Result<()>
    where
        F: FnMut(SftpTransferProgress),
    {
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

        let mut files: Vec<(String, PathBuf, u64)> = Vec::new();
        let mut local_dirs: Vec<PathBuf> = Vec::new();

        if meta.is_dir() {
            self.collect_remote_tree(
                tab_id,
                sftp,
                remote_path,
                Path::new(local_path),
                &mut local_dirs,
                &mut files,
            )
            .await?;
        } else {
            files.push((
                remote_path.to_string(),
                PathBuf::from(local_path),
                meta.size.unwrap_or(0),
            ));
        }

        let total_bytes: u64 = files.iter().map(|(_, _, sz)| *sz).sum();

        for d in &local_dirs {
            tokio::fs::create_dir_all(d)
                .await
                .map_err(|e| NextShellError::Sftp(format!("Failed to create local dir: {e}")))?;
        }

        let mut transferred = 0u64;
        let start = Instant::now();
        let mut last_emit = Instant::now();
        let mut buf = vec![0u8; TRANSFER_CHUNK_SIZE];

        for (src_remote, dst_local, _) in files {
            if let Some(parent) = dst_local.parent() {
                if !parent.as_os_str().is_empty() {
                    tokio::fs::create_dir_all(parent).await.map_err(|e| {
                        NextShellError::Sftp(format!("Failed to create local parent dir: {e}"))
                    })?;
                }
            }
            let mut src = match sftp.open(&src_remote).await {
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

            let part_path = temp_part_path(&dst_local);
            let mut dst = tokio::fs::File::create(&part_path).await.map_err(|e| {
                NextShellError::Sftp(format!("Failed to create local temp file: {e}"))
            })?;

            loop {
                if cancel.load(Ordering::Relaxed) {
                    drop(dst);
                    let _ = tokio::fs::remove_file(&part_path).await;
                    emit_cancelled(
                        on_progress,
                        transfer_id,
                        "download",
                        remote_path,
                        local_path,
                        transferred,
                        total_bytes,
                    );
                    return Err(NextShellError::Sftp("Transfer cancelled".into()));
                }
                let n = match src.read(&mut buf).await {
                    Ok(n) => n,
                    Err(e) => {
                        drop(dst);
                        let _ = tokio::fs::remove_file(&part_path).await;
                        if is_io_transport_error(&e) {
                            self.invalidate_session(tab_id).await;
                        }
                        return Err(NextShellError::Sftp(format!("Remote read error: {e}")));
                    }
                };
                if n == 0 {
                    break;
                }
                if let Err(e) = dst.write_all(&buf[..n]).await {
                    drop(dst);
                    let _ = tokio::fs::remove_file(&part_path).await;
                    return Err(NextShellError::Sftp(format!("Local write error: {e}")));
                }
                transferred += n as u64;

                if last_emit.elapsed().as_millis() >= 80 || transferred == total_bytes {
                    let secs = start.elapsed().as_secs_f64().max(0.05);
                    on_progress(SftpTransferProgress {
                        transfer_id: transfer_id.to_string(),
                        direction: "download".into(),
                        remote_path: remote_path.to_string(),
                        local_path: local_path.to_string(),
                        transferred_bytes: transferred,
                        total_bytes,
                        speed_bps: transferred as f64 / secs,
                        done: false,
                        cancelled: false,
                        error: None,
                    });
                    last_emit = Instant::now();
                }
            }
            if let Err(e) = dst.flush().await {
                drop(dst);
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(NextShellError::Sftp(format!("Local flush error: {e}")));
            }
            drop(dst);

            if let Err(e) = rename_replacing(&part_path, &dst_local).await {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(NextShellError::Sftp(format!(
                    "Failed to finalize downloaded file: {e}"
                )));
            }
        }

        let secs = start.elapsed().as_secs_f64().max(0.05);
        on_progress(SftpTransferProgress {
            transfer_id: transfer_id.to_string(),
            direction: "download".into(),
            remote_path: remote_path.to_string(),
            local_path: local_path.to_string(),
            transferred_bytes: transferred,
            total_bytes: total_bytes.max(transferred),
            speed_bps: transferred as f64 / secs,
            done: true,
            cancelled: false,
            error: None,
        });

        Ok(())
    }

    async fn collect_remote_tree(
        &self,
        tab_id: &str,
        sftp: &SftpSession,
        remote_root: &str,
        local_root: &Path,
        local_dirs: &mut Vec<PathBuf>,
        files: &mut Vec<(String, PathBuf, u64)>,
    ) -> Result<()> {
        let mut stack = vec![(remote_root.to_string(), local_root.to_path_buf())];
        while let Some((rdir, ldir)) = stack.pop() {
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
                    files.push((child_remote, child_local, meta.size.unwrap_or(0)));
                }
            }
        }
        Ok(())
    }
}

fn temp_part_path(target: &Path) -> PathBuf {
    let mut os: OsString = target.as_os_str().to_os_string();
    os.push(".nextshell.part");
    PathBuf::from(os)
}

async fn rename_replacing(from: &Path, to: &Path) -> std::io::Result<()> {
    match tokio::fs::rename(from, to).await {
        Ok(()) => Ok(()),
        Err(first_err) => {
            if tokio::fs::try_exists(to).await.unwrap_or(false) {
                let _ = tokio::fs::remove_file(to).await;
                tokio::fs::rename(from, to).await
            } else {
                Err(first_err)
            }
        }
    }
}

fn emit_cancelled<F: FnMut(SftpTransferProgress)>(
    on_progress: &mut F,
    transfer_id: &str,
    direction: &str,
    remote_path: &str,
    local_path: &str,
    transferred: u64,
    total: u64,
) {
    on_progress(SftpTransferProgress {
        transfer_id: transfer_id.to_string(),
        direction: direction.into(),
        remote_path: remote_path.to_string(),
        local_path: local_path.to_string(),
        transferred_bytes: transferred,
        total_bytes: total,
        speed_bps: 0.0,
        done: true,
        cancelled: true,
        error: Some("已取消传输".into()),
    });
}

type LocalTreeScan = (Vec<String>, Vec<(PathBuf, String, u64)>);

fn collect_local_tree(local_root: &Path, remote_root: &str) -> Result<LocalTreeScan> {
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let mut stack = vec![(local_root.to_path_buf(), remote_root.to_string())];
    while let Some((ldir, rdir)) = stack.pop() {
        dirs.push(rdir.clone());
        let rd = std::fs::read_dir(&ldir)
            .map_err(|e| NextShellError::Sftp(format!("Failed to read local dir: {e}")))?;
        for entry in rd.flatten() {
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
        }
    }
    Ok((dirs, files))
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
    fn generates_temp_part_path_safely() {
        let p = temp_part_path(Path::new("/tmp/archive.tar.gz"));
        assert_eq!(p, PathBuf::from("/tmp/archive.tar.gz.nextshell.part"));
    }
}
