use nextshell_core::ErrorCode;
use nextshell_sftp::{
    cleanup_owned_temp_file, commit_temp_file, create_unique_temp_file, format_unique_temp_path,
    inspect_local_target, LocalTargetLockRegistry, LocalTargetState,
};
use std::fs;
use std::io::Write;
use std::path::Path;
use tempfile::tempdir;

#[test]
fn a03_t01_commits_new_file_atomically_with_exact_content() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("download.bin");
    let payload = b"hello atomic local download 0123456789";

    let (temp_path, mut f) = create_unique_temp_file(&target, "dl-1").unwrap();
    f.write_all(payload).unwrap();
    f.sync_all().unwrap();
    drop(f);

    commit_temp_file(&temp_path, &target, false, None).unwrap();
    assert_eq!(fs::read(&target).unwrap(), payload);
    assert!(!temp_path.exists());
}

#[test]
fn a03_t02_replaces_existing_file_when_authorized_and_snapshot_matches() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("config.yaml");
    fs::write(&target, b"old-content-v1").unwrap();

    let LocalTargetState::RegularFile(snap) = inspect_local_target(&target).unwrap() else {
        panic!("expected regular file");
    };

    let (temp_path, mut f) = create_unique_temp_file(&target, "dl-2").unwrap();
    f.write_all(b"new-content-v2-longer").unwrap();
    f.sync_all().unwrap();
    drop(f);

    commit_temp_file(&temp_path, &target, true, Some(&snap)).unwrap();
    assert_eq!(fs::read(&target).unwrap(), b"new-content-v2-longer");
    assert!(!temp_path.exists());
}

#[test]
fn a03_t08_unique_temp_files_never_clobber_preexisting_temp() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("report.txt");
    let legacy_fixed = dir.path().join("report.txt.nextshell.part");
    fs::write(&legacy_fixed, b"other-process-data").unwrap();

    let (t1, mut f1) = create_unique_temp_file(&target, "dl-same").unwrap();
    let (t2, mut f2) = create_unique_temp_file(&target, "dl-same").unwrap();
    assert_ne!(t1, t2);
    assert_ne!(t1, legacy_fixed);
    assert_ne!(t2, legacy_fixed);

    f1.write_all(b"task-1").unwrap();
    f2.write_all(b"task-2").unwrap();
    drop(f1);
    drop(f2);

    assert_eq!(fs::read(&legacy_fixed).unwrap(), b"other-process-data");
    assert_eq!(fs::read(&t1).unwrap(), b"task-1");
    assert_eq!(fs::read(&t2).unwrap(), b"task-2");

    assert!(cleanup_owned_temp_file(&t1).is_none());
    assert!(cleanup_owned_temp_file(&t2).is_none());
    assert_eq!(fs::read(&legacy_fixed).unwrap(), b"other-process-data");
}

#[test]
fn a03_t08_bounded_temp_filename_length_for_long_unicode_names() {
    let long_name = format!("{}.tar.gz", "中文文件名测试".repeat(25));
    let target = Path::new("/tmp").join(long_name);
    let temp = format_unique_temp_path(&target, "dl-very-long-transfer-id-123456", "abcdef01");
    let fname = temp.file_name().unwrap().to_str().unwrap();
    assert!(fname.len() <= 120, "temp name too long: {} bytes", fname.len());
    assert!(fname.ends_with(".part"));
}

