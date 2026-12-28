use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Component, Path, Prefix},
    process::ExitCode,
};
use windows_sys::Win32::{
    Storage::FileSystem::*,
    UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONQUESTION, MB_YESNO},
};

struct Database {
    name: &'static str,
    bytes: u64,
    sha256: &'static str,
}

// The two audited 0.1.1 and 0.1.2 releases contain identical databases.
// Changing the Full payload requires a reviewed digest update before packaging.
const DBS: [Database; 2] = [
    Database {
        name: "ip2region.xdb",
        bytes: 11123858,
        sha256: "a29fb3e8b204dfdf45b9bc082e12845b5eaac18cd467849d2888baa9fde383c8",
    },
    Database {
        name: "dbip-city-lite.mmdb",
        bytes: 125263009,
        sha256: "dc396b232a99182db699de768ac8348556b8c6a4c7c5b2bd50620c521560a9dd",
    },
];

fn invalid() -> io::Error {
    io::Error::from(io::ErrorKind::InvalidData)
}

// Keep every ancestor open without FILE_SHARE_DELETE. Never follow a junction.
fn pin_dirs(path: &Path) -> io::Result<Vec<File>> {
    if !path.is_absolute()
        || path.parent().is_none()
        || !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_)))
        || path
            .components()
            .any(|p| matches!(p, Component::ParentDir | Component::CurDir))
    {
        return Err(invalid());
    }
    let mut parents: Vec<_> = path.ancestors().collect();
    parents.reverse();
    let mut handles = Vec::new();
    for dir in parents {
        let f = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(dir)?;
        let meta = f.metadata()?;
        if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid());
        }
        handles.push(f);
    }
    Ok(handles)
}

fn matches_file(f: &mut File, db: &Database) -> io::Result<bool> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: f owns the live handle and info is a writable Win32 structure.
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    if info.nNumberOfLinks != 1
        || info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
    {
        return Err(invalid());
    }
    if f.metadata()?.len() != db.bytes {
        return Ok(false);
    }
    f.rewind()?;
    let mut digest = Sha256::new();
    let n = io::copy(&mut f.take(db.bytes + 1), &mut digest)?;
    Ok(n == db.bytes && format!("{:x}", digest.finalize()) == db.sha256)
}

fn mark_for_delete(file: &File) -> io::Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: Delete applies to this open handle, never to a reopened pathname.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&info as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of_val(&info) as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Keep,
    Ask,
    Install,
}

fn process(
    root: &Path,
    db: &Database,
    action: Action,
    source: &Path,
    confirm: impl FnOnce(&Path) -> bool,
) -> io::Result<&'static str> {
    let _root = match pin_dirs(root) {
        Err(e) if e.kind() == io::ErrorKind::NotFound && action != Action::Install => {
            return Ok("absent")
        }
        other => other?,
    };
    let dir = root.join("ipdb");
    if action == Action::Install {
        match fs::create_dir(&dir) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
            _ => {}
        }
    }
    let _dir = match pin_dirs(&dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound && action != Action::Install => {
            return Ok("absent")
        }
        other => other?,
    };
    let path = dir.join(db.name);
    let mut file = match OpenOptions::new()
        .access_mode(FILE_GENERIC_READ | if action == Action::Ask { DELETE } else { 0 })
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(0)
        .open(&path)
    {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            if action != Action::Install {
                return Ok("absent");
            }
            let mut input = OpenOptions::new()
                .read(true)
                .share_mode(FILE_SHARE_READ)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(source.join(db.name))?;
            if !matches_file(&mut input, db)? {
                return Err(invalid());
            }
            input.rewind()?;
            // CREATE_NEW never replaces an existing file, even if it appeared during verification.
            let mut output = OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE)
                .share_mode(0)
                .open(&path)?;
            let written = io::copy(&mut input, &mut output)
                .and_then(|_| output.sync_all())
                .and_then(|_| matches_file(&mut output, db));
            if !matches!(written, Ok(true)) {
                mark_for_delete(&output)?;
                return Err(invalid());
            }
            return Ok("installed");
        }
        Err(e) => return Err(e),
    };
    if !matches_file(&mut file, db)? {
        return Ok("custom-kept");
    }
    if action != Action::Ask || !confirm(&path) {
        return Ok("kept");
    }
    if !matches_file(&mut file, db)? {
        return Err(invalid());
    }
    mark_for_delete(&file)?;
    Ok("removed")
}

fn ask(path: &Path, db: &Database) -> bool {
    let text=format!("是否移除以下离线 IP 库？\nRemove this offline IP database?\n\n{}\n{:.2} MiB\n\n内容与发布包一致，也可能是你自行下载的文件。选择“否”保留，Lite 仍可能加载它。\nAn identical copy may be yours. No keeps the file available to Lite.",
        path.display(),db.bytes as f64/1048576.0);
    let text: Vec<_> = text.encode_utf16().chain([0]).collect();
    let title: Vec<_> = "NextShell · IP database"
        .encode_utf16()
        .chain([0])
        .collect();
    // SAFETY: both UTF-16 buffers are terminated and live for this synchronous call.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION,
        ) == IDYES
    }
}

pub(super) fn run() -> ExitCode {
    let args: Vec<_> = env::args_os().collect();
    if args.len() != 3 {
        return ExitCode::FAILURE;
    }
    let action = match args[1].to_str() {
        Some("install") => Action::Install,
        Some("interactive") => Action::Ask,
        Some("keep") => Action::Keep,
        _ => return ExitCode::FAILURE,
    };
    let Ok(exe) = env::current_exe() else {
        return ExitCode::FAILURE;
    };
    let Some(source) = exe.parent() else {
        return ExitCode::FAILURE;
    };
    let mut code = 0;
    for db in &DBS {
        let outcome = match process(Path::new(&args[2]), db, action, source, |p| ask(p, db)) {
            Ok(s) => s,
            Err(e) => {
                code = 2;
                match e.raw_os_error() {
                    Some(32 | 33) => "skipped-in-use",
                    Some(5) => "skipped-access-denied",
                    _ if e.kind() == io::ErrorKind::InvalidData => {
                        "skipped-unsafe-path-link-or-content"
                    }
                    _ => "skipped-unavailable",
                }
            }
        };
        println!("{}: {}", db.name, outcome);
    }
    ExitCode::from(code)
}

#[cfg(test)]
mod tests;
