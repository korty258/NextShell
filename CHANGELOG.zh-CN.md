# 更新日志 (Changelog)

[English](CHANGELOG.md) | **简体中文**

本文件记录 **NextShell** 所有值得关注的变更内容。

本日志格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [语义化版本 2.0.0（SemVer）](https://semver.org/lang/zh-CN/)。

---

## [Unreleased]

### 计划中（v0.2.0）
- 凭证库可选集成系统密钥环（OS Keyring / Windows DPAPI）托管主密钥。
- 终端多行粘贴防误执行确认弹窗。
- 扩展 SSH/SFTP 集成测试和前端 Vitest 状态测试的覆盖范围。

---

## [0.1.3]

### 数据保护

- 交互升级到 Lite 或使用 v0.1.3 卸载器时，默认保留已核验的原装库，用户可逐个确认移除。
- Full 补齐缺失的 IP 库并保留已有文件。原地升级跳过旧 Full 卸载器。静默、被动和更新模式保留现有数据库。

### 问题修复

- 编辑保护和传输冲突弹窗将焦点及快捷键限制在当前弹窗，并在关闭前阻止新的后台拖放上传。
- 主程序或卸载器写入失败时，安装会在处理数据库之前停止。

## [0.1.2] - 2026-12-22

### 数据保护
- SFTP 新建文件遇到同名对象时拒绝创建，保留原文件内容。
- 上传冲突时可选择跳过、另存为、受保护覆盖或取消。覆盖前核验目标和恢复副本，无法确认恢复安全时停止操作并提示备份路径，供手动核查。
- 下载先写临时文件，替换前重新核对本地目标。替换失败时保留原件。

### 问题修复
- 批量保存时跳过排队期间被修改或重新打开的文件，保留已成功保存的结果，待用户重新确认变更后继续。
- 迟到的保存与重载响应不会覆盖更新的输入或污染重开的文件。断线后可继续访问未保存的内存草稿，退出应用后草稿不保留。

### 兼容性与验证
- 上传新文件时为暂存文件申请受限权限（`0600`）。若需多人访问，请核对最终权限。服务端无法提供所需校验信息时可能拒绝覆盖。
- 仍有 7 项 Windows 桌面实机检查待完成，涉及窗口关闭与退出提示、离线草稿、批量保存期间的编辑和同名会话间的传输冲突。

---

## [0.1.1] - 2026-12-13

聚焦**数据安全、防崩溃、并发稳定性与交互边界打磨**的全面健壮性加固版本。

### 安全与数据保护（Security & Safety）
- **SFTP 符号链接安全删除**：删除远端路径前改用 `symlink_metadata`（`lstat`）判定，删除指向目录的符号链接时仅移除链接本身，杜绝误删目标目录内容（`crates/nextshell-sftp`）。
- **二进制与密文解析防越界崩溃**：
  - `nextshell-vault` 解密前强制校验 AES-256-GCM Nonce 长度为 12 字节。
  - `ip2region`（`.xdb`）与 `QQWry`（`.dat`）解析器全面替换为显式越界检查、`checked_add` 与重定向深度上限，遇到损坏或畸形文件安全报错而不 Panic（`crates/nextshell-net`）。
- **凭证库自动滚动备份恢复**：每次写入 `vault.json` 前自动保留上一份完好的 `vault.json.bak`（Unix 下强制 `0600` 权限）；若主文件因异常断电损坏，启动时自动归档损坏副本并无感回退恢复（`crates/nextshell-vault`）。
- **传输原子落盘与中断清理**：SFTP 本地下载统一写入 `.nextshell.part` 临时文件，完成后原子重命名；取消或出错时自动清理本地/远端半成品文件（`crates/nextshell-sftp`）。

### 问题修复（Fixed）
- **监控任务零泄漏与单会话开关生效**：后端 `start_monitor` 自动清理全部旧监控任务；前端引入 `monitorEpoch` 代际校验，并严格遵守单 SSH 会话的 `enable_monitor` 开关（`src-tauri`、`src/store/useAppStore.ts`）。
- **终端早期输出零丢失**：在本地/SSH 终端等待 `tab_id` 返回期间缓冲早期 `TerminalEvent`，待标签就绪后按序完整回放（`src/store/useAppStore.ts`）。
- **SFTP 会话精准重连**：区分协议层 `Status` 错误（如路径不存在/无权限）与底层传输断链，仅在传输层异常时失效会话缓存并透明重建，覆盖全部 SFTP 操作（`crates/nextshell-sftp`）。
- **Ping 双流并发读取与子进程回收**：同时并发读取 `stdout` 与 `stderr` 并启用 `kill_on_drop(true)`，消除错误输出丢失、管道死锁与残留进程风险（`crates/nextshell-net`）。
- **SFTP 目录切换防乱序与拖放边界判定**：引入请求序号丢弃过期目录响应；拖放上传增加 SFTP 面板坐标边界判断，避免拖入终端区域误触发上传（`src/components/Sftp/SftpPanel.tsx`）。
- **跨分片 OSC 7 路径追踪**：为每个标签维护有界转义序列残片缓冲，确保跨 TCP/PTY 分片截断的 OSC 7 序列仍可准确解析（`src/lib/osc7.ts`）。
- **终端与弹窗边界问题修复**：
  - 保留并透传本地终端检测到的 Shell 启动参数（`shell_args`），重连时亦完整保留（`crates/nextshell-terminal`、`src-tauri`）。
  - 修改字体大小或行高偏好后自动将最新行列数同步至后端 PTY（`src/components/Terminal/TerminalPane.tsx`）。
  - 分屏模式下切换主标签时自动交换副标签，防止双屏挂载同一 `tabId`（`src/store/useAppStore.ts`）。
  - 会话配置弹窗补充端口（`1–65535`）与 KeepAlive（`0–3600`）合法性校验及保存异常 Toast 提示（`src/components/Modals/SessionModal.tsx`）。

### 优化与改进（Changed & Improved）
- **在线代码编辑器防覆盖与防丢改**：保存前校验远端 `mtime`，检测到外部修改时弹出冲突横幅（支持「强制覆盖保存」或「重新加载远端版本」）；关闭未保存标签时增加确认提示；保存后保持光标与滚动位置不重置；关闭 SSH 标签时自动清理关联编辑页（`src/components/Editor/CodeEditorModal.tsx`）。
- **IPv6 与目标地址规范化**：SSH 连接、TCPing、端口扫描与 DNS 查询全面支持裸 IPv6 及 `[IPv6]` 格式化；自动清洗粘贴的 `http(s)://`、`user@`、路径与 `:port` 后缀；端口扫描限制单次上限 1,024 端口（`crates/nextshell-terminal`、`crates/nextshell-net`）。
- **离线 IP 库内存缓存与异步隔离**：基于文件大小与修改时间常驻内存缓存 `.xdb` / `.dat` / `.mmdb`，查询移入 `tokio::task::spawn_blocking` 避免阻塞异步运行时；SFTP 本地目录递归扫描同样移入 `spawn_blocking` 并跳过符号链接防止循环（`crates/nextshell-net`、`crates/nextshell-sftp`）。

---

## [0.1.0] - 2026-12-13

**NextShell** 首个开源公开版本，采用 **GPL-3.0-only** 协议发布。

### 新增功能（Added）
- **多标签与分屏终端**：支持本地 PTY（`portable-pty`）自动检测与纯 Rust 异步 SSH2（`russh`），支持密码/私钥认证、SHA-256 TOFU `known_hosts`、WebGL 渲染、终端搜索（`Ctrl+Shift+F`）以及跟随系统深浅色切换（11 套内置主题）。
- **一体化 SFTP 与在线代码编辑器**：复用 SSH 通道的 SFTP 文件管理、右键菜单、拖放上传与传输管理器（递归上传/下载、取消、重试）、OSC 7 + Linux `/proc` 自动目录跟随，以及多标签 CodeMirror 6 在线编辑器。
- **无 Agent 实时服务器监控**：复用 SSH 通道采集 Linux `/proc` 实时资源指标（总/分核 CPU、内存/Swap、网卡速率曲线、磁盘挂载、负载/运行时间、Top 进程），本地标签自动回退至本机 `sysinfo` 监控。
- **网络诊断工具箱**：支持异步 TCPing、静默流式 ICMP Ping、高并发端口扫描，以及同时支持 `ip2region.xdb`、`QQWry .dat` 与 `MMDB`（DB-IP Lite / GeoLite2 / IPinfo）的国内外双离线 IP 归属地查询。
- **加密凭证库与提效工具**：Argon2id + AES-256-GCM 本地加密凭证库、可选主密码锁、加密 `.nsbackup` 备份恢复、`~/.ssh/config` 一键导入、快捷指令（支持分屏广播）与 `Ctrl+Shift+P` 全局命令面板。
- **Windows 双版本打包体系**：提供极简版安装包（~2.6 MB）、单文件便携版（~7.5 MB）以及内置 `ip2region.xdb` + `dbip-city-lite.mmdb` 的完整版安装包（~42.9 MB）。

---

[Unreleased]: https://github.com/korty258/NextShell/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/korty258/NextShell/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/korty258/NextShell/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/korty258/NextShell/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/korty258/NextShell/releases/tag/v0.1.0
