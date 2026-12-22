use crate::transfer_guard::ContentDigest;
use nextshell_core::{ErrorCode, NextShellError, Result};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

const MAX_TEMP_ATTEMPTS: usize = 32;
const MAX_TEMP_FILENAME_BYTES: usize = 120;

/// Metadata snapshot of a local target file used to detect external modification
/// between authorization and final commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalTargetSnapshot {
    pub len: u64,
    pub modified_ns: Option<u128>,
    pub readonly: bool,
}

/// Full local target basis combining metadata snapshot and streaming SHA-256 content digest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalTargetBasis {
    pub snapshot: LocalTargetSnapshot,
    pub digest: ContentDigest,
}

/// Computes a streaming SHA-256 digest of a regular local file without loading it into memory.
/// Rejects symlinks/directories and verifies the snapshot stayed stable during hashing.
pub fn stream_digest_local(path: &Path) -> Result<LocalTargetBasis> {
    let LocalTargetState::RegularFile(before) = inspect_local_target(path)? else {
        return Err(NextShellError::business(
            ErrorCode::LocalReplaceFailed,
            format!("无法校验非普通本地文件「{}」", path.display()),
        ));
    };

    let mut file = File::open(path).map_err(|e| {
        NextShellError::business(
            ErrorCode::LocalReplaceFailed,
            format!("无法读取本地目标文件「{}」进行校验: {e}", path.display()),
        )
    })?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(|e| {
            NextShellError::business(
                ErrorCode::LocalReplaceFailed,
                format!("读取本地目标文件「{}」失败: {e}", path.display()),
            )
        })?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    drop(file);

    let LocalTargetState::RegularFile(after) = inspect_local_target(path)? else {
        return Err(NextShellError::business(
            ErrorCode::TargetChanged,
            format!("校验期间本地目标「{}」类型发生变化", path.display()),
        ));
    };
    if after != before || total != before.len {
        return Err(NextShellError::business(
            ErrorCode::TargetChanged,
            format!("校验期间本地目标「{}」已被外部修改", path.display()),
        ));
    }

    Ok(LocalTargetBasis {
        snapshot: after,
        digest: ContentDigest::from_hasher(total, hasher),
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalTargetState {
    Missing,
    RegularFile(LocalTargetSnapshot),
    Directory,
    Symlink,
    Other,
}

/// Process-wide (per `SftpManager`) guard preventing concurrent downloads from
/// writing to or replacing the same normalized local path.
#[derive(Default, Clone)]
pub struct LocalTargetLockRegistry {
    active: Arc<Mutex<HashSet<String>>>,
}

pub struct LocalTargetLockGuard {
    registry: Arc<Mutex<HashSet<String>>>,
    key: String,
}

impl Drop for LocalTargetLockGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.registry.lock() {
            guard.remove(&self.key);
        }
    }
}

impl LocalTargetLockRegistry {
    pub fn try_acquire(&self, target: &Path) -> Result<LocalTargetLockGuard> {
        let key = normalize_local_path_key(target);
        let mut guard = self
            .active
            .lock()
            .map_err(|_| NextShellError::Sftp("Local lock registry poisoned".into()))?;
        if guard.contains(&key) {
            return Err(NextShellError::business(
                ErrorCode::TargetBusy,
                format!("本地目标「{}」正有另一个传输任务写入，请等待完成后重试", target.display()),
            ));
        }
        guard.insert(key.clone());
        Ok(LocalTargetLockGuard {
            registry: self.active.clone(),
            key,
        })
    }
}

/// Normalizes a local filesystem path into a canonical concurrency key.
/// On Windows, resolves relative paths, strips verbatim `\\?\` prefix, normalizes
/// separators and `.`/`..` components, and lowercases ASCII characters so
/// `C:\Foo\Bar.txt`, `c:/foo/./bar.txt`, and `c:\FOO\sub\..\bar.txt` collide reliably.
pub fn normalize_local_path_key(path: &Path) -> String {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };

    // Lexical normalization (works even when the target does not exist yet)
    let mut normalized = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }

    let raw = normalized.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        let stripped = raw
            .strip_prefix(r"\\?\UNC\")
            .map(|s| format!(r"\\{s}"))
            .or_else(|| raw.strip_prefix(r"\\?\").map(|s| s.to_string()))
            .unwrap_or(raw);
        stripped.replace('\\', "/").to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        raw
    }
}

/// Inspects the local target using `symlink_metadata` (never follows symlinks).
pub fn inspect_local_target(path: &Path) -> Result<LocalTargetState> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(LocalTargetState::Missing),
        Err(e) => {
            return Err(NextShellError::business(
                ErrorCode::LocalReplaceFailed,
                format!("无法检查本地目标路径「{}」: {e}", path.display()),
            ));
        }
    };

    let ft = meta.file_type();
    if ft.is_symlink() || is_windows_reparse_point(&meta) {
        return Ok(LocalTargetState::Symlink);
    }
    if ft.is_dir() {
        return Ok(LocalTargetState::Directory);
    }
    if ft.is_file() {
        let modified_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos());
        return Ok(LocalTargetState::RegularFile(LocalTargetSnapshot {
            len: meta.len(),
            modified_ns,
            readonly: meta.permissions().readonly(),
        }));
    }
    Ok(LocalTargetState::Other)
}

