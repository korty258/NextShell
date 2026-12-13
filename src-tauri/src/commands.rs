use crate::state::AppState;
use nextshell_core::{
    AppPreferences, HostKeyPrompt, ImportSummary, IpGeoResult, KnownHostEntry, LocalShellProfile,
    NextShellError, PortScanResult, Protocol, QuickCommand, ServerMetrics, SessionConfig,
    SessionGroup, SessionUpsertInput, SftpDirListing, SftpReadTextResult, SftpTransferProgress,
    SftpWriteTextResult, TcpingSample, TerminalEvent,
};
use nextshell_monitor::{poll_ssh_metrics, LinuxMetricsCollector, LocalMetricsCollector};
use nextshell_terminal::{detect_local_shells as detect_shells_impl, SshConnectParams};
use serde::Serialize;
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;
use zeroize::Zeroizing;

#[derive(Debug, Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum ApiError {
    VaultLocked { message: String },
    HostKeyUntrusted { prompt: Box<HostKeyPrompt>, message: String },
    General { message: String },
}

impl From<NextShellError> for ApiError {
    fn from(err: NextShellError) -> Self {
        match err {
            NextShellError::VaultLocked => ApiError::VaultLocked {
                message: err.to_string(),
            },
            NextShellError::HostKeyUntrusted {
                host,
                port,
                algorithm,
                fingerprint,
                previous_fingerprint,
            } => ApiError::HostKeyUntrusted {
                message: format!("Host key verification required for {host}:{port}"),
                prompt: Box::new(HostKeyPrompt {
                    host,
                    port,
                    algorithm,
                    fingerprint,
                    previous_fingerprint,
                }),
            },
            other => ApiError::General {
                message: other.to_string(),
            },
        }
    }
}

type ApiResult<T> = std::result::Result<T, ApiError>;

#[derive(Debug, Serialize)]
pub struct VaultStatusDto {
    pub locked: bool,
    pub master_password_enabled: bool,
}

#[derive(Debug, Serialize)]
pub struct OpenTerminalDto {
    pub tab_id: String,
    pub protocol: Protocol,
}

#[tauri::command]
pub fn vault_status(state: State<'_, AppState>) -> ApiResult<VaultStatusDto> {
    let v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    Ok(VaultStatusDto {
        locked: v.is_locked(),
        master_password_enabled: v.master_password_enabled(),
    })
}

#[tauri::command]
pub fn vault_unlock(state: State<'_, AppState>, password: String) -> ApiResult<()> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.unlock(&password).map_err(ApiError::from)
}

#[tauri::command]
pub fn vault_lock(state: State<'_, AppState>) -> ApiResult<()> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.lock();
    Ok(())
}

#[tauri::command]
pub fn vault_set_master_password(
    state: State<'_, AppState>,
    new_password: Option<String>,
) -> ApiResult<()> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.set_master_password(new_password.as_deref())
        .map_err(ApiError::from)
}

#[tauri::command]
pub fn get_preferences(state: State<'_, AppState>) -> ApiResult<AppPreferences> {
    let v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    Ok(v.get_preferences())
}

#[tauri::command]
pub fn save_preferences(
    state: State<'_, AppState>,
    preferences: AppPreferences,
) -> ApiResult<AppPreferences> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.save_preferences(preferences).map_err(ApiError::from)
}

#[tauri::command]
pub fn list_groups(state: State<'_, AppState>) -> ApiResult<Vec<SessionGroup>> {
    let v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    Ok(v.list_groups())
}

#[tauri::command]
pub fn upsert_group(state: State<'_, AppState>, group: SessionGroup) -> ApiResult<SessionGroup> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.upsert_group(group).map_err(ApiError::from)
}

#[tauri::command]
pub fn delete_group(state: State<'_, AppState>, id: String) -> ApiResult<()> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.delete_group(&id).map_err(ApiError::from)
}

