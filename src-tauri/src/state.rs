use nextshell_core::Result;
use nextshell_sftp::SftpManager;
use nextshell_terminal::TerminalManager;
use nextshell_vault::VaultStore;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;
use tokio::sync::Mutex as AsyncMutex;

pub struct AppState {
    pub vault: Mutex<VaultStore>,
    pub terminal: Arc<TerminalManager>,
    pub sftp: Arc<SftpManager>,
    pub monitors: AsyncMutex<HashMap<String, oneshot::Sender<()>>>,
}

impl AppState {
    pub fn init() -> Result<Self> {
        let dir = VaultStore::default_data_dir();
        let vault = VaultStore::open(dir)?;
        Ok(Self {
            vault: Mutex::new(vault),
            terminal: Arc::new(TerminalManager::new()),
            sftp: Arc::new(SftpManager::new()),
            monitors: AsyncMutex::new(HashMap::new()),
        })
    }
}
