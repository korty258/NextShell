use nextshell_core::{
    AuthKind, HostKeyPrompt, KnownHostEntry, NextShellError, Result, TerminalEvent,
};
use russh::client;
use russh::keys::{HashAlg, PrivateKeyWithHashAlg, PublicKey};
use russh::{ChannelMsg, Disconnect};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use zeroize::Zeroizing;

pub struct SshConnectParams {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_kind: AuthKind,
    pub password_or_passphrase: Option<Zeroizing<String>>,
    pub private_key_path: Option<String>,
    pub keepalive_secs: u64,
    pub cols: u16,
    pub rows: u16,
    pub known_host: Option<KnownHostEntry>,
    pub accept_untrusted_key: bool,
}

pub fn format_ssh_addr(host: &str, port: u16) -> String {
    let trimmed = host.trim().trim_start_matches('[').trim_end_matches(']');
    if trimmed.parse::<std::net::Ipv6Addr>().is_ok() {
        format!("[{trimmed}]:{port}")
    } else {
        format!("{trimmed}:{port}")
    }
}
enum SshControl {
    Write(Vec<u8>),
    Resize(u16, u16),
    Close,
}

pub struct SshClientHandler {
    host: String,
    port: u16,
    known_host: Option<KnownHostEntry>,
    accept_untrusted: bool,
    observed_untrusted: Arc<Mutex<Option<HostKeyPrompt>>>,
    accepted_host_key: Arc<Mutex<Option<(String, String)>>>,
}

impl client::Handler for SshClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKey,
    ) -> std::result::Result<bool, Self::Error> {
        let fingerprint = server_public_key.fingerprint(HashAlg::Sha256).to_string();
        let algorithm = server_public_key.algorithm().to_string();

        if let Some(known) = &self.known_host {
            if known.fingerprint == fingerprint {
                return Ok(true);
            }
            if self.accept_untrusted {
                if let Ok(mut g) = self.accepted_host_key.lock() {
                    *g = Some((algorithm, fingerprint));
                }
                return Ok(true);
            }
            if let Ok(mut g) = self.observed_untrusted.lock() {
                *g = Some(HostKeyPrompt {
                    host: self.host.clone(),
                    port: self.port,
                    algorithm,
                    fingerprint,
                    previous_fingerprint: Some(known.fingerprint.clone()),
                });
            }
            return Ok(false);
        }

        if self.accept_untrusted {
            if let Ok(mut g) = self.accepted_host_key.lock() {
                *g = Some((algorithm, fingerprint));
            }
            return Ok(true);
        }

        if let Ok(mut g) = self.observed_untrusted.lock() {
            *g = Some(HostKeyPrompt {
                host: self.host.clone(),
                port: self.port,
                algorithm,
                fingerprint,
                previous_fingerprint: None,
            });
        }
        Ok(false)
    }
}

pub struct SshSession {
    handle: Arc<client::Handle<SshClientHandler>>,
    ctrl_tx: mpsc::UnboundedSender<SshControl>,
    closed_rx: watch::Receiver<bool>,
    pub newly_trusted_key: Option<(String, String)>,
}

