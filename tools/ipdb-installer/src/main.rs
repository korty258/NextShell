// Built only for the Windows installer. Never shipped in the application directory.
#[cfg(windows)]
mod windows;

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    windows::run()
}

#[cfg(not(windows))]
fn main() {
    eprintln!("This installer component requires Windows.");
    std::process::exit(1);
}
