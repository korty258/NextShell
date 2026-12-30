# Changelog

**English** | [简体中文](CHANGELOG.zh-CN.md)

All notable changes to **NextShell** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Planned (v0.2.0)
- OS Keyring / Windows DPAPI master key protection option for Vault.
- Expand automated SSH/SFTP integration coverage and Vitest store tests.

---

## [0.1.4]

- SSH and local terminals share a right-click menu. Choose the menu or quick paste, and configure copy on select, in the new Terminal behavior page.
- With smart copy enabled, `Ctrl+C` copies a selection or interrupts the terminal when no text is selected. With quick paste enabled, `Ctrl+V` reads the Windows clipboard. The terminal also supports `Ctrl+Shift+C` for copy and `Ctrl+Shift+V` for paste.
- Multiline paste, including a trailing line break, previews the text for confirmation by default. Pending paste is tied to the originating session, and repeated input is guarded during clipboard reads and confirmation.
- Upgrades retain saved right-click and copy-on-select preferences. To switch to the menu, select **打开右键菜单** in **Settings → 终端行为 → 右键行为**. [Bilingual release notes](docs/releases/v0.1.4.md)

## [0.1.3]

### Data protection

- During interactive Lite upgrades and v0.1.3 uninstalls, verified release databases are kept by default. Users can explicitly remove one matching file at a time.
- Full fills in missing IP databases and keeps existing copies. In-place upgrades avoid running the old Full uninstaller. Silent, passive, and update modes keep existing databases.

### Fixed

- Editing and transfer-conflict dialogs keep keyboard focus and shortcuts in the active dialog and block new background drag-and-drop uploads until the dialog closes.
- The installer stops when it cannot write the application or uninstaller, before processing databases.

## [0.1.2] - 2026-12-22

### Data protection
- Creating a remote file now refuses an existing name without truncating its contents.
- Upload conflicts offer skip, save as, protected overwrite, or cancel. NextShell checks the target and a recovery copy before overwriting it. If it cannot confirm that restoring is safe, it stops and reports the backup path for manual review.
- Downloads use a temporary file and recheck the local destination before replacing it. A failed replacement preserves the original.

### Fixed
- Batch saves skip files edited or reopened while waiting in the queue. Earlier successful saves are kept. Confirm the changed files again to continue.
- Late save and reload responses no longer replace newer edits or update a reopened file. Unsaved drafts remain available in memory after a disconnect and are lost on exit.

### Compatibility and verification
- New uploads request restricted permissions (`0600`) for the staging file. Check the final permissions if other users need access. A server that cannot provide the required verification may block an overwrite.
- Seven Windows desktop checks remain pending, covering window close and exit prompts, offline drafts, edits during batch saves, and conflicts across sessions with the same name.

---

## [0.1.1] - 2026-12-13

Robustness, data safety, and concurrency hardening release across the Rust backend and React frontend.

### Security & Safety
- **Symlink-safe SFTP deletion**: Switched remote delete inspection to `symlink_metadata` (`lstat`) so deleting a symlink that points to a directory unlinks only the symlink instead of recursively deleting target directory contents (`crates/nextshell-sftp`).
- **Crash-proof binary & cipher parsing**:
  - Validated 12-byte AES-256-GCM nonce length before slicing in `nextshell-vault`.
  - Replaced unchecked slice indexing in `ip2region` (`.xdb`) and `QQWry` (`.dat`) parsers with strict bounds checks, `checked_add`, and redirect-depth caps (`crates/nextshell-net`).
- **Automatic rolling vault backup**: `vault.json` writes now retain a rolling `vault.json.bak` snapshot (with owner-only permissions on Unix) and automatically archive/recover from corruption on startup (`crates/nextshell-vault`).
- **Atomic downloads & partial transfer cleanup**: Local SFTP downloads write to `.nextshell.part` and atomically rename on completion; cancelled or failed transfers automatically clean up partial local/remote files (`crates/nextshell-sftp`).

