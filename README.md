<div align="center">

# NextShell

**A lightweight, modern, pure-Rust SSH/Local terminal, SFTP file manager, online code editor, and agentless server monitor.**

Built with **Rust + Tauri v2 + React 19 + xterm.js + CodeMirror 6**

[![Release](https://img.shields.io/github/v/release/korty258/NextShell?style=flat-square&color=0ea5e9)](https://github.com/korty258/NextShell/releases/latest)
[![License: GPL v3](https://img.shields.io/badge/License-GPL--3.0--only-blue?style=flat-square)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-Pure%20Core-f97316?style=flat-square&logo=rust&logoColor=white)](Cargo.toml)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-24c8db?style=flat-square&logo=tauri&logoColor=white)](src-tauri/tauri.conf.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64-6366f1?style=flat-square)](https://github.com/korty258/NextShell/releases/latest)

**English** | [简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md) · [Release Guide](docs/RELEASE_NOTES_GUIDE.md)

</div>

---

## Why NextShell?

NextShell combines a complete daily-driver server operations workflow into a fast, memory-safe native desktop application—without Electron bloat or JVM memory overhead:

- **Ultra-lightweight footprint**: ~2.6 MB Lite installer (or ~42.9 MB Full installer with built-in domestic & global offline IP databases).
- **Pure-Rust core**: Async SSH2 (`russh`), multiplexed SFTP, Argon2id + AES-256-GCM credential vault, and binary IP database parsers all run natively in Rust.
- **Zero server-side agent**: Live CPU, memory, network, disk, and process telemetry streams over a multiplexed SSH exec channel using standard `/proc` probes.
- **Safe by default**: Symlink-safe (`lstat`) remote deletion, remote `mtime` conflict protection in the inline editor, atomic `.part` local downloads, and automatic rolling `.bak` vault recovery.

---

## Core Features

### Multi-Tab & Split-Pane Terminal
- **Local PTY (`portable-pty`)**: Auto-detects PowerShell 7, Windows PowerShell, CMD, Git Bash, WSL, Zsh, and Bash while preserving shell startup arguments.
- **Pure-Rust Async SSH2 (`russh`)**: Full IPv4 & IPv6 support, password & OpenSSH private key authentication (with native file picker and passphrase support), SHA-256 TOFU host key verification (`known_hosts`), KeepAlive, and dynamic PTY resizing.
- **Ergonomic UX**: Horizontal & vertical split panes, WebGL rendering, scrollback search (`Ctrl+Shift+F`), and a shared context menu for SSH and local terminals. Configure copy on select, quick paste, and multiline paste confirmation in **Settings → 终端行为 (Terminal behavior)**.

### Integrated SFTP File Manager & Online Code Editor
- **Multiplexed SFTP Channel**: Reuses the active SSH connection with zero extra handshake and automatic session recovery on transport errors.
- **Auto Directory Follow**: Automatically tracks terminal `cd` changes via chunk-buffered OSC 7 parsing and zero-config Linux `/proc` CWD probing.
- **Drag & drop and recursive transfers** support progress tracking, cancellation and retry. On a name conflict, choose skip, save as, protected overwrite, or cancel. Downloads use a temporary file and recheck the destination before replacing it.
- **Recovery copies** help protect remote files during overwrite. If a transfer reports a remaining backup or temporary file, check the reported paths before removing anything.
- **Unsaved changes** are checked before closing, reconnecting, reloading or exiting. A file edited while queued for batch saving needs confirmation again. Copy or save offline drafts before exiting because they live only in memory.
- **Safety-First File Actions**: Rich right-click menus, `chmod`, rename, create file/folder, one-click terminal `cd` sync, confirmation guard before deletion, and `lstat` symlink protection (unlinking symlinks without touching target directories).
- **Multi-Tab CodeMirror 6 Editor**: Double-click remote configs or scripts to edit with syntax highlighting (Shell, Nginx, Dockerfile, YAML, JSON, TOML, INI, Python, JS/TS, HTML/CSS, SQL, XML, Markdown), `Ctrl+S` direct save, remote `mtime` overwrite conflict detection, and dirty-tab close prompts.

### Agentless Real-Time Server Monitor
- Multiplexes a lightweight Linux `/proc` collector over the active SSH connection to visualize total/per-core CPU usage, Memory/Swap, Network RX/TX sparklines, Disk mounts, Load/Uptime, and Top processes.
- Respects per-session `enable_monitor` toggles and seamlessly falls back to local host telemetry (`sysinfo`) on local terminal tabs.

### Network Diagnostic Toolbox & Dual Offline IP Databases
- **TCPing**: Async TCP reachability probes with Min/Avg/Max latency and packet loss statistics.
- **ICMP Ping**: Silent, real-time dual-stream (`stdout` + `stderr`) ping with automatic child-process cleanup.
- **Concurrent Port Scanner**: Fast async port scanning with service detection and safety cap (up to 1,024 ports per scan).
- **DNS + Dual Offline IP Geolocation**: Supports **`.xdb` (`ip2region`)**, **`.mmdb` (DB-IP Lite / MaxMind GeoLite2 / IPinfo, IPv4 + IPv6 + ASN)**, and **`.dat` (QQWry)** simultaneously with in-memory caching, smart domestic/global result merging, and side-by-side comparison.
- **Smart Input Normalization**: Automatically cleans pasted URLs (`https://host:port/path`), `user@host`, and bracketed/bare IPv6 addresses.

### Encrypted Vault, Backup & Productivity
- **Zero-Cloud Local Vault**: Credentials encrypted at rest with **Argon2id + AES-256-GCM**, memory scrubbing (`zeroize`), strict Unix `0600` file permissions, optional Master Password lock, and automatic rolling `vault.json.bak` crash recovery.
- **Backup & Migration**: Portable password-encrypted `.nsbackup` export/import and one-click `~/.ssh/config` import.
- **Workflow Boosters**: Categorized Quick Commands with split-pane broadcast and global `Ctrl+Shift+P` Command Palette.

---

## Download & Release Editions

Download prebuilt Windows x64 binaries from the [GitHub Releases](https://github.com/korty258/NextShell/releases/latest) page:

| Edition | Artifact | Bundled IP Databases | Typical Size | Best For |
| --- | --- | --- | --- | --- |
| **Full Installer** *(Recommended)* | `NextShell_<ver>_x64-full-ipdb-setup.exe` | Domestic `ip2region.xdb` + Global `dbip-city-lite.mmdb` | ~42.9 MB | Out-of-the-box offline China + global IPv4/IPv6 geolocation |
| **Lite Installer** | `NextShell_<ver>_x64-lite-setup.exe` | None *(bring your own `.xdb`/`.mmdb`/`.dat` anytime)* | ~2.6 MB | Minimal download size & users with custom IP databases |
| **Portable** | `NextShell_<ver>_x64-portable.exe` | None *(single standalone `.exe`)* | ~7.5 MB | USB / zero-install environments |

> Every official release publishes **SHA-256 checksums** for all artifacts so you can verify file integrity before running.

**Switching editions on Windows**

Save your work, close NextShell, and back up any databases you added or replaced. Run the new installer directly in the existing folder. A previously released Full uninstaller can still delete files by name if you run it separately.

Lite includes no databases. It can still load files left in `ipdb` or selected in Settings. Full adds missing files only. During interactive Lite installation or uninstallation with the current installer, each verified release match gets a separate prompt. Choose **No** (default) to keep it. An identical download may be your own copy. Choosing **Yes** removes that file only.

Silent, passive and update modes keep existing databases. Retaining both original files takes about 130 MiB. Custom files stay in place. If a file is locked, linked or cannot be verified, check installation details and the folder before assuming any space was freed. If you chose removal and the file remains, close applications using it and verify your backup before retrying.

---

## Security & Privacy

- **100% Local & Offline**: NextShell never phones home, sends telemetry, or uploads credentials or IP lookup queries to third-party APIs.
- **Strong Cryptography**: Master key derivation uses **Argon2id**; secrets use **AES-256-GCM** with validated 96-bit random nonces and `zeroize` buffer wiping.
- **Host Key Protection**: Enforces SHA-256 TOFU (`known_hosts`) verification and alerts clearly if a remote host key changes.
- **Crash Resilience**: Vault writes use atomic swap + rolling `.bak` backup recovery; binary IPDB parsers enforce strict bounds checks without panicking on corrupted files.

---

## Architecture

```text
├── crates/
│   ├── nextshell-core/        # Shared domain models, errors, and IPC schemas
│   ├── nextshell-vault/       # Argon2id + AES-256-GCM vault, rolling backup, ~/.ssh/config import
│   ├── nextshell-terminal/    # Unified Local PTY (portable-pty) & SSH2 (russh) engine
│   ├── nextshell-sftp/        # Multiplexed SFTP (lstat delete, atomic download, mtime check, CWD probe)
│   ├── nextshell-monitor/     # Agentless Linux /proc delta parser & local sysinfo collector
│   └── nextshell-net/         # TCPing, dual-stream Ping, Port Scanner, cached XDB/QQWry/MMDB geo
├── docs/                      # Engineering guides & release notes specification
├── scripts/
│   └── download-ipdb.ps1      # Fetch ip2region.xdb & dbip-city-lite.mmdb for Full builds
├── src-tauri/                 # Tauri v2 desktop host, IPC commands & Lite/Full bundle configs
└── src/                       # React 19 + TypeScript + Tailwind CSS v4 + xterm.js + CodeMirror 6
```

---

## Keyboard Shortcuts

With smart copy enabled, `Ctrl+C` copies selected text and sends an interrupt when there is no selection. With quick paste enabled, `Ctrl+V` reads the Windows clipboard. The terminal also has `Ctrl+Shift+C` for copy and `Ctrl+Shift+V` for paste. By default, pasting text with a line break, including a trailing newline, asks for confirmation first.

Upgrades retain your saved right-click and copy-on-select settings. To switch from quick right-click paste, open **Settings → 终端行为 → 右键行为** and select **打开右键菜单** (Open context menu).

| Shortcut | Action |
| --- | --- |
| `Ctrl + Shift + P` | Open Command Palette (quick connect / quick commands / tools) |
| `Ctrl + Shift + F` | Search active terminal scrollback |
| `Ctrl + Shift + C` / `V` | Copy selection / Paste clipboard in terminal |
| `Ctrl + Shift + B` | Toggle left sidebar |
| `Ctrl + Shift + J` | Toggle bottom SFTP panel |
| `Ctrl + Shift + M` | Toggle right monitor panel |
| `Ctrl + S` / `Ctrl + F` | Save file / Search & replace in online code editor |

---

## Development & Building

### Prerequisites
- **Rust** (stable toolchain, MSVC on Windows)
- **Node.js** 20+ & npm
- **WebView2 Runtime** (pre-installed on Windows 10/11)

### Commands

```bash
# 1. Install frontend dependencies
npm ci

# 2. Run strict Rust lints & full workspace unit tests
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# 3. Run the frontend tests, type check and production build
npm test
npm run build

# 4. Launch desktop dev mode with HMR
npm run tauri dev

# 5. Build Windows Lite installer (no bundled IP databases)
npm run build:lite

# 6. Fetch and verify the pinned offline IP databases, then build Full
./scripts/download-ipdb.ps1
npm run build:full
```

To stage both installers, the portable executable, and checksums, use the Windows release script after downloading the pinned databases.

```powershell
pwsh -File scripts/build-windows-release.ps1 -OutDir target/release-candidates/v0.1.4 -Tag v0.1.4
```

---

## Documentation & Releases

- **Changelog**: [CHANGELOG.md](CHANGELOG.md) | [更新日志（中文）](CHANGELOG.zh-CN.md)
- [v0.1.4 release notes and SHA-256 verification](docs/releases/v0.1.4.md)
- [v0.1.3 release notes and SHA-256 verification](docs/releases/v0.1.3.md)
- **Release Notes Standard**: [docs/RELEASE_NOTES_GUIDE.md](docs/RELEASE_NOTES_GUIDE.md)
- **Release Template**: [.github/RELEASE_TEMPLATE.md](.github/RELEASE_TEMPLATE.md)

---

## Third-Party Data Attribution (Full Edition)

- Domestic IP geolocation data comes from **ip2region** (`ip2region.xdb`). The pinned upstream revision offers **Apache-2.0 or MIT**. [Upstream license](https://github.com/lionsoul2014/ip2region/blob/f1781b7f9b7a17c96246433d83804404f0a22120/LICENSE.md)
- Global IP Geolocation Data: **IP Geolocation by [DB-IP](https://db-ip.com)** (`dbip-city-lite.mmdb`), licensed under **Creative Commons Attribution 4.0 International (CC BY 4.0)**.

## License

NextShell is free and open-source software licensed under the **GNU General Public License v3.0 (`GPL-3.0-only`)**. See [LICENSE](LICENSE) for full terms.