#[tauri::command]
pub fn list_sessions(state: State<'_, AppState>) -> ApiResult<Vec<SessionConfig>> {
    let v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    Ok(v.list_sessions())
}

#[tauri::command]
pub fn upsert_session(
    state: State<'_, AppState>,
    input: SessionUpsertInput,
) -> ApiResult<SessionConfig> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.upsert_session(input).map_err(ApiError::from)
}

#[tauri::command]
pub fn delete_session(state: State<'_, AppState>, id: String) -> ApiResult<()> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.delete_session(&id).map_err(ApiError::from)
}

#[tauri::command]
pub fn list_quick_commands(state: State<'_, AppState>) -> ApiResult<Vec<QuickCommand>> {
    let v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    Ok(v.list_quick_commands())
}

#[tauri::command]
pub fn upsert_quick_command(
    state: State<'_, AppState>,
    command: QuickCommand,
) -> ApiResult<QuickCommand> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.upsert_quick_command(command).map_err(ApiError::from)
}

#[tauri::command]
pub fn delete_quick_command(state: State<'_, AppState>, id: String) -> ApiResult<()> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.delete_quick_command(&id).map_err(ApiError::from)
}

#[tauri::command]
pub fn list_known_hosts(state: State<'_, AppState>) -> ApiResult<Vec<KnownHostEntry>> {
    let v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    Ok(v.list_known_hosts())
}

#[tauri::command]
pub fn trust_host_key(
    state: State<'_, AppState>,
    host: String,
    port: u16,
    algorithm: String,
    fingerprint: String,
) -> ApiResult<KnownHostEntry> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.trust_host_key(host, port, algorithm, fingerprint)
        .map_err(ApiError::from)
}

#[tauri::command]
pub fn remove_known_host(state: State<'_, AppState>, host: String, port: u16) -> ApiResult<()> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.remove_known_host(&host, port).map_err(ApiError::from)
}

#[tauri::command]
pub fn detect_local_shells() -> Vec<LocalShellProfile> {
    detect_shells_impl()
}

#[tauri::command]
pub async fn open_local_terminal(
    state: State<'_, AppState>,
    shell_program: Option<String>,
    shell_args: Option<Vec<String>>,
    cols: u16,
    rows: u16,
    on_event: Channel<TerminalEvent>,
) -> ApiResult<OpenTerminalDto> {
    let (tx, mut rx) = mpsc::unbounded_channel::<TerminalEvent>();
    let args = shell_args.unwrap_or_default();
    let info = state
        .terminal
        .open_local(shell_program.as_deref(), &args, cols, rows, tx)
        .await
        .map_err(ApiError::from)?;

    tokio::spawn(async move {
        while let Some(evt) = rx.recv().await {
            if on_event.send(evt).is_err() {
                break;
            }
        }
    });

    Ok(OpenTerminalDto {
        tab_id: info.tab_id,
        protocol: info.protocol,
    })
}

#[tauri::command]
pub async fn open_ssh_terminal(
    state: State<'_, AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
    accept_untrusted_key: bool,
    on_event: Channel<TerminalEvent>,
) -> ApiResult<OpenTerminalDto> {
    let (cfg, secret, known_host) = {
        let v = state
            .vault
            .lock()
            .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
        let cfg = v.get_session(&session_id).map_err(ApiError::from)?;
        let secret = v
            .get_secret(&session_id)
            .map_err(ApiError::from)?
            .map(Zeroizing::new);
        let kh = v.find_known_host(&cfg.host, cfg.port);
        (cfg, secret, kh)
    };

    let params = SshConnectParams {
        host: cfg.host.clone(),
        port: cfg.port,
        username: cfg.username.clone(),
        auth_kind: cfg.auth_kind.clone(),
        password_or_passphrase: secret,
        private_key_path: cfg.private_key_path.clone(),
        keepalive_secs: cfg.keepalive_secs,
        cols,
        rows,
        known_host,
        accept_untrusted_key,
    };

    let (tx, mut rx) = mpsc::unbounded_channel::<TerminalEvent>();
    let info = state
        .terminal
        .open_ssh(params, tx)
        .await
        .map_err(ApiError::from)?;

    if let Ok(mut v) = state.vault.lock() {
        let _ = v.mark_session_connected(&session_id);
        if let Some((alg, fp)) = info.newly_trusted_key {
            let _ = v.trust_host_key(cfg.host, cfg.port, alg, fp);
        }
    }

    tokio::spawn(async move {
        while let Some(evt) = rx.recv().await {
            if on_event.send(evt).is_err() {
                break;
            }
        }
    });

    Ok(OpenTerminalDto {
        tab_id: info.tab_id,
        protocol: info.protocol,
    })
}