impl SshSession {
    pub async fn connect(
        params: SshConnectParams,
        event_tx: mpsc::UnboundedSender<TerminalEvent>,
    ) -> Result<Arc<Self>> {
        let mut config = client::Config::default();
        if params.keepalive_secs > 0 {
            config.keepalive_interval = Some(Duration::from_secs(params.keepalive_secs));
            config.keepalive_max = 3;
        }
        config.inactivity_timeout = None;

        let observed_untrusted = Arc::new(Mutex::new(None));
        let accepted_host_key = Arc::new(Mutex::new(None));

        let handler = SshClientHandler {
            host: params.host.clone(),
            port: params.port,
            known_host: params.known_host.clone(),
            accept_untrusted: params.accept_untrusted_key,
            observed_untrusted: observed_untrusted.clone(),
            accepted_host_key: accepted_host_key.clone(),
        };

        let addr = format_ssh_addr(&params.host, params.port);
        let connect_fut = client::connect(Arc::new(config), addr.as_str(), handler);
        let mut handle = match tokio::time::timeout(Duration::from_secs(15), connect_fut).await {
            Ok(Ok(h)) => h,
            Ok(Err(e)) => {
                if let Ok(mut g) = observed_untrusted.lock() {
                    if let Some(prompt) = g.take() {
                        return Err(NextShellError::HostKeyUntrusted {
                            host: prompt.host,
                            port: prompt.port,
                            algorithm: prompt.algorithm,
                            fingerprint: prompt.fingerprint,
                            previous_fingerprint: prompt.previous_fingerprint,
                        });
                    }
                }
                return Err(NextShellError::Ssh(format!("SSH handshake failed: {e}")));
            }
            Err(_) => {
                return Err(NextShellError::Ssh(format!(
                    "Connection timed out connecting to {addr}"
                )));
            }
        };

        // Authenticate
        let authed = match params.auth_kind {
            AuthKind::Password => {
                let pwd = params
                    .password_or_passphrase
                    .as_deref()
                    .map(|s| s.as_str())
                    .unwrap_or("");
                handle
                    .authenticate_password(&params.username, pwd)
                    .await
                    .map_err(|e| NextShellError::Ssh(format!("Password auth error: {e}")))?
                    .success()
            }
            AuthKind::PrivateKey => {
                let key_path = params
                    .private_key_path
                    .as_deref()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or_else(|| NextShellError::Ssh("Private key path is required".into()))?;
                let passphrase = params
                    .password_or_passphrase
                    .as_deref()
                    .map(|s| s.as_str())
                    .filter(|s| !s.is_empty());
                let key = russh::keys::load_secret_key(key_path, passphrase)
                    .map_err(|e| NextShellError::Ssh(format!("Failed to load private key: {e}")))?;

                let rsa_hash = handle
                    .best_supported_rsa_hash()
                    .await
                    .map_err(|e| NextShellError::Ssh(format!("RSA hash negotiation failed: {e}")))?
                    .flatten();
                let key_with_hash = PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash);

                handle
                    .authenticate_publickey(&params.username, key_with_hash)
                    .await
                    .map_err(|e| NextShellError::Ssh(format!("Public key auth error: {e}")))?
                    .success()
            }
            AuthKind::None => handle
                .authenticate_none(&params.username)
                .await
                .map_err(|e| NextShellError::Ssh(format!("Auth error: {e}")))?
                .success(),
        };

        if !authed {
            let _ = handle
                .disconnect(Disconnect::ByApplication, "Auth failed", "en")
                .await;
            return Err(NextShellError::Ssh(
                "Authentication failed: check username, password, or private key".into(),
            ));
        }

