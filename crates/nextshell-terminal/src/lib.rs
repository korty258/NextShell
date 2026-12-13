pub mod local;
pub mod ssh;

pub use local::{detect_local_shells, LocalPtySession};
pub use ssh::{SshConnectParams, SshSession};

use nextshell_core::{NextShellError, Protocol, Result, TerminalEvent};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{mpsc, RwLock};
use uuid::Uuid;

enum ActiveBackend {
    Local(Arc<LocalPtySession>),
    Ssh(Arc<SshSession>),
}

pub struct ActiveTabInfo {
    pub tab_id: String,
    pub protocol: Protocol,
    pub newly_trusted_key: Option<(String, String)>,
}

#[derive(Default)]
pub struct TerminalManager {
    sessions: RwLock<HashMap<String, ActiveBackend>>,
}

impl TerminalManager {
    pub fn new() -> Self {
        Self {
            sessions: RwLock::new(HashMap::new()),
        }
    }

    pub async fn open_local(
        &self,
        shell_program: Option<&str>,
        shell_args: &[String],
        cols: u16,
        rows: u16,
        event_tx: mpsc::UnboundedSender<TerminalEvent>,
    ) -> Result<ActiveTabInfo> {
        let pty = LocalPtySession::spawn(shell_program, shell_args, cols, rows, event_tx)?;
        let tab_id = Uuid::new_v4().to_string();
        self.sessions
            .write()
            .await
            .insert(tab_id.clone(), ActiveBackend::Local(pty));
        Ok(ActiveTabInfo {
            tab_id,
            protocol: Protocol::Local,
            newly_trusted_key: None,
        })
    }

    pub async fn open_ssh(
        &self,
        params: SshConnectParams,
        event_tx: mpsc::UnboundedSender<TerminalEvent>,
    ) -> Result<ActiveTabInfo> {
        let ssh = SshSession::connect(params, event_tx).await?;
        let newly_trusted_key = ssh.newly_trusted_key.clone();
        let tab_id = Uuid::new_v4().to_string();
        self.sessions
            .write()
            .await
            .insert(tab_id.clone(), ActiveBackend::Ssh(ssh));
        Ok(ActiveTabInfo {
            tab_id,
            protocol: Protocol::Ssh,
            newly_trusted_key,
        })
    }

    pub async fn write(&self, tab_id: &str, data: Vec<u8>) -> Result<()> {
        let guard = self.sessions.read().await;
        let backend = guard
            .get(tab_id)
            .ok_or_else(|| NextShellError::NotFound(format!("Terminal tab {tab_id}")))?;
        match backend {
            ActiveBackend::Local(pty) => pty.write(&data),
            ActiveBackend::Ssh(ssh) => ssh.write(data),
        }
    }

    pub async fn resize(&self, tab_id: &str, cols: u16, rows: u16) -> Result<()> {
        let guard = self.sessions.read().await;
        let backend = guard
            .get(tab_id)
            .ok_or_else(|| NextShellError::NotFound(format!("Terminal tab {tab_id}")))?;
        match backend {
            ActiveBackend::Local(pty) => pty.resize(cols, rows),
            ActiveBackend::Ssh(ssh) => ssh.resize(cols, rows),
        }
    }

    pub async fn close(&self, tab_id: &str) {
        if let Some(backend) = self.sessions.write().await.remove(tab_id) {
            match backend {
                ActiveBackend::Local(pty) => pty.close(),
                ActiveBackend::Ssh(ssh) => ssh.close(),
            }
        }
    }

    pub async fn get_ssh_session(&self, tab_id: &str) -> Option<Arc<SshSession>> {
        let guard = self.sessions.read().await;
        match guard.get(tab_id) {
            Some(ActiveBackend::Ssh(ssh)) => Some(ssh.clone()),
            _ => None,
        }
    }

    pub async fn is_local(&self, tab_id: &str) -> bool {
        let guard = self.sessions.read().await;
        matches!(guard.get(tab_id), Some(ActiveBackend::Local(_)))
    }
}