### Fixed
- **Monitor task leak & session toggle**: Backend `start_monitor` now terminates all prior active monitor loops; frontend adds `monitorEpoch` generation guards and respects each SSH session's `enable_monitor` setting (`src-tauri`, `src/store/useAppStore.ts`).
- **Early terminal output loss**: Buffered early `TerminalEvent` messages while awaiting `tab_id` resolution and replayed them in order once initialized (`src/store/useAppStore.ts`).
- **SFTP session invalidation precision**: Distinguished protocol-level `Status` errors (e.g., `NoSuchFile`, `PermissionDenied`) from transport failures so healthy SFTP sessions are preserved while broken channels invalidate and reopen transparently across all operations (`crates/nextshell-sftp`).
- **Ping dual-stream capture & cleanup**: Concurrently drained both `stdout` and `stderr` pipes and enabled `kill_on_drop(true)` to avoid deadlocks and zombie `ping` processes (`crates/nextshell-net`).
- **SFTP directory race & drag-drop bounds**: Added request sequence counters to discard stale directory listings and restricted drag-and-drop uploads to drops landing inside the SFTP panel bounds (`src/components/Sftp/SftpPanel.tsx`).
- **Cross-chunk OSC 7 tracking**: Added bounded per-tab partial escape buffering so OSC 7 CWD sequences split across TCP/PTY chunks still parse reliably (`src/lib/osc7.ts`).
- **Terminal & modal edge cases**:
  - Preserved detected local shell startup arguments (`shell_args`) across creation and reconnect (`crates/nextshell-terminal`, `src-tauri`).
  - Synced backend PTY dimensions after font size / line-height preference changes (`src/components/Terminal/TerminalPane.tsx`).
  - Prevented split-pane duplicate tab mounts when switching primary tabs (`src/store/useAppStore.ts`).
  - Added port (`1–65535`) / keepalive (`0–3600`) validation and error toast handling in `SessionModal`.

### Changed & Improved
- **Online code editor conflict & dirty guards**: Added remote `mtime` pre-save conflict detection (with **Force Overwrite** / **Reload Remote** banner), dirty-tab close confirmation, cursor/scroll preservation on `Ctrl+S`, and automatic editor tab cleanup when closing the parent SSH tab (`src/components/Editor/CodeEditorModal.tsx`).
- **IPv6 & input normalization**: Added full IPv6 bracket formatting for SSH, TCPing, Port Scanner, and DNS lookups; automatically strips pasted `http(s)://`, `user@`, paths, and `:port` suffixes; capped port scans at 1,024 ports per run (`crates/nextshell-terminal`, `crates/nextshell-net`).
- **In-memory IPDB cache & non-blocking queries**: Cached loaded `.xdb`, `.dat`, and `.mmdb` databases by file size + mtime and moved lookups onto `tokio::task::spawn_blocking`; moved recursive local folder scans for SFTP upload into `spawn_blocking` while skipping symlinks (`crates/nextshell-net`, `crates/nextshell-sftp`).

---

## [0.1.0] - 2026-12-13

Initial public open-source release of **NextShell** under **GPL-3.0-only**.

### Added
- **Multi-Tab & Split-Pane Terminal**: Local PTY (`portable-pty`) auto-detection and pure-Rust async SSH2 (`russh`) with password/private-key auth, SHA-256 TOFU `known_hosts`, WebGL rendering, search (`Ctrl+Shift+F`), and system Light/Dark theme sync (11 terminal themes).
- **Integrated SFTP & Online Code Editor**: Multiplexed SFTP file browser with right-click menus, drag-and-drop transfer manager (recursive upload/download, cancel, retry), OSC 7 + Linux `/proc` auto directory follow, and multi-tab CodeMirror 6 inline editor.
- **Agentless Server Monitor**: Multiplexed Linux `/proc` telemetry (CPU total/per-core, Memory/Swap, Network RX/TX sparklines, Disk mounts, Load/Uptime, Top processes) with local `sysinfo` fallback.
- **Network Diagnostic Toolbox**: Async TCPing, silent streaming ICMP Ping, concurrent Port Scanner, and DNS + Dual Offline IP Geolocation supporting `ip2region.xdb`, `QQWry .dat`, and `MMDB` (DB-IP Lite / GeoLite2 / IPinfo).
- **Encrypted Vault & Productivity**: Argon2id + AES-256-GCM local vault, optional Master Password lock, encrypted `.nsbackup` export/import, `~/.ssh/config` importer, Quick Commands with split-pane broadcast, and `Ctrl+Shift+P` Command Palette.
- **Dual Windows Release Packaging**: Lite installer (~2.6 MB), Portable standalone `.exe` (~7.5 MB), and Full installer (~42.9 MB) bundling `ip2region.xdb` + `dbip-city-lite.mmdb`.

---

[Unreleased]: https://github.com/korty258/NextShell/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/korty258/NextShell/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/korty258/NextShell/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/korty258/NextShell/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/korty258/NextShell/releases/tag/v0.1.0
