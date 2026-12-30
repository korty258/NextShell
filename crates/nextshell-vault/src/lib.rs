use aes_gcm::{
    aead::{Aead, KeyInit, OsRng},
    Aes256Gcm, Nonce,
};
use argon2::Argon2;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::Utc;
use nextshell_core::{
    AppPreferences, AuthKind, ImportSummary, KnownHostEntry, NextShellError, Protocol,
    QuickCommand, Result, SessionConfig, SessionGroup, SessionUpsertInput,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;
use zeroize::{Zeroize, ZeroizeOnDrop};

const VAULT_VERSION: u32 = 1;
const DEVICE_KEY_FILE: &str = ".device.key";
const STORE_FILE: &str = "vault.json";
const BACKUP_STORE_FILE: &str = "vault.json.bak";

#[derive(Zeroize, ZeroizeOnDrop)]
struct MasterKey([u8; 32]);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EncryptedBlob {
    nonce_b64: String,
    ciphertext_b64: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VaultFile {
    version: u32,
    /// When true, key is derived from user's master password via Argon2id;
    /// when false, uses a locally generated random 256-bit device key.
    master_password_enabled: bool,
    salt_b64: String,
    /// Encrypted known canary string to validate master password on unlock
    canary: EncryptedBlob,
    groups: Vec<SessionGroup>,
    sessions: Vec<SessionConfig>,
    secrets: HashMap<String, EncryptedBlob>,
    quick_commands: Vec<QuickCommand>,
    known_hosts: Vec<KnownHostEntry>,
    preferences: AppPreferences,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct EncryptedBackupEnvelope {
    format: String,
    version: u32,
    salt_b64: String,
    payload: EncryptedBlob,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BackupPayload {
    groups: Vec<SessionGroup>,
    sessions: Vec<SessionConfig>,
    secrets: HashMap<String, String>,
    quick_commands: Vec<QuickCommand>,
    known_hosts: Vec<KnownHostEntry>,
}

const CANARY_TEXT: &[u8] = b"NEXTSHELL_VAULT_OK_V1";

pub struct VaultStore {
    dir: PathBuf,
    file: VaultFile,
    key: Option<MasterKey>,
}

impl VaultStore {
    pub fn default_data_dir() -> PathBuf {
        if let Some(proj) = directories::ProjectDirs::from("com", "NextShell", "NextShell") {
            proj.data_local_dir().to_path_buf()
        } else {
            PathBuf::from(".nextshell-data")
        }
    }

    pub fn open(dir: impl AsRef<Path>) -> Result<Self> {
        let dir = dir.as_ref().to_path_buf();
        fs::create_dir_all(&dir)?;
        let store_path = dir.join(STORE_FILE);

        if store_path.exists() {
            let file: VaultFile = match fs::read_to_string(&store_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<VaultFile>(&raw).ok())
            {
                Some(parsed) => parsed,
                None => {
                    // Primary vault file is unreadable or corrupted; archive it and fall back to rolling .bak
                    let bak_path = dir.join(BACKUP_STORE_FILE);
                    let corrupt_copy = dir.join(format!(
                        "vault.json.corrupt.{}",
                        Utc::now().timestamp()
                    ));
                    let _ = fs::copy(&store_path, &corrupt_copy);
                    if bak_path.exists() {
                        let bak_raw = fs::read_to_string(&bak_path)?;
                        let recovered: VaultFile = serde_json::from_str(&bak_raw)?;
                        let _ = fs::copy(&bak_path, &store_path);
                        recovered
                    } else {
                        return Err(NextShellError::Crypto(format!(
                            "Vault file corrupted and no backup found (saved corrupt copy to {})",
                            corrupt_copy.display()
                        )));
                    }
                }
            };
            let key = if !file.master_password_enabled {
                Some(Self::load_or_create_device_key(&dir)?)
            } else {
                None
            };
            Ok(Self { dir, file, key })
        } else {
            let key = Self::load_or_create_device_key(&dir)?;
            let mut salt = [0u8; 16];
            OsRng.fill_bytes(&mut salt);
            let canary = Self::encrypt_bytes(&key, CANARY_TEXT)?;
            let file = VaultFile {
                version: VAULT_VERSION,
                master_password_enabled: false,
                salt_b64: B64.encode(salt),
                canary,
                groups: default_groups(),
                sessions: Vec::new(),
                secrets: HashMap::new(),
                quick_commands: default_quick_commands(),
                known_hosts: Vec::new(),
                preferences: AppPreferences::default(),
            };
            let store = Self {
                dir,
                file,
                key: Some(key),
            };
            store.save()?;
            Ok(store)
        }
    }

    fn load_or_create_device_key(dir: &Path) -> Result<MasterKey> {
        let key_path = dir.join(DEVICE_KEY_FILE);
        if key_path.exists() {
            let encoded = fs::read_to_string(&key_path)?;
            let bytes = B64
                .decode(encoded.trim())
                .map_err(|e| NextShellError::Crypto(format!("Invalid device key: {e}")))?;
            if bytes.len() != 32 {
                return Err(NextShellError::Crypto("Device key length mismatch".into()));
            }
            let mut arr = [0u8; 32];
            arr.copy_from_slice(&bytes);
            Ok(MasterKey(arr))
        } else {
            let mut arr = [0u8; 32];
            OsRng.fill_bytes(&mut arr);
            fs::write(&key_path, B64.encode(arr))?;
            set_owner_only_permissions(&key_path);
            Ok(MasterKey(arr))
        }
    }

    fn derive_key(password: &str, salt: &[u8]) -> Result<MasterKey> {
        let mut out = [0u8; 32];
        Argon2::default()
            .hash_password_into(password.as_bytes(), salt, &mut out)
            .map_err(|e| NextShellError::Crypto(format!("Argon2id error: {e}")))?;
        Ok(MasterKey(out))
    }

    fn encrypt_bytes(key: &MasterKey, plaintext: &[u8]) -> Result<EncryptedBlob> {
        let cipher = Aes256Gcm::new_from_slice(&key.0)
            .map_err(|e| NextShellError::Crypto(e.to_string()))?;
        let mut nonce_bytes = [0u8; 12];
        OsRng.fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ct = cipher
            .encrypt(nonce, plaintext)
            .map_err(|e| NextShellError::Crypto(format!("AES-GCM encrypt failed: {e}")))?;
        Ok(EncryptedBlob {
            nonce_b64: B64.encode(nonce_bytes),
            ciphertext_b64: B64.encode(ct),
        })
    }

    fn decrypt_bytes(key: &MasterKey, blob: &EncryptedBlob) -> Result<Vec<u8>> {
        let cipher = Aes256Gcm::new_from_slice(&key.0)
            .map_err(|e| NextShellError::Crypto(e.to_string()))?;
        let nonce_bytes = B64
            .decode(&blob.nonce_b64)
            .map_err(|e| NextShellError::Crypto(e.to_string()))?;
        if nonce_bytes.len() != 12 {
            return Err(NextShellError::Crypto(format!(
                "Invalid AES-GCM nonce length: expected 12 bytes, got {}",
                nonce_bytes.len()
            )));
        }
        let ct = B64
            .decode(&blob.ciphertext_b64)
            .map_err(|e| NextShellError::Crypto(e.to_string()))?;
        let nonce = Nonce::from_slice(&nonce_bytes);
        cipher
            .decrypt(nonce, ct.as_ref())
            .map_err(|_| NextShellError::InvalidPassword)
    }

    fn require_key(&self) -> Result<&MasterKey> {
        self.key.as_ref().ok_or(NextShellError::VaultLocked)
    }

    fn save(&self) -> Result<()> {
        let path = self.dir.join(STORE_FILE);
        let bak = self.dir.join(BACKUP_STORE_FILE);
        let tmp = self.dir.join(format!("{STORE_FILE}.tmp"));
        let json = serde_json::to_string_pretty(&self.file)?;
        fs::write(&tmp, json)?;
        set_owner_only_permissions(&tmp);
        // Preserve rolling backup of last known good vault before atomic swap
        if path.exists() {
            let _ = fs::copy(&path, &bak);
            set_owner_only_permissions(&bak);
        }
        fs::rename(&tmp, &path)?;
        Ok(())
    }

    pub fn is_locked(&self) -> bool {
        self.key.is_none()
    }

    pub fn master_password_enabled(&self) -> bool {
        self.file.master_password_enabled
    }

    pub fn unlock(&mut self, password: &str) -> Result<()> {
        let salt = B64
            .decode(&self.file.salt_b64)
            .map_err(|e| NextShellError::Crypto(e.to_string()))?;
        let candidate = Self::derive_key(password, &salt)?;
        let plain = Self::decrypt_bytes(&candidate, &self.file.canary)?;
        if plain.as_slice() != CANARY_TEXT {
            return Err(NextShellError::InvalidPassword);
        }
        self.key = Some(candidate);
        Ok(())
    }

    pub fn lock(&mut self) {
        if self.file.master_password_enabled {
            self.key = None;
        }
    }

    /// Enable or change master password, re-encrypting all stored secrets under the new key
    pub fn set_master_password(&mut self, new_password: Option<&str>) -> Result<()> {
        let old_key = self.require_key()?;
        let mut plain_secrets: Vec<(String, Vec<u8>)> = Vec::with_capacity(self.file.secrets.len());
        for (id, blob) in &self.file.secrets {
            plain_secrets.push((id.clone(), Self::decrypt_bytes(old_key, blob)?));
        }

        let (new_key, enabled, salt_b64) = match new_password {
            Some(pwd) if !pwd.is_empty() => {
                let mut salt = [0u8; 16];
                OsRng.fill_bytes(&mut salt);
                let dk = Self::derive_key(pwd, &salt)?;
                (dk, true, B64.encode(salt))
            }
            _ => {
                let dk = Self::load_or_create_device_key(&self.dir)?;
                (dk, false, self.file.salt_b64.clone())
            }
        };

        let mut reencrypted = HashMap::with_capacity(plain_secrets.len());
        for (id, mut pt) in plain_secrets {
            let blob = Self::encrypt_bytes(&new_key, &pt)?;
            pt.zeroize();
            reencrypted.insert(id, blob);
        }

        self.file.canary = Self::encrypt_bytes(&new_key, CANARY_TEXT)?;
        self.file.secrets = reencrypted;
        self.file.master_password_enabled = enabled;
        self.file.salt_b64 = salt_b64;
        self.key = Some(new_key);
        self.save()
    }

    // --- Groups ---

    pub fn list_groups(&self) -> Vec<SessionGroup> {
        let mut g = self.file.groups.clone();
        g.sort_by_key(|x| x.order);
        g
    }

    pub fn upsert_group(&mut self, mut group: SessionGroup) -> Result<SessionGroup> {
        if group.id.is_empty() {
            group.id = Uuid::new_v4().to_string();
        }
        if let Some(existing) = self.file.groups.iter_mut().find(|g| g.id == group.id) {
            *existing = group.clone();
        } else {
            self.file.groups.push(group.clone());
        }
        self.save()?;
        Ok(group)
    }

    pub fn delete_group(&mut self, id: &str) -> Result<()> {
        self.file.groups.retain(|g| g.id != id);
        for s in &mut self.file.sessions {
            if s.group_id.as_deref() == Some(id) {
                s.group_id = None;
            }
        }
        self.save()
    }

    // --- Sessions ---

    pub fn list_sessions(&self) -> Vec<SessionConfig> {
        self.file.sessions.clone()
    }

    pub fn get_session(&self, id: &str) -> Result<SessionConfig> {
        self.file
            .sessions
            .iter()
            .find(|s| s.id == id)
            .cloned()
            .ok_or_else(|| NextShellError::NotFound(format!("Session {id}")))
    }

    pub fn upsert_session(&mut self, input: SessionUpsertInput) -> Result<SessionConfig> {
        let now = Utc::now();
        let id = input
            .id
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        if let Some(secret) = &input.secret {
            let key = self.require_key()?;
            if secret.is_empty() {
                self.file.secrets.remove(&id);
            } else {
                let blob = Self::encrypt_bytes(key, secret.as_bytes())?;
                self.file.secrets.insert(id.clone(), blob);
            }
        }

        let has_secret = self.file.secrets.contains_key(&id);

        let config = if let Some(existing) = self.file.sessions.iter_mut().find(|s| s.id == id) {
            existing.name = input.name;
            existing.group_id = input.group_id;
            existing.protocol = input.protocol;
            existing.host = input.host;
            existing.port = input.port;
            existing.username = input.username;
            existing.auth_kind = input.auth_kind;
            existing.shell_program = input.shell_program;
            existing.private_key_path = input.private_key_path;
            existing.has_secret = has_secret;
            existing.tags = input.tags;
            existing.notes = input.notes;
            existing.keepalive_secs = input.keepalive_secs;
            existing.enable_monitor = input.enable_monitor;
            existing.updated_at = now;
            existing.clone()
        } else {
            let cfg = SessionConfig {
                id: id.clone(),
                name: input.name,
                group_id: input.group_id,
                protocol: input.protocol,
                host: input.host,
                port: input.port,
                username: input.username,
                auth_kind: input.auth_kind,
                shell_program: input.shell_program,
                private_key_path: input.private_key_path,
                has_secret,
                tags: input.tags,
                notes: input.notes,
                keepalive_secs: input.keepalive_secs,
                enable_monitor: input.enable_monitor,
                last_connected_at: None,
                created_at: now,
                updated_at: now,
            };
            self.file.sessions.push(cfg.clone());
            cfg
        };

        self.save()?;
        Ok(config)
    }

    pub fn delete_session(&mut self, id: &str) -> Result<()> {
        self.file.sessions.retain(|s| s.id != id);
        self.file.secrets.remove(id);
        self.save()
    }

    pub fn mark_session_connected(&mut self, id: &str) -> Result<()> {
        if let Some(s) = self.file.sessions.iter_mut().find(|s| s.id == id) {
            s.last_connected_at = Some(Utc::now());
            self.save()?;
        }
        Ok(())
    }

    pub fn get_secret(&self, session_id: &str) -> Result<Option<String>> {
        let Some(blob) = self.file.secrets.get(session_id) else {
            return Ok(None);
        };
        let key = self.require_key()?;
        let mut bytes = Self::decrypt_bytes(key, blob)?;
        let secret = String::from_utf8(bytes.clone())
            .map_err(|e| NextShellError::Crypto(format!("UTF-8 secret decode: {e}")))?;
        bytes.zeroize();
        Ok(Some(secret))
    }

    // --- Quick Commands ---

    pub fn list_quick_commands(&self) -> Vec<QuickCommand> {
        self.file.quick_commands.clone()
    }

    pub fn upsert_quick_command(&mut self, mut cmd: QuickCommand) -> Result<QuickCommand> {
        if cmd.id.is_empty() {
            cmd.id = Uuid::new_v4().to_string();
        }
        if let Some(existing) = self.file.quick_commands.iter_mut().find(|c| c.id == cmd.id) {
            *existing = cmd.clone();
        } else {
            self.file.quick_commands.push(cmd.clone());
        }
        self.save()?;
        Ok(cmd)
    }

    pub fn delete_quick_command(&mut self, id: &str) -> Result<()> {
        self.file.quick_commands.retain(|c| c.id != id);
        self.save()
    }

    // --- Known Hosts ---

    pub fn list_known_hosts(&self) -> Vec<KnownHostEntry> {
        self.file.known_hosts.clone()
    }

    pub fn find_known_host(&self, host: &str, port: u16) -> Option<KnownHostEntry> {
        self.file
            .known_hosts
            .iter()
            .find(|h| h.host == host && h.port == port)
            .cloned()
    }

    pub fn trust_host_key(
        &mut self,
        host: String,
        port: u16,
        algorithm: String,
        fingerprint: String,
    ) -> Result<KnownHostEntry> {
        let entry = KnownHostEntry {
            host: host.clone(),
            port,
            algorithm,
            fingerprint,
            trusted_at: Utc::now(),
        };
        self.file
            .known_hosts
            .retain(|h| !(h.host == host && h.port == port));
        self.file.known_hosts.push(entry.clone());
        self.save()?;
        Ok(entry)
    }

    pub fn remove_known_host(&mut self, host: &str, port: u16) -> Result<()> {
        self.file
            .known_hosts
            .retain(|h| !(h.host == host && h.port == port));
        self.save()
    }

    // --- Preferences ---

    pub fn get_preferences(&self) -> AppPreferences {
        self.file.preferences.clone()
    }

    pub fn save_preferences(&mut self, prefs: AppPreferences) -> Result<AppPreferences> {
        let previous = std::mem::replace(&mut self.file.preferences, prefs);
        if let Err(err) = self.save() {
            self.file.preferences = previous;
            return Err(err);
        }
        Ok(self.get_preferences())
    }

    // --- Encrypted Backup Export / Import ---

    pub fn export_encrypted_backup(
        &self,
        backup_password: &str,
        dest_path: &Path,
    ) -> Result<ImportSummary> {
        if backup_password.trim().is_empty() {
            return Err(NextShellError::Crypto("请设置备份加密密码".into()));
        }
        let vault_key = self.require_key()?;
        let mut plain_secrets = HashMap::with_capacity(self.file.secrets.len());
        for (id, blob) in &self.file.secrets {
            let mut bytes = Self::decrypt_bytes(vault_key, blob)?;
            if let Ok(s) = String::from_utf8(bytes.clone()) {
                plain_secrets.insert(id.clone(), s);
            }
            bytes.zeroize();
        }

        let summary = ImportSummary {
            groups_added: self.file.groups.len(),
            sessions_added: self.file.sessions.len(),
            sessions_skipped: 0,
            quick_commands_added: self.file.quick_commands.len(),
            known_hosts_added: self.file.known_hosts.len(),
        };

        let payload = BackupPayload {
            groups: self.file.groups.clone(),
            sessions: self.file.sessions.clone(),
            secrets: plain_secrets,
            quick_commands: self.file.quick_commands.clone(),
            known_hosts: self.file.known_hosts.clone(),
        };

        let mut raw = serde_json::to_vec(&payload)?;
        let mut salt = [0u8; 16];
        OsRng.fill_bytes(&mut salt);
        let backup_key = Self::derive_key(backup_password, &salt)?;
        let encrypted = Self::encrypt_bytes(&backup_key, &raw)?;
        raw.zeroize();

        let envelope = EncryptedBackupEnvelope {
            format: "nextshell-backup".into(),
            version: VAULT_VERSION,
            salt_b64: B64.encode(salt),
            payload: encrypted,
        };
        let json = serde_json::to_string_pretty(&envelope)?;
        fs::write(dest_path, json)?;
        Ok(summary)
    }

    pub fn import_encrypted_backup(
        &mut self,
        backup_password: &str,
        src_path: &Path,
    ) -> Result<ImportSummary> {
        let vault_key = self.require_key()?;
        let text = fs::read_to_string(src_path)?;
        let envelope: EncryptedBackupEnvelope = serde_json::from_str(&text)
            .map_err(|e| NextShellError::Crypto(format!("备份文件格式无效: {e}")))?;
        if envelope.format != "nextshell-backup" {
            return Err(NextShellError::Crypto("不是有效的 NextShell 加密备份文件".into()));
        }

        let salt = B64
            .decode(&envelope.salt_b64)
            .map_err(|e| NextShellError::Crypto(e.to_string()))?;
        let backup_key = Self::derive_key(backup_password, &salt)?;
        let mut raw = Self::decrypt_bytes(&backup_key, &envelope.payload)?;
        let payload: BackupPayload = serde_json::from_slice(&raw)?;
        raw.zeroize();

        let mut summary = ImportSummary {
            groups_added: 0,
            sessions_added: 0,
            sessions_skipped: 0,
            quick_commands_added: 0,
            known_hosts_added: 0,
        };

        // Re-encrypt secrets upfront before mutating self.file
        let mut new_secret_blobs: HashMap<String, EncryptedBlob> = HashMap::new();
        for (id, secret_plain) in &payload.secrets {
            if !secret_plain.is_empty() {
                new_secret_blobs.insert(id.clone(), Self::encrypt_bytes(vault_key, secret_plain.as_bytes())?);
            }
        }

        for g in payload.groups {
            if !self.file.groups.iter().any(|x| x.id == g.id) {
                self.file.groups.push(g);
                summary.groups_added += 1;
            }
        }

        for mut s in payload.sessions {
            let duplicate = self.file.sessions.iter().any(|x| {
                x.id == s.id || (x.host == s.host && x.port == s.port && x.username == s.username)
            });
            if duplicate {
                summary.sessions_skipped += 1;
                continue;
            }
            if let Some(blob) = new_secret_blobs.remove(&s.id) {
                self.file.secrets.insert(s.id.clone(), blob);
                s.has_secret = true;
            } else {
                s.has_secret = false;
            }
            self.file.sessions.push(s);
            summary.sessions_added += 1;
        }

        for c in payload.quick_commands {
            if !self.file.quick_commands.iter().any(|x| x.id == c.id || x.command == c.command) {
                self.file.quick_commands.push(c);
                summary.quick_commands_added += 1;
            }
        }

        for kh in payload.known_hosts {
            if !self
                .file
                .known_hosts
                .iter()
                .any(|x| x.host == kh.host && x.port == kh.port)
            {
                self.file.known_hosts.push(kh);
                summary.known_hosts_added += 1;
            }
        }

        self.save()?;
        Ok(summary)
    }

    // --- OpenSSH ~/.ssh/config Importer ---

    pub fn default_ssh_dir() -> Option<PathBuf> {
        directories::BaseDirs::new().map(|b| b.home_dir().join(".ssh"))
    }

    pub fn import_openssh_config(&mut self, custom_path: Option<&Path>) -> Result<ImportSummary> {
        let path = match custom_path {
            Some(p) => p.to_path_buf(),
            None => Self::default_ssh_dir()
                .map(|d| d.join("config"))
                .ok_or_else(|| NextShellError::NotFound("无法定位用户 ~/.ssh/config".into()))?,
        };
        if !path.exists() {
            return Err(NextShellError::NotFound(format!(
                "未找到 SSH 配置文件: {}",
                path.display()
            )));
        }

        let content = fs::read_to_string(&path)?;
        let home_dir = directories::BaseDirs::new().map(|b| b.home_dir().to_path_buf());
        let parsed = parse_openssh_config(&content, home_dir.as_deref());

        let mut summary = ImportSummary {
            groups_added: 0,
            sessions_added: 0,
            sessions_skipped: 0,
            quick_commands_added: 0,
            known_hosts_added: 0,
        };

        if parsed.is_empty() {
            return Ok(summary);
        }

        const GROUP_ID: &str = "grp-openssh-import";
        if !self.file.groups.iter().any(|g| g.id == GROUP_ID) {
            self.file.groups.push(SessionGroup {
                id: GROUP_ID.into(),
                name: "OpenSSH 导入".into(),
                parent_id: None,
                color: Some("#a855f7".into()),
                order: self.file.groups.len() as i32,
            });
            summary.groups_added = 1;
        }

        let now = Utc::now();
        for item in parsed {
            let duplicate = self.file.sessions.iter().any(|x| {
                x.host == item.hostname && x.port == item.port && x.username == item.user
            });
            if duplicate {
                summary.sessions_skipped += 1;
                continue;
            }
            let auth_kind = if item.identity_file.is_some() {
                AuthKind::PrivateKey
            } else {
                AuthKind::Password
            };
            self.file.sessions.push(SessionConfig {
                id: Uuid::new_v4().to_string(),
                name: item.alias,
                group_id: Some(GROUP_ID.into()),
                protocol: Protocol::Ssh,
                host: item.hostname,
                port: item.port,
                username: item.user,
                auth_kind,
                shell_program: None,
                private_key_path: item.identity_file,
                has_secret: false,
                tags: vec!["openssh".into()],
                notes: format!("导入自 {}", path.display()),
                keepalive_secs: 30,
                enable_monitor: true,
                last_connected_at: None,
                created_at: now,
                updated_at: now,
            });
            summary.sessions_added += 1;
        }

        self.save()?;
        Ok(summary)
    }
}

struct ParsedSshHost {
    alias: String,
    hostname: String,
    port: u16,
    user: String,
    identity_file: Option<String>,
}

fn parse_openssh_config(content: &str, home_dir: Option<&Path>) -> Vec<ParsedSshHost> {
    let mut results = Vec::new();
    let mut cur_aliases: Vec<String> = Vec::new();
    let mut hostname: Option<String> = None;
    let mut port: u16 = 22;
    let mut user: Option<String> = None;
    let mut identity_file: Option<String> = None;

    let flush = |aliases: &mut Vec<String>,
                 hn: &mut Option<String>,
                 p: &mut u16,
                 u: &mut Option<String>,
                 id: &mut Option<String>,
                 out: &mut Vec<ParsedSshHost>| {
        for alias in aliases.drain(..) {
            if alias.contains('*') || alias.contains('?') || alias.starts_with('!') {
                continue;
            }
            let host = hn.clone().unwrap_or_else(|| alias.clone());
            out.push(ParsedSshHost {
                alias,
                hostname: host,
                port: *p,
                user: u.clone().unwrap_or_else(|| "root".into()),
                identity_file: id.clone(),
            });
        }
        *hn = None;
        *p = 22;
        *u = None;
        *id = None;
    };

    for raw_line in content.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let (key, val) = match line.split_once(|c: char| c.is_whitespace() || c == '=') {
            Some((k, v)) => (k.trim().to_ascii_lowercase(), v.trim().trim_matches('"').to_string()),
            None => continue,
        };
        if val.is_empty() {
            continue;
        }
        match key.as_str() {
            "host" => {
                flush(&mut cur_aliases, &mut hostname, &mut port, &mut user, &mut identity_file, &mut results);
                cur_aliases = val.split_whitespace().map(String::from).collect();
            }
            "hostname" => hostname = Some(val),
            "port" => {
                if let Ok(parsed_port) = val.parse::<u16>() {
                    port = parsed_port;
                }
            }
            "user" => user = Some(val),
            "identityfile" => {
                let expanded = if val.starts_with("~/") || val.starts_with("~\\") {
                    if let Some(hd) = home_dir {
                        hd.join(&val[2..]).to_string_lossy().into_owned()
                    } else {
                        val
                    }
                } else {
                    val
                };
                identity_file = Some(expanded);
            }
            _ => {}
        }
    }
    flush(&mut cur_aliases, &mut hostname, &mut port, &mut user, &mut identity_file, &mut results);
    results
}

#[cfg(unix)]
fn set_owner_only_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn set_owner_only_permissions(_path: &Path) {}

fn default_groups() -> Vec<SessionGroup> {
    vec![
        SessionGroup {
            id: "grp-prod".into(),
            name: "生产环境".into(),
            parent_id: None,
            color: Some("#ef4444".into()),
            order: 0,
        },
        SessionGroup {
            id: "grp-dev".into(),
            name: "开发与测试".into(),
            parent_id: None,
            color: Some("#38bdf8".into()),
            order: 1,
        },
    ]
}

fn default_quick_commands() -> Vec<QuickCommand> {
    vec![
        QuickCommand {
            id: "qc-sys-load".into(),
            name: "系统负载与内存".into(),
            category: "系统监控".into(),
            command: "uptime && free -h && df -hT".into(),
            auto_enter: true,
            description: "快速查看负载、内存和磁盘占用".into(),
        },
        QuickCommand {
            id: "qc-ports".into(),
            name: "监听端口列表".into(),
            category: "网络诊断".into(),
            command: "ss -tulpn".into(),
            auto_enter: true,
            description: "列出所有 TCP/UDP 监听端口及进程".into(),
        },
        QuickCommand {
            id: "qc-docker-ps".into(),
            name: "Docker 运行状态".into(),
            category: "容器运维".into(),
            command: "docker ps --format 'table {{.ID}}\t{{.Names}}\t{{.Status}}\t{{.Ports}}'".into(),
            auto_enter: true,
            description: "以精简表格查看容器状态".into(),
        },
        QuickCommand {
            id: "qc-top-mem".into(),
            name: "内存占用 Top 10".into(),
            category: "系统监控".into(),
            command: "ps aux --sort=-%mem | head -n 11".into(),
            auto_enter: true,
            description: "按内存占用倒序查看前 10 个进程".into(),
        },
        QuickCommand {
            id: "qc-journal-err".into(),
            name: "近期系统错误日志".into(),
            category: "日志排查".into(),
            command: "journalctl -p err -n 50 --no-pager".into(),
            auto_enter: true,
            description: "查看最近 50 条错误级别系统日志".into(),
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use nextshell_core::{AuthKind, Protocol};
    use tempfile::tempdir;

    #[test]
    fn preference_save_failure_keeps_the_confirmed_settings_in_memory_and_on_disk() {
        let dir = tempdir().unwrap();
        let mut store = VaultStore::open(dir.path()).unwrap();
        let original = store
            .save_preferences(AppPreferences {
                font_size: 19,
                ctrl_v_paste: false,
                ..store.get_preferences()
            })
            .unwrap();
        let changed = AppPreferences {
            smart_ctrl_c: false,
            confirm_multiline_paste: false,
            ..original.clone()
        };
        let blocked_path = dir.path().join(format!("{STORE_FILE}.tmp"));
        fs::create_dir(&blocked_path).unwrap();
        assert!(store.save_preferences(changed.clone()).is_err());
        let snapshot = serde_json::to_value(&original).unwrap();
        assert_eq!(
            serde_json::to_value(store.get_preferences()).unwrap(),
            snapshot
        );
        let reopened = VaultStore::open(dir.path()).unwrap();
        assert_eq!(
            serde_json::to_value(reopened.get_preferences()).unwrap(),
            snapshot
        );

        fs::remove_dir(blocked_path).unwrap();
        store.save_preferences(changed.clone()).unwrap();
        assert_eq!(
            serde_json::to_value(VaultStore::open(dir.path()).unwrap().get_preferences()).unwrap(),
            serde_json::to_value(changed).unwrap()
        );
    }

    #[test]
    fn vault_encrypt_decrypt_and_master_password_rotation() {
        let dir = tempdir().unwrap();
        let mut store = VaultStore::open(dir.path()).unwrap();
        assert!(!store.is_locked());

        let sess = store
            .upsert_session(SessionUpsertInput {
                id: None,
                name: "Prod Web-01".into(),
                group_id: Some("grp-prod".into()),
                protocol: Protocol::Ssh,
                host: "10.0.0.10".into(),
                port: 22,
                username: "root".into(),
                auth_kind: AuthKind::Password,
                shell_program: None,
                private_key_path: None,
                secret: Some("s3cr3t-pass!".into()),
                tags: vec!["web".into()],
                notes: "Primary node".into(),
                keepalive_secs: 30,
                enable_monitor: true,
            })
            .unwrap();
        assert!(sess.has_secret);
        assert_eq!(
            store.get_secret(&sess.id).unwrap().as_deref(),
            Some("s3cr3t-pass!")
        );

        // Enable master password and re-open from disk
        store.set_master_password(Some("MyMaster#2026")).unwrap();
        drop(store);

        let mut reopened = VaultStore::open(dir.path()).unwrap();
        assert!(reopened.is_locked());
        assert!(reopened.get_secret(&sess.id).is_err());
        assert!(reopened.unlock("wrong-password").is_err());

        reopened.unlock("MyMaster#2026").unwrap();
        assert!(!reopened.is_locked());
        assert_eq!(
            reopened.get_secret(&sess.id).unwrap().as_deref(),
            Some("s3cr3t-pass!")
        );
    }

    #[test]
    fn known_hosts_tofu_roundtrip() {
        let dir = tempdir().unwrap();
        let mut store = VaultStore::open(dir.path()).unwrap();
        assert!(store.find_known_host("example.com", 22).is_none());

        store
            .trust_host_key(
                "example.com".into(),
                22,
                "ssh-ed25519".into(),
                "SHA256:abcdef123456".into(),
            )
            .unwrap();

        let entry = store.find_known_host("example.com", 22).unwrap();
        assert_eq!(entry.fingerprint, "SHA256:abcdef123456");
    }

    #[test]
    fn encrypted_backup_export_import_roundtrip() {
        let dir1 = tempdir().unwrap();
        let mut src = VaultStore::open(dir1.path()).unwrap();
        src.upsert_session(SessionUpsertInput {
            id: None,
            name: "Backup Test".into(),
            group_id: Some("grp-prod".into()),
            protocol: Protocol::Ssh,
            host: "192.168.50.10".into(),
            port: 2222,
            username: "ops".into(),
            auth_kind: AuthKind::Password,
            shell_program: None,
            private_key_path: None,
            secret: Some("backup-secret-999".into()),
            tags: vec!["ops".into()],
            notes: "".into(),
            keepalive_secs: 30,
            enable_monitor: true,
        })
        .unwrap();

        let backup_file = dir1.path().join("test.nsbackup");
        src.export_encrypted_backup("ExportPass#1", &backup_file).unwrap();

        let dir2 = tempdir().unwrap();
        let mut dst = VaultStore::open(dir2.path()).unwrap();
        assert!(dst.import_encrypted_backup("wrong-pass", &backup_file).is_err());

        let summary = dst.import_encrypted_backup("ExportPass#1", &backup_file).unwrap();
        assert_eq!(summary.sessions_added, 1);
        let imported = dst.list_sessions();
        assert_eq!(imported.len(), 1);
        assert_eq!(
            dst.get_secret(&imported[0].id).unwrap().as_deref(),
            Some("backup-secret-999")
        );
    }

    #[test]
    fn parses_openssh_config_cleanly() {
        let sample = r#"
Host *
    ServerAliveInterval 60

Host prod-web
    HostName 10.1.2.3
    User ubuntu
    Port 2202
    IdentityFile ~/.ssh/id_ed25519
"#;
        let parsed = parse_openssh_config(sample, Some(Path::new("/home/alice")));
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].alias, "prod-web");
        assert_eq!(parsed[0].hostname, "10.1.2.3");
        assert_eq!(parsed[0].port, 2202);
        assert_eq!(parsed[0].user, "ubuntu");
        assert!(parsed[0].identity_file.as_deref().unwrap().contains("id_ed25519"));
    }

    #[test]
    fn rejects_invalid_nonce_length_without_panic() {
        let key = MasterKey([7u8; 32]);
        let bad_blob = EncryptedBlob {
            nonce_b64: B64.encode(b"short"),
            ciphertext_b64: B64.encode(b"ciphertext"),
        };
        assert!(VaultStore::decrypt_bytes(&key, &bad_blob).is_err());
    }

    #[test]
    fn recovers_from_corrupted_vault_using_rolling_backup() {
        let dir = tempdir().unwrap();
        let mut store = VaultStore::open(dir.path()).unwrap();
        store
            .upsert_session(SessionUpsertInput {
                id: None,
                name: "Survives Corrupt".into(),
                group_id: None,
                protocol: Protocol::Ssh,
                host: "10.0.0.99".into(),
                port: 22,
                username: "root".into(),
                auth_kind: AuthKind::Password,
                shell_program: None,
                private_key_path: None,
                secret: Some("safe-pass".into()),
                tags: vec![],
                notes: "".into(),
                keepalive_secs: 30,
                enable_monitor: true,
            })
            .unwrap();
        // Trigger second save so vault.json.bak holds the session
        store
            .upsert_group(SessionGroup {
                id: "g-bak".into(),
                name: "BakGroup".into(),
                parent_id: None,
                color: None,
                order: 9,
            })
            .unwrap();
        drop(store);

        // Corrupt primary vault.json
        fs::write(dir.path().join(STORE_FILE), "{ broken json !!!").unwrap();

        let recovered = VaultStore::open(dir.path()).unwrap();
        assert_eq!(recovered.list_sessions().len(), 1);
        assert_eq!(recovered.list_sessions()[0].name, "Survives Corrupt");
    }
}
