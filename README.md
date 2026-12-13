# NextShell

> A lightweight, modern, pure-Rust SSH/Local terminal, SFTP file manager, online code editor, and agentless server monitor built with **Rust + Tauri v2 + React + xterm.js**.

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

NextShell packs a complete daily-driver server operations workflow into a fast, memory-safe native desktop app—available in both a **~2.6 MB Lite edition** and a **Full edition** with built-in domestic & global offline IP geolocation databases.

---

## Core Features

- **Multi-Tab & Split-Pane Terminal**
  - **Local PTY** (`portable-pty`): auto-detects PowerShell 7, Windows PowerShell, CMD, Git Bash, WSL, Zsh, and Bash.
  - **Pure-Rust Async SSH2** (`russh`): password & OpenSSH private key (+ native file picker & passphrase) authentication, SHA-256 TOFU host key verification (`known_hosts`), KeepAlive, dynamic PTY resizing, and multiplexed channels.
  - Horizontal & vertical split panes, WebGL rendering, in-terminal search (`Ctrl+Shift+F`), copy-on-select, right-click paste, and system Light/Dark theme auto-sync (11 built-in terminal palettes).
- **Integrated SFTP File Manager & Online Code Editor**
  - Reuses the active SSH connection over a multiplexed SFTP subsystem channel (zero extra handshake).
  - **Auto Directory Follow**: automatically tracks terminal `cd` via OSC 7 + zero-config Linux `/proc` CWD probing.
  - **Drag & Drop + Transfer Manager**: upload/download single files or recursive directories with real-time progress, speed, cancellation, and retry.
  - **Context Menu & Safety**: rich right-click menus for files, directories, and empty space, `chmod`, rename, create file/folder, terminal `cd` sync, and confirmation guard before remote deletion.
  - **Multi-Tab CodeMirror 6 Editor**: double-click remote config/code files to edit with syntax highlighting (Shell, Nginx, Dockerfile, YAML, JSON, TOML, INI, Python, JS/TS, HTML/CSS, SQL, XML, Markdown) and `Ctrl+S` direct save back over SFTP.
- **Agentless Real-Time Server Monitor**
  - Zero server-side installation: multiplexes a lightweight `/proc` probe over the existing SSH session to visualize CPU total/per-core load, Memory/Swap, Network RX/TX sparklines, Disk mounts, Load/Uptime, and Top processes.
  - Seamlessly falls back to local host telemetry (`sysinfo`) on local terminal tabs.
- **Network Diagnostic Toolbox (Dual Offline IP Databases)**
  - Async **TCPing** (with Min/Avg/Max/Loss stats), silent real-time streaming **ICMP Ping**, concurrent **Port Scanner**, and **DNS + Dual Offline IP Geolocation** supporting **`.xdb` (ip2region)**, **`.mmdb` (DB-IP Lite / MaxMind GeoLite2 / IPinfo, IPv4 + IPv6 + ASN)**, and **`.dat` (QQWry)** simultaneously.
  - Smart routing merges domestic precision (China provinces & ISPs) with global IPv4/IPv6 coverage and displays side-by-side comparison.
- **Encrypted Vault, Backup & Productivity**
  - Credentials encrypted at rest with **Argon2id + AES-256-GCM** (`zeroize` memory scrubbing, `0600` file permissions on Unix) and optional Master Password lock.
  - Portable encrypted `.nsbackup` export/import, one-click `~/.ssh/config` importer, Quick Commands with split-pane broadcast, and global `Ctrl+Shift+P` Command Palette.

---

## Release Editions

NextShell publishes two Windows installer editions:

| Edition | Bundled IP Databases | Typical Size | Best For |
| --- | --- | --- | --- |
| **Lite** (`*-lite-setup.exe`) | None (you can still select local `.xdb`/`.mmdb`/`.dat` files anytime) | ~2.6 MB | Minimal download size & users managing their own IP databases |
| **Full** (`*-full-ipdb-setup.exe`) | Domestic `ip2region.xdb` (Apache-2.0) + Global `dbip-city-lite.mmdb` (CC BY 4.0) | ~65 MB | Out-of-the-box offline domestic + global IPv4/IPv6 geolocation |

---

## Architecture

```text
├── crates/
│   ├── nextshell-core/        # Shared domain models, errors, and IPC schemas
│   ├── nextshell-vault/       # Argon2id + AES-256-GCM vault, backup/restore, ~/.ssh/config parser
│   ├── nextshell-terminal/    # Unified Local PTY (portable-pty) & SSH2 (russh) engine
│   ├── nextshell-sftp/        # Multiplexed SFTP engine (recursive transfer, cancellation, CWD probe)
│   ├── nextshell-monitor/     # Agentless Linux /proc delta parser & local sysinfo collector
│   └── nextshell-net/         # TCPing, streaming Ping, Port Scanner, QQWry/XDB/MMDB IP geo
├── scripts/
│   └── download-ipdb.ps1      # Fetch ip2region.xdb & dbip-city-lite.mmdb for Full builds
├── src-tauri/                 # Tauri v2 desktop host, IPC commands & Lite/Full bundle configs
└── src/                       # React 19 + TypeScript + Tailwind CSS v4 + xterm.js + CodeMirror 6
```

---

## Keyboard Shortcuts

All global shortcuts use `Ctrl+Shift+*` so bare `Ctrl+A..Z` keys (`Ctrl+C`, `Ctrl+B` in tmux, `Ctrl+K`/`Ctrl+R` in bash) pass untouched to your shell.

| Shortcut | Action |
| --- | --- |
| `Ctrl + Shift + P` | Open Command Palette (quick connect / quick commands / tools) |
| `Ctrl + Shift + F` | Search active terminal scrollback |
| `Ctrl + S` | Save current file in online code editor |
| `Ctrl + Shift + B` | Toggle left sidebar |
| `Ctrl + Shift + J` | Toggle bottom SFTP panel |
| `Ctrl + Shift + M` | Toggle right monitor panel |

---

## Development & Building

```bash
# Install frontend dependencies
npm install

# Run all Rust unit tests & strict clippy lint
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# Start desktop dev mode with HMR
npm run tauri dev

# Build Lite installer (no bundled IP databases)
npm run build:lite

# Download domestic + global IP databases and build Full installer
./scripts/download-ipdb.ps1
npm run build:full
```

---

## Third-Party Data Attribution (Full Edition)

- Domestic IP Geolocation Data: **[ip2region](https://github.com/lionsoul2014/ip2region)** (`ip2region.xdb`), licensed under **Apache License 2.0**.
- Global IP Geolocation Data: **IP Geolocation by [DB-IP](https://db-ip.com)** (`dbip-city-lite.mmdb`), licensed under **Creative Commons Attribution 4.0 International (CC BY 4.0)**.

## License

NextShell is free software licensed under the **GNU General Public License v3.0 (GPL-3.0-only)** — see [LICENSE](LICENSE) for full terms.