#[tauri::command]
pub async fn terminal_write(
    state: State<'_, AppState>,
    tab_id: String,
    data: Vec<u8>,
) -> ApiResult<()> {
    state
        .terminal
        .write(&tab_id, data)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn terminal_resize(
    state: State<'_, AppState>,
    tab_id: String,
    cols: u16,
    rows: u16,
) -> ApiResult<()> {
    state
        .terminal
        .resize(&tab_id, cols, rows)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn terminal_close(state: State<'_, AppState>, tab_id: String) -> ApiResult<()> {
    state.sftp.close(&tab_id).await;
    state.terminal.close(&tab_id).await;
    Ok(())
}

#[tauri::command]
pub async fn start_monitor(
    state: State<'_, AppState>,
    tab_id: Option<String>,
    interval_ms: u64,
    on_metrics: Channel<ServerMetrics>,
) -> ApiResult<String> {
    let interval = Duration::from_millis(interval_ms.clamp(1000, 15000));
    let monitor_id = Uuid::new_v4().to_string();
    let (stop_tx, mut stop_rx) = oneshot::channel::<()>();

    {
        let mut guard = state.monitors.lock().await;
        for (_, prev_tx) in guard.drain() {
            let _ = prev_tx.send(());
        }
        guard.insert(monitor_id.clone(), stop_tx);
    }

    let ssh_opt = match &tab_id {
        Some(tid) => state.terminal.get_ssh_session(tid).await,
        None => None,
    };

    tokio::spawn(async move {
        if let Some(ssh) = ssh_opt {
            let mut collector = LinuxMetricsCollector::new();
            // Initial burst sample followed quickly by second sample so CPU/Net deltas appear promptly
            let mut first = true;
            loop {
                match poll_ssh_metrics(&ssh, &mut collector).await {
                    Ok(metrics) => {
                        if on_metrics.send(metrics).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        tracing::debug!("SSH monitor poll failed: {e}");
                    }
                }
                let wait = if first {
                    first = false;
                    Duration::from_millis(600)
                } else {
                    interval
                };
                tokio::select! {
                    _ = &mut stop_rx => break,
                    _ = tokio::time::sleep(wait) => {}
                }
            }
        } else {
            let mut collector = LocalMetricsCollector::new();
            let mut first = true;
            loop {
                let metrics = collector.sample();
                if on_metrics.send(metrics).is_err() {
                    break;
                }
                let wait = if first {
                    first = false;
                    Duration::from_millis(500)
                } else {
                    interval
                };
                tokio::select! {
                    _ = &mut stop_rx => break,
                    _ = tokio::time::sleep(wait) => {}
                }
            }
        }
    });

    Ok(monitor_id)
}

#[tauri::command]
pub async fn stop_monitor(state: State<'_, AppState>, monitor_id: String) -> ApiResult<()> {
    if let Some(tx) = state.monitors.lock().await.remove(&monitor_id) {
        let _ = tx.send(());
    }
    Ok(())
}

// --- SFTP File Management & Online Editor Commands ---

async fn require_ssh_for_sftp(
    state: &State<'_, AppState>,
    tab_id: &str,
) -> ApiResult<std::sync::Arc<nextshell_terminal::SshSession>> {
    state
        .terminal
        .get_ssh_session(tab_id)
        .await
        .ok_or_else(|| ApiError::General {
            message: "当前标签不是已连接的 SSH 会话".into(),
        })
}

#[tauri::command]
pub async fn sftp_list_dir(
    state: State<'_, AppState>,
    tab_id: String,
    path: Option<String>,
) -> ApiResult<SftpDirListing> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .list_dir(&tab_id, &ssh, path.as_deref())
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_read_text(
    state: State<'_, AppState>,
    tab_id: String,
    path: String,
) -> ApiResult<SftpReadTextResult> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .read_text_file(&tab_id, &ssh, &path)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_write_text(
    state: State<'_, AppState>,
    tab_id: String,
    path: String,
    content: String,
    expected_mtime: Option<u64>,
) -> ApiResult<SftpWriteTextResult> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .write_text_file(&tab_id, &ssh, &path, &content, expected_mtime)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_create_dir(
    state: State<'_, AppState>,
    tab_id: String,
    path: String,
) -> ApiResult<()> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .create_dir(&tab_id, &ssh, &path)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_create_file(
    state: State<'_, AppState>,
    tab_id: String,
    path: String,
) -> ApiResult<()> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .create_file(&tab_id, &ssh, &path)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, AppState>,
    tab_id: String,
    old_path: String,
    new_path: String,
) -> ApiResult<()> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .rename(&tab_id, &ssh, &old_path, &new_path)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_delete(
    state: State<'_, AppState>,
    tab_id: String,
    path: String,
    is_dir: bool,
) -> ApiResult<()> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .delete_entry(&tab_id, &ssh, &path, is_dir)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_chmod(
    state: State<'_, AppState>,
    tab_id: String,
    path: String,
    mode: u32,
) -> ApiResult<()> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .chmod(&tab_id, &ssh, &path, mode)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_upload(
    state: State<'_, AppState>,
    tab_id: String,
    transfer_id: String,
    local_path: String,
    remote_dir: String,
    on_progress: Channel<SftpTransferProgress>,
) -> ApiResult<String> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .upload_path(&tab_id, &ssh, &transfer_id, &local_path, &remote_dir, |p| {
            let _ = on_progress.send(p);
        })
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_download(
    state: State<'_, AppState>,
    tab_id: String,
    transfer_id: String,
    remote_path: String,
    local_path: String,
    on_progress: Channel<SftpTransferProgress>,
) -> ApiResult<()> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .download_path(&tab_id, &ssh, &transfer_id, &remote_path, &local_path, |p| {
            let _ = on_progress.send(p);
        })
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn sftp_cancel_transfer(
    state: State<'_, AppState>,
    transfer_id: String,
) -> ApiResult<bool> {
    Ok(state.sftp.cancel_transfer(&transfer_id).await)
}

#[tauri::command]
pub async fn sftp_probe_cwd(
    state: State<'_, AppState>,
    tab_id: String,
) -> ApiResult<Option<String>> {
    let ssh = require_ssh_for_sftp(&state, &tab_id).await?;
    state
        .sftp
        .probe_remote_cwd(&ssh)
        .await
        .map_err(ApiError::from)
}

// --- Network Toolbox Commands ---

#[tauri::command]
pub async fn net_tcping(
    host: String,
    port: u16,
    count: u32,
    timeout_ms: u64,
    on_sample: Channel<TcpingSample>,
) -> ApiResult<()> {
    let total = count.clamp(1, 30);
    for seq in 1..=total {
        let sample = nextshell_net::tcping_once(host.trim(), port, seq, timeout_ms).await;
        if on_sample.send(sample).is_err() {
            break;
        }
        if seq < total {
            tokio::time::sleep(Duration::from_millis(600)).await;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn net_ping(
    host: String,
    count: u8,
    on_line: Channel<String>,
) -> ApiResult<()> {
    nextshell_net::run_system_ping_stream(&host, count, |line| {
        let _ = on_line.send(line);
    })
    .await
    .map_err(ApiError::from)
}

#[tauri::command]
pub async fn net_scan_ports(
    host: String,
    ports: Vec<u16>,
    timeout_ms: u64,
) -> ApiResult<Vec<PortScanResult>> {
    nextshell_net::scan_ports(host.trim(), ports, timeout_ms)
        .await
        .map_err(ApiError::from)
}

#[tauri::command]
pub async fn net_lookup_geo(
    app: AppHandle,
    state: State<'_, AppState>,
    query: String,
) -> ApiResult<IpGeoResult> {
    let (configured_cn, configured_global) = state
        .vault
        .lock()
        .ok()
        .map(|v| {
            let p = v.get_preferences();
            (p.ipdata_path, p.ipdata_global_path)
        })
        .unwrap_or((None, None));

    let res_ipdb_dir = app.path().resource_dir().ok().map(|d| d.join("ipdb"));
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|p| p.to_path_buf()));
    let data_dir = nextshell_vault::VaultStore::default_data_dir();

    let cn_db = configured_cn
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            let mut candidates = Vec::new();
            for name in ["ip2region.xdb", "qqwry.dat", "ipdata.dat"] {
                if let Some(rd) = &res_ipdb_dir {
                    candidates.push(rd.join(name));
                }
                if let Some(ed) = &exe_dir {
                    candidates.push(ed.join("ipdb").join(name));
                    candidates.push(ed.join(name));
                }
                candidates.push(data_dir.join(name));
                candidates.push(std::path::PathBuf::from("resources/ipdb").join(name));
                candidates.push(std::path::PathBuf::from(name));
            }
            candidates.into_iter().find(|p| p.exists())
        });

    let global_db = configured_global
        .filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            let mut candidates = Vec::new();
            for name in [
                "dbip-city-lite.mmdb",
                "GeoLite2-City.mmdb",
                "ipinfo_lite.mmdb",
            ] {
                if let Some(rd) = &res_ipdb_dir {
                    candidates.push(rd.join(name));
                }
                if let Some(ed) = &exe_dir {
                    candidates.push(ed.join("ipdb").join(name));
                    candidates.push(ed.join(name));
                }
                candidates.push(data_dir.join(name));
                candidates.push(std::path::PathBuf::from("resources/ipdb").join(name));
                candidates.push(std::path::PathBuf::from(name));
            }
            candidates.into_iter().find(|p| p.exists())
        });

    nextshell_net::lookup_dns_and_geo_dual(&query, cn_db.as_deref(), global_db.as_deref())
        .await
        .map_err(ApiError::from)
}