#[test]
fn a03_t09_local_lock_registry_blocks_same_target_with_normalized_paths() {
    let registry = LocalTargetLockRegistry::default();
    let dir = tempdir().unwrap();
    let p1 = dir.path().join("Sub").join("Data.txt");
    let p2 = dir.path().join("Sub").join(".").join("Data.txt");

    let guard1 = registry.try_acquire(&p1).unwrap();
    let err = registry.try_acquire(&p2).err().expect("must reject duplicate target");
    assert_eq!(err.error_code(), Some(&ErrorCode::TargetBusy));

    #[cfg(windows)]
    {
        use nextshell_sftp::normalize_local_path_key;

        let upper = Path::new(&p1.to_string_lossy().to_uppercase()).to_path_buf();
        let slash = Path::new(&p1.to_string_lossy().replace('\\', "/")).to_path_buf();
        assert_eq!(normalize_local_path_key(&p1), normalize_local_path_key(&upper));
        assert_eq!(normalize_local_path_key(&p1), normalize_local_path_key(&slash));
        assert_eq!(
            registry.try_acquire(&upper).err().unwrap().error_code(),
            Some(&ErrorCode::TargetBusy)
        );
    }

    // Unrelated target is not blocked
    let other = dir.path().join("other.txt");
    let _guard_other = registry.try_acquire(&other).unwrap();

    // After drop, the original target becomes available again
    drop(guard1);
    let _guard2 = registry.try_acquire(&p2).unwrap();
}

#[test]
fn a03_t10_rejects_silent_overwrite_when_target_appears_or_changes() {
    let dir = tempdir().unwrap();
    let target = dir.path().join("state.json");

    // Case 1: Target did not exist initially, then appeared during download
    let (temp1, mut f1) = create_unique_temp_file(&target, "dl-appear").unwrap();
    f1.write_all(b"new-download").unwrap();
    drop(f1);
    fs::write(&target, b"user-created-meanwhile").unwrap();

    let err1 = commit_temp_file(&temp1, &target, false, None).unwrap_err();
    assert_eq!(err1.error_code(), Some(&ErrorCode::TargetChanged));
    assert_eq!(fs::read(&target).unwrap(), b"user-created-meanwhile");
    let _ = cleanup_owned_temp_file(&temp1);

    // Case 2: Target existed with snapshot, then was externally modified before commit
    let LocalTargetState::RegularFile(old_snap) = inspect_local_target(&target).unwrap() else {
        panic!("expected regular file");
    };
    fs::write(&target, b"externally-modified-much-longer-content").unwrap();

    let (temp2, mut f2) = create_unique_temp_file(&target, "dl-changed").unwrap();
    f2.write_all(b"stale-download").unwrap();
    drop(f2);

    let err2 = commit_temp_file(&temp2, &target, true, Some(&old_snap)).unwrap_err();
    assert_eq!(err2.error_code(), Some(&ErrorCode::TargetChanged));
    assert_eq!(fs::read(&target).unwrap(), b"externally-modified-much-longer-content");
    let _ = cleanup_owned_temp_file(&temp2);
}

#[test]
fn a03_rejects_overwriting_directory_target() {
    let dir = tempdir().unwrap();
    let sub = dir.path().join("existing_dir");
    fs::create_dir(&sub).unwrap();
    fs::write(sub.join("keep.txt"), b"important").unwrap();

    let (temp, mut f) = create_unique_temp_file(&sub, "dl-dir").unwrap();
    f.write_all(b"bad").unwrap();
    drop(f);

    let err = commit_temp_file(&temp, &sub, true, None).unwrap_err();
    assert_eq!(err.error_code(), Some(&ErrorCode::LocalReplaceFailed));
    assert_eq!(fs::read(sub.join("keep.txt")).unwrap(), b"important");
    let _ = cleanup_owned_temp_file(&temp);
}

#[cfg(windows)]
#[test]
fn a03_t06_windows_exclusive_locked_target_preserves_original_file() {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;

    let dir = tempdir().unwrap();
    let target = dir.path().join("locked.db");
    let original = b"CRITICAL-ORIGINAL-DATA-MUST-SURVIVE";
    fs::write(&target, original).unwrap();

    let LocalTargetState::RegularFile(snap) = inspect_local_target(&target).unwrap() else {
        panic!("expected regular file");
    };

    // Hold target open with share_mode(0) = exclusive Windows lock (no read/write/delete share)
    let locked_handle = OpenOptions::new()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(&target)
        .unwrap();

    let (temp, mut f) = create_unique_temp_file(&target, "dl-locked").unwrap();
    f.write_all(b"NEW-DOWNLOAD-CONTENT").unwrap();
    f.sync_all().unwrap();
    drop(f);

    let err = commit_temp_file(&temp, &target, true, Some(&snap)).unwrap_err();
    assert_eq!(err.error_code(), Some(&ErrorCode::LocalReplaceFailed));
    assert!(cleanup_owned_temp_file(&temp).is_none());
    drop(locked_handle);

    // Original file must still be completely intact!
    assert_eq!(fs::read(&target).unwrap(), original);
}