        // Open interactive shell channel
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|e| NextShellError::Ssh(format!("Failed to open SSH session channel: {e}")))?;

        channel
            .request_pty(
                true,
                "xterm-256color",
                params.cols.max(10) as u32,
                params.rows.max(2) as u32,
                0,
                0,
                &[],
            )
            .await
            .map_err(|e| NextShellError::Ssh(format!("Failed to allocate remote PTY: {e}")))?;

        channel
            .request_shell(true)
            .await
            .map_err(|e| NextShellError::Ssh(format!("Failed to start remote shell: {e}")))?;

        let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel::<SshControl>();
        let (closed_tx, closed_rx) = watch::channel(false);
        let handle = Arc::new(handle);
        let handle_for_task = handle.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    msg = channel.wait() => {
                        match msg {
                            Some(ChannelMsg::Data { data }) => {
                                if event_tx.send(TerminalEvent::Output { data: data.to_vec() }).is_err() {
                                    break;
                                }
                            }
                            Some(ChannelMsg::ExtendedData { data, .. }) => {
                                if event_tx.send(TerminalEvent::Output { data: data.to_vec() }).is_err() {
                                    break;
                                }
                            }
                            Some(ChannelMsg::ExitStatus { exit_status }) => {
                                let _ = event_tx.send(TerminalEvent::Exit {
                                    code: Some(exit_status as i32),
                                    reason: format!("Remote shell exited with status {exit_status}"),
                                });
                                break;
                            }
                            Some(ChannelMsg::Eof) | Some(ChannelMsg::Close) | None => {
                                let _ = event_tx.send(TerminalEvent::Exit {
                                    code: Some(0),
                                    reason: "SSH connection closed".into(),
                                });
                                break;
                            }
                            _ => {}
                        }
                    }
                    ctrl = ctrl_rx.recv() => {
                        match ctrl {
                            Some(SshControl::Write(bytes)) => {
                                if let Err(e) = channel.data(bytes.as_slice()).await {
                                    let _ = event_tx.send(TerminalEvent::Error {
                                        message: format!("SSH write failed: {e}"),
                                    });
                                    break;
                                }
                            }
                            Some(SshControl::Resize(cols, rows)) => {
                                let _ = channel.window_change(cols.max(10) as u32, rows.max(2) as u32, 0, 0).await;
                            }
                            Some(SshControl::Close) | None => {
                                let _ = channel.eof().await;
                                let _ = channel.close().await;
                                let _ = handle_for_task.disconnect(Disconnect::ByApplication, "Closed by user", "en").await;
                                break;
                            }
                        }
                    }
                }
            }
            closed_tx.send_replace(true);
        });

        let newly_trusted_key = accepted_host_key.lock().ok().and_then(|mut g| g.take());

        Ok(Arc::new(Self {
            handle,
            ctrl_tx,
            closed_rx,
            newly_trusted_key,
        }))
    }

    pub fn write(&self, data: Vec<u8>) -> Result<()> {
        self.ctrl_tx
            .send(SshControl::Write(data))
            .map_err(|_| NextShellError::Ssh("SSH session is closed".into()))
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        self.ctrl_tx
            .send(SshControl::Resize(cols, rows))
            .map_err(|_| NextShellError::Ssh("SSH session is closed".into()))
    }

    pub fn close(&self) {
        let _ = self.ctrl_tx.send(SshControl::Close);
    }

    pub fn is_closed(&self) -> bool {
        *self.closed_rx.borrow()
    }

    pub fn subscribe_closed(&self) -> watch::Receiver<bool> {
        self.closed_rx.clone()
    }

    /// Execute a lightweight non-interactive command over a separate multiplexed SSH exec channel.
    /// Used by `nextshell-monitor` so telemetry never interferes with the user's shell.
    pub async fn exec_command(&self, command: &str, timeout_secs: u64) -> Result<String> {
        let fut = async {
            let mut ch = self
                .handle
                .channel_open_session()
                .await
                .map_err(|e| NextShellError::Ssh(format!("Monitor exec channel failed: {e}")))?;
            ch.exec(true, command)
                .await
                .map_err(|e| NextShellError::Ssh(format!("Monitor exec failed: {e}")))?;

            let mut out = Vec::with_capacity(4096);
            while let Some(msg) = ch.wait().await {
                match msg {
                    ChannelMsg::Data { data } => out.extend_from_slice(&data),
                    ChannelMsg::Eof | ChannelMsg::Close => break,
                    _ => {}
                }
            }
            Ok::<String, NextShellError>(String::from_utf8_lossy(&out).into_owned())
        };

        tokio::time::timeout(Duration::from_secs(timeout_secs), fut)
            .await
            .map_err(|_| NextShellError::Ssh("Monitor exec timed out".into()))?
    }

    /// Open a dedicated SFTP subsystem channel multiplexed over the existing SSH connection.
    pub async fn open_sftp_channel(&self) -> Result<russh::Channel<client::Msg>> {
        let ch = self
            .handle
            .channel_open_session()
            .await
            .map_err(|e| NextShellError::Sftp(format!("Failed to open SFTP channel: {e}")))?;
        ch.request_subsystem(true, "sftp")
            .await
            .map_err(|e| NextShellError::Sftp(format!("Failed to start SFTP subsystem: {e}")))?;
        Ok(ch)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_ipv4_hostname_and_ipv6_addresses() {
        assert_eq!(format_ssh_addr("192.168.1.10", 22), "192.168.1.10:22");
        assert_eq!(format_ssh_addr("server.example.com", 2222), "server.example.com:2222");
        assert_eq!(format_ssh_addr("2001:db8::1", 22), "[2001:db8::1]:22");
        assert_eq!(format_ssh_addr("[2001:db8::1]", 2200), "[2001:db8::1]:2200");
        assert_eq!(format_ssh_addr("  ::1  ", 22), "[::1]:22");
    }
}