#[cfg(windows)]
fn is_windows_reparse_point(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
}

#[cfg(not(windows))]
fn is_windows_reparse_point(_meta: &fs::Metadata) -> bool {
    false
}

/// Generates a bounded-length unique temp filename in the same directory as `target`.
pub fn format_unique_temp_path(target: &Path, transfer_id: &str, unique_token: &str) -> PathBuf {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let raw_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");

    let short_tid: String = transfer_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(16)
        .collect();
    let tid_part = if short_tid.is_empty() {
        "tx"
    } else {
        short_tid.as_str()
    };

    let suffix = format!(".nextshell.{tid_part}.{unique_token}.part");
    let max_prefix = MAX_TEMP_FILENAME_BYTES.saturating_sub(suffix.len() + 1);
    let prefix = truncate_utf8_bytes(raw_name, max_prefix.max(8));

    let temp_name = format!(".{prefix}{suffix}");
    parent.join(temp_name)
}

fn next_unique_token() -> String {
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    format!("{pid:x}{nanos:08x}{seq:x}")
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

/// Exclusively creates a brand-new temporary file (`create_new(true)`) in the
/// same directory as `target`. Never reuses, overwrites, or deletes an existing temp file.
pub fn create_unique_temp_file(target: &Path, transfer_id: &str) -> Result<(PathBuf, File)> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    if !parent.as_os_str().is_empty() {
        fs::create_dir_all(parent).map_err(|e| {
            NextShellError::business(
                ErrorCode::LocalReplaceFailed,
                format!("无法创建本地目录「{}」: {e}", parent.display()),
            )
        })?;
    }

    for _ in 0..MAX_TEMP_ATTEMPTS {
        let token = next_unique_token();
        let candidate = format_unique_temp_path(target, transfer_id, &token);
        match create_temp_file_at(&candidate) {
            Ok(file) => return Ok((candidate, file)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => {
                return Err(NextShellError::business(
                    ErrorCode::LocalReplaceFailed,
                    format!("无法创建本地临时文件「{}」: {e}", candidate.display()),
                ));
            }
        }
    }

    Err(NextShellError::business(
        ErrorCode::LocalReplaceFailed,
        "多次生成唯一临时文件名仍发生冲突，请检查目标目录",
    ))
}

pub fn create_temp_file_at(candidate: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(candidate)
}

/// Attempts to remove ONLY a temp file owned by the current transfer.
/// Returns `Some(warning)` if cleanup failed so the caller can report the residual path.
pub fn cleanup_owned_temp_file(temp_path: &Path) -> Option<String> {
    match fs::remove_file(temp_path) {
        Ok(()) => None,
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => Some(format!(
            "临时文件清理失败，请手动检查并移除残留文件「{}」: {e}",
            temp_path.display()
        )),
    }
}

/// Commits `temp_path` to `target_path` WITHOUT EVER deleting `target_path` before retrying.
///
/// - When `allow_replace == false` (target was expected to not exist): performs a no-clobber
///   commit (`hard_link` + unlink on Unix; `MoveFileExW(flags = 0)` on Windows with `hard_link`
///   fallback only when unavailable). If the target appeared concurrently, returns `TargetChanged`.
/// - When `allow_replace == true` (user explicitly approved replacing `expected_snapshot`):
///   re-verifies the target snapshot and performs same-directory atomic replacement. On any
///   failure, leaves the original target untouched and returns `LocalReplaceFailed`.
pub fn commit_temp_file(
    temp_path: &Path,
    target_path: &Path,
    allow_replace: bool,
    expected_snapshot: Option<&LocalTargetSnapshot>,
) -> Result<()> {
    commit_temp_file_with_basis(temp_path, target_path, allow_replace, expected_snapshot, None)
}

/// Commits `temp_path` to `target_path` with optional full SHA-256 `LocalTargetBasis` verification
/// to catch same-length, same-mtime external modifications before replacing.
pub fn commit_temp_file_with_basis(
    temp_path: &Path,
    target_path: &Path,
    allow_replace: bool,
    expected_snapshot: Option<&LocalTargetSnapshot>,
    expected_basis: Option<&LocalTargetBasis>,
) -> Result<()> {
    // Re-check target state immediately before committing.
    let current = inspect_local_target(target_path)?;
    match (&current, allow_replace, expected_snapshot, expected_basis) {
        (LocalTargetState::Directory, _, _, _) => {
            return Err(NextShellError::business(
                ErrorCode::LocalReplaceFailed,
                format!("本地目标「{}」是目录，拒绝覆盖", target_path.display()),
            ));
        }
        (LocalTargetState::Symlink, _, _, _) => {
            return Err(NextShellError::business(
                ErrorCode::LocalReplaceFailed,
                format!("本地目标「{}」是符号链接，默认拒绝危险替换", target_path.display()),
            ));
        }
        (LocalTargetState::Other, _, _, _) => {
            return Err(NextShellError::business(
                ErrorCode::LocalReplaceFailed,
                format!("本地目标「{}」不是普通文件，拒绝覆盖", target_path.display()),
            ));
        }
        (LocalTargetState::RegularFile(_), false, _, _) => {
            return Err(NextShellError::business(
                ErrorCode::TargetChanged,
                format!("下载期间本地目标「{}」已出现，已停止覆盖以保护现有文件", target_path.display()),
            ));
        }
        (LocalTargetState::RegularFile(_), true, None, None) => {
            return Err(NextShellError::business(
                ErrorCode::TargetChanged,
                format!("缺少针对本地目标「{}」的已确认快照，已拒绝静默覆盖", target_path.display()),
            ));
        }
        (LocalTargetState::RegularFile(cur_snap), true, _, Some(exp_basis)) => {
            if cur_snap != &exp_basis.snapshot {
                return Err(NextShellError::business(
                    ErrorCode::TargetChanged,
                    format!("下载期间本地目标「{}」已被外部修改，已停止覆盖", target_path.display()),
                ));
            }
            let cur_basis = stream_digest_local(target_path)?;
            if cur_basis != *exp_basis {
                return Err(NextShellError::business(
                    ErrorCode::TargetChanged,
                    format!("下载期间本地目标「{}」内容已变化（SHA-256 不一致），已停止覆盖", target_path.display()),
                ));
            }
        }
        (LocalTargetState::RegularFile(cur_snap), true, Some(exp_snap), None) if cur_snap != exp_snap => {
            return Err(NextShellError::business(
                ErrorCode::TargetChanged,
                format!("下载期间本地目标「{}」已被外部修改，已停止覆盖", target_path.display()),
            ));
        }
        (LocalTargetState::Missing, true, Some(_), _)
        | (LocalTargetState::Missing, true, _, Some(_)) => {
            return Err(NextShellError::business(
                ErrorCode::TargetChanged,
                format!("下载期间本地目标「{}」已消失，请重新确认后继续", target_path.display()),
            ));
        }
        _ => {}
    }

    #[cfg(test)]
    if let Some(err) = take_injected_commit_error() {
        return Err(NextShellError::business(
            ErrorCode::LocalReplaceFailed,
            format!("提交本地文件「{}」失败（原始文件保持不变）: {err}", target_path.display()),
        ));
    }

    let replace_existing = matches!(current, LocalTargetState::RegularFile(_)) && allow_replace;
    if replace_existing {
        commit_replace_existing(temp_path, target_path).map_err(|e| {
            NextShellError::business(
                ErrorCode::LocalReplaceFailed,
                format!("无法替换本地文件「{}」（原始文件未被删除，保持完整）: {e}", target_path.display()),
            )
        })
    } else {
        commit_no_clobber(temp_path, target_path).map_err(|e| {
            if e.kind() == io::ErrorKind::AlreadyExists {
                NextShellError::business(
                    ErrorCode::TargetChanged,
                    format!("下载期间本地目标「{}」已出现，已停止覆盖以保护现有文件", target_path.display()),
                )
            } else {
                NextShellError::business(
                    ErrorCode::LocalReplaceFailed,
                    format!("无法提交本地文件「{}」: {e}", target_path.display()),
                )
            }
        })
    }
}

#[cfg(windows)]
fn commit_no_clobber(from: &Path, to: &Path) -> io::Result<()> {
    // `MoveFileExW` with flags = 0 fails with ERROR_ALREADY_EXISTS if `to` exists
    // and never replaces or deletes the target.
    move_file_ex_w(from, to, 0)
}

#[cfg(windows)]
fn commit_replace_existing(from: &Path, to: &Path) -> io::Result<()> {
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    // Direct same-directory replacement; NEVER falls back to deleting `to` first.
    move_file_ex_w(from, to, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)
}

#[cfg(windows)]
fn move_file_ex_w(from: &Path, to: &Path, flags: u32) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }

    let from_wide: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to_wide: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    let ok = unsafe { MoveFileExW(from_wide.as_ptr(), to_wide.as_ptr(), flags) };
    if ok != 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(not(windows))]