#[test]
fn a03_t11_handles_empty_file_and_chinese_spaces_path() {
    let dir = tempdir().unwrap();
    let target_dir = dir.path().join("测试 目录 空格");
    fs::create_dir_all(&target_dir).unwrap();
    let target = target_dir.join("空文件 示例.txt");

    let (temp, f) = create_unique_temp_file(&target, "dl-empty").unwrap();
    f.sync_all().unwrap();
    drop(f);

    commit_temp_file(&temp, &target, false, None).unwrap();
    assert!(target.exists());
    assert_eq!(fs::read(&target).unwrap(), b"");
}

#[test]
fn a03_t14_reports_residual_path_when_temp_cleanup_fails() {
    let dir = tempdir().unwrap();
    // Point cleanup at a non-empty directory so remove_file fails deterministically
    let fake_temp = dir.path().join("undeletable.part");
    fs::create_dir(&fake_temp).unwrap();
    let warn = cleanup_owned_temp_file(&fake_temp).expect("must report cleanup failure");
    assert!(warn.contains("undeletable.part"));
}

#[test]
fn a03_t05_basis_rejects_same_length_modification_and_cleans_temp() {
    use nextshell_sftp::{commit_temp_file_with_basis, stream_digest_local};

    let dir = tempdir().unwrap();
    let target = dir.path().join("important.db");
    let orig = b"LOCAL-ORIGINAL-DB-BYTES-2026";
    fs::write(&target, orig).unwrap();
    let basis_before = stream_digest_local(&target).unwrap();

    // Note: Real mid-write failure inside `download_path_inner` is tested by
    // `tests::a03_t05_real_download_path_inner_write_failure_cleans_part_and_preserves_target`
    // in `crates/nextshell-sftp/src/lib.rs`. Here we verify `cleanup_owned_temp_file` and
    // SHA-256 same-length change rejection in `commit_temp_file_with_basis`.
    let (temp, mut f) = create_unique_temp_file(&target, "dl-wfail").unwrap();
    f.write_all(b"PARTIAL-WRITE-").unwrap();
    drop(f);

    // On write failure, temp file is cleaned and target is NEVER committed or touched
    assert!(cleanup_owned_temp_file(&temp).is_none());
    assert!(!temp.exists());
    let basis_after = stream_digest_local(&target).unwrap();
    assert_eq!(basis_after.digest, basis_before.digest);
    assert_eq!(fs::read(&target).unwrap(), orig);

    // Also verify same-length external modification is caught by commit_temp_file_with_basis
    let (temp2, mut f2) = create_unique_temp_file(&target, "dl-samelen").unwrap();
    f2.write_all(b"NEW-CONTENT-PAYLOAD").unwrap();
    f2.sync_all().unwrap();
    drop(f2);

    let same_len_ext = b"EXT-ORIGINAL-DB-BYTES-2026!!";
    assert_eq!(same_len_ext.len(), orig.len());
    fs::write(&target, same_len_ext).unwrap();
    let err = commit_temp_file_with_basis(
        &temp2,
        &target,
        true,
        Some(&basis_before.snapshot),
        Some(&basis_before),
    )
    .unwrap_err();
    assert_eq!(err.error_code(), Some(&ErrorCode::TargetChanged));
    assert!(cleanup_owned_temp_file(&temp2).is_none());
    assert_eq!(fs::read(&target).unwrap(), same_len_ext);
}
