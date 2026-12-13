use nextshell_core::{LocalShellProfile, NextShellError, Result, TerminalEvent};
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

pub struct LocalPtySession {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn portable_pty::Child + Send + Sync>>,
}

impl LocalPtySession {
    pub fn spawn(
        program: Option<&str>,
        args: &[String],
        cols: u16,
        rows: u16,
        event_tx: mpsc::UnboundedSender<TerminalEvent>,
    ) -> Result<Arc<Self>> {
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows: rows.max(2),
                cols: cols.max(10),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| NextShellError::Pty(e.to_string()))?;

        let default_prog = default_shell_program();
        let shell_cmd = program.filter(|s| !s.trim().is_empty()).unwrap_or(&default_prog);
        let mut cmd = CommandBuilder::new(shell_cmd);
        if !args.is_empty() {
            for a in args {
                cmd.arg(a);
            }
        } else if shell_cmd.to_lowercase().contains("powershell")
            || shell_cmd.to_lowercase().contains("pwsh")
        {
            cmd.arg("-NoLogo");
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");

        let child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| NextShellError::Pty(format!("Failed to spawn '{shell_cmd}': {e}")))?;

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| NextShellError::Pty(e.to_string()))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|e| NextShellError::Pty(e.to_string()))?;

        std::thread::Builder::new()
            .name("nextshell-pty-reader".into())
            .spawn(move || {
                let mut buf = [0u8; 8192];
                loop {
                    match reader.read(&mut buf) {
                        Ok(0) => {
                            let _ = event_tx.send(TerminalEvent::Exit {
                                code: Some(0),
                                reason: "Shell exited".into(),
                            });
                            break;
                        }
                        Ok(n) => {
                            if event_tx
                                .send(TerminalEvent::Output {
                                    data: buf[..n].to_vec(),
                                })
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(e) => {
                            let _ = event_tx.send(TerminalEvent::Exit {
                                code: None,
                                reason: format!("PTY closed: {e}"),
                            });
                            break;
                        }
                    }
                }
            })
            .map_err(|e| NextShellError::Pty(e.to_string()))?;

        Ok(Arc::new(Self {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Mutex::new(child),
        }))
    }

    pub fn write(&self, data: &[u8]) -> Result<()> {
        let mut w = self
            .writer
            .lock()
            .map_err(|_| NextShellError::Pty("PTY writer poisoned".into()))?;
        w.write_all(data)?;
        w.flush()?;
        Ok(())
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        let m = self
            .master
            .lock()
            .map_err(|_| NextShellError::Pty("PTY master poisoned".into()))?;
        m.resize(PtySize {
            rows: rows.max(2),
            cols: cols.max(10),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| NextShellError::Pty(e.to_string()))
    }

    pub fn close(&self) {
        if let Ok(mut c) = self.child.lock() {
            let _ = c.kill();
        }
    }
}

pub fn default_shell_program() -> String {
    #[cfg(windows)]
    {
        for candidate in [
            r"C:\Program Files\PowerShell\7\pwsh.exe",
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
            r"C:\Windows\System32\cmd.exe",
        ] {
            if Path::new(candidate).exists() {
                return candidate.to_string();
            }
        }
        "powershell.exe".to_string()
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string())
    }
}

pub fn detect_local_shells() -> Vec<LocalShellProfile> {
    let mut shells = Vec::new();
    #[cfg(windows)]
    {
        let candidates = [
            ("PowerShell 7", r"C:\Program Files\PowerShell\7\pwsh.exe", vec!["-NoLogo"]),
            (
                "Windows PowerShell",
                r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
                vec!["-NoLogo"],
            ),
            ("Command Prompt (CMD)", r"C:\Windows\System32\cmd.exe", vec![]),
            ("Git Bash", r"C:\Program Files\Git\bin\bash.exe", vec!["--login"]),
            ("WSL", r"C:\Windows\System32\wsl.exe", vec![]),
        ];
        for (name, prog, args) in candidates {
            if Path::new(prog).exists() {
                shells.push(LocalShellProfile {
                    name: name.into(),
                    program: prog.into(),
                    args: args.into_iter().map(String::from).collect(),
                });
            }
        }
    }
    #[cfg(not(windows))]
    {
        for (name, prog) in [("Zsh", "/bin/zsh"), ("Bash", "/bin/bash"), ("Sh", "/bin/sh")] {
            if Path::new(prog).exists() {
                shells.push(LocalShellProfile {
                    name: name.into(),
                    program: prog.into(),
                    args: vec![],
                });
            }
        }
    }
    shells
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_available_local_shells() {
        let shells = detect_local_shells();
        assert!(!shells.is_empty(), "Expected at least one local shell on host");
    }
}