// --- Backup, Restore & OpenSSH Config Import ---

#[tauri::command]
pub fn vault_export_backup(
    state: State<'_, AppState>,
    backup_password: String,
    dest_path: String,
) -> ApiResult<ImportSummary> {
    let v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.export_encrypted_backup(&backup_password, std::path::Path::new(&dest_path))
        .map_err(ApiError::from)
}

#[tauri::command]
pub fn vault_import_backup(
    state: State<'_, AppState>,
    backup_password: String,
    src_path: String,
) -> ApiResult<ImportSummary> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    v.import_encrypted_backup(&backup_password, std::path::Path::new(&src_path))
        .map_err(ApiError::from)
}

#[tauri::command]
pub fn vault_import_openssh_config(
    state: State<'_, AppState>,
    config_path: Option<String>,
) -> ApiResult<ImportSummary> {
    let mut v = state
        .vault
        .lock()
        .map_err(|_| ApiError::General { message: "Vault mutex poisoned".into() })?;
    let path_ref = config_path
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .map(std::path::Path::new);
    v.import_openssh_config(path_ref).map_err(ApiError::from)
}

#[tauri::command]
pub fn get_default_ssh_dir() -> Option<String> {
    nextshell_vault::VaultStore::default_ssh_dir()
        .filter(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned())
}
