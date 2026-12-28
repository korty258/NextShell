use super::*;
use tempfile::tempdir;

const TEST_DB: Database = Database {
    name: "ip2region.xdb",
    bytes: 3,
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
};

#[test]
fn keep_and_removal_are_separate_per_file_decisions() {
    let root = tempdir().unwrap();
    let dir = root.path().join("ipdb");
    fs::create_dir(&dir).unwrap();
    let path = dir.join(TEST_DB.name);
    fs::write(&path, b"abc").unwrap();
    fs::write(dir.join("other"), b"other").unwrap();
    let act = |a, c: fn(&Path) -> bool| process(root.path(), &TEST_DB, a, root.path(), c).unwrap();
    assert_eq!(act(Action::Keep, |_| panic!()), "kept");
    assert_eq!(act(Action::Ask, |_| false), "kept");
    assert_eq!(
        act(Action::Ask, |p| {
            assert!(fs::write(p, b"def").is_err());
            assert!(fs::rename(p, p.with_extension("old")).is_err());
            true
        }),
        "removed"
    );
    assert!(!path.exists());
    assert_eq!(act(Action::Ask, |_| panic!()), "absent");
    assert_eq!(fs::read(dir.join("other")).unwrap(), b"other");
}

#[test]
fn full_only_creates_absent_files_from_verified_bytes() {
    let root = tempdir().unwrap();
    let path = root.path().join("ipdb").join(TEST_DB.name);
    let src = root.path().join(TEST_DB.name);
    let act = |a| process(root.path(), &TEST_DB, a, root.path(), |_| panic!());
    fs::write(&src, b"bad").unwrap();
    assert!(act(Action::Install).is_err());
    assert!(!path.exists());
    fs::write(&src, b"abc").unwrap();
    assert_eq!(act(Action::Install).unwrap(), "installed");
    assert_eq!(fs::read(&path).unwrap(), b"abc");
    assert_eq!(act(Action::Install).unwrap(), "kept");
    fs::write(&path, b"own").unwrap();
    assert_eq!(act(Action::Install).unwrap(), "custom-kept");
    assert_eq!(act(Action::Ask).unwrap(), "custom-kept");
    assert_eq!(fs::read(&path).unwrap(), b"own");
}

#[test]
fn locks_and_hardlinks_prevent_removal() {
    let root = tempdir().unwrap();
    let dir = root.path().join("ipdb");
    fs::create_dir(&dir).unwrap();
    let path = dir.join(TEST_DB.name);
    fs::write(&path, b"abc").unwrap();
    let act = || {
        process(
            root.path(),
            &TEST_DB,
            Action::Ask,
            root.path(),
            |_| panic!(),
        )
    };
    let locked = OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&path)
        .unwrap();
    assert!(act().is_err());
    drop(locked);
    fs::hard_link(&path, root.path().join("other")).unwrap();
    assert!(act().is_err());
    assert_eq!(fs::read(path).unwrap(), b"abc");
}

#[test]
fn invalid_roots_are_refused() {
    for path in [r"C:\", r"\\server\share\dir", r"C:\foo\..\bar", "relative"] {
        assert!(pin_dirs(Path::new(path)).is_err());
    }
}