fn commit_no_clobber(from: &Path, to: &Path) -> io::Result<()> {
    fs::hard_link(from, to)?;
    let _ = fs::remove_file(from);
    Ok(())
}

#[cfg(not(windows))]
fn commit_replace_existing(from: &Path, to: &Path) -> io::Result<()> {
    // POSIX rename(2) atomically replaces regular file `to` on the same filesystem
    // without removing `to` first.
    fs::rename(from, to)
}

#[cfg(test)]
thread_local! {
    static INJECTED_COMMIT_ERR: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub fn inject_next_commit_error(msg: &str) {
    INJECTED_COMMIT_ERR.with(|cell| {
        *cell.borrow_mut() = Some(msg.to_string());
    });
}

#[cfg(test)]
fn take_injected_commit_error() -> Option<String> {
    INJECTED_COMMIT_ERR.with(|cell| cell.borrow_mut().take())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use tempfile::tempdir;

    #[test]
    fn a03_t07_injected_commit_failure_never_deletes_original_target() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("important.conf");
        let original = b"SERVER_ORIGINAL_CONFIG_DO_NOT_DELETE";
        fs::write(&target, original).unwrap();

        let LocalTargetState::RegularFile(snap) = inspect_local_target(&target).unwrap() else {
            panic!("expected regular file");
        };

        let (temp, mut f) = create_unique_temp_file(&target, "dl-fail").unwrap();
        f.write_all(b"NEW_DATA_SHOULD_NOT_REPLACE").unwrap();
        f.sync_all().unwrap();
        drop(f);

        inject_next_commit_error("simulated OS replace failure");
        let err = commit_temp_file(&temp, &target, true, Some(&snap)).unwrap_err();
        assert_eq!(err.error_code(), Some(&ErrorCode::LocalReplaceFailed));
        assert!(cleanup_owned_temp_file(&temp).is_none());

        // Critical invariant: original file must STILL exist with exact original bytes!
        assert!(target.exists());
        assert_eq!(fs::read(&target).unwrap(), original);
    }
}
