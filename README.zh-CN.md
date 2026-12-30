<div align="center">

# NextShell

**轻量、现代、纯 Rust 驱动的新一代 SSH/本地终端、一体化 SFTP 文件管理、在线代码编辑器与无 Agent 服务器监控工具。**

基于 **Rust + Tauri v2 + React 19 + xterm.js + CodeMirror 6** 构建

[![Release](https://img.shields.io/github/v/release/korty258/NextShell?style=flat-square&color=0ea5e9)](https://github.com/korty258/NextShell/releases/latest)
[![License: GPL v3](https://img.shields.io/badge/License-GPL--3.0--only-blue?style=flat-square)](LICENSE)
[![Rust](https://img.shields.io/badge/Rust-Pure%20Core-f97316?style=flat-square&logo=rust&logoColor=white)](Cargo.toml)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-24c8db?style=flat-square&logo=tauri&logoColor=white)](src-tauri/tauri.conf.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20x64-6366f1?style=flat-square)](https://github.com/korty258/NextShell/releases/latest)

[English](README.md) | **简体中文** · [更新日志](CHANGELOG.zh-CN.md) · [发版说明规范](docs/RELEASE_NOTES_GUIDE.md)

</div>

---

## 为什么选择 NextShell？

NextShell 将高频服务器运维工作流集成到一个原生、高速、内存安全的桌面客户端中，彻底告别 Electron 体积膨胀与 JVM 内存占用：

- **极致轻量**：Lite 精简版安装包仅约 **2.6 MB**；内置国内外双离线 IP 库的 Full 完整版安装包仅约 **42.9 MB**。
- **纯 Rust 核心引擎**：异步 SSH2（`russh`）、多路复用 SFTP、Argon2id + AES-256-GCM 凭证库及二进制 IP 库解析器均由 Rust 原生实现。
- **零侵入无 Agent 监控**：无需在远端安装任何守护进程，直接复用当前 SSH 会话通过轻量 `/proc` 探针实时采集主机状态。
- **默认安全与防误操作**：删除远端路径自动采用 `lstat` 防符号链接误删目标目录、在线编辑保存前校验远端 `mtime` 冲突、下载采用 `.part` 原子落盘、凭证库支持 `.bak` 自动滚动备份恢复。

---

## 核心功能

### 多标签与分屏终端
- **本地 PTY（`portable-pty`）**：自动识别 PowerShell 7、Windows PowerShell、CMD、Git Bash、WSL、Zsh、Bash，并完整保留 Shell 启动参数。
- **纯 Rust 异步 SSH2（`russh`）**：完整支持 IPv4 / IPv6、密码与 OpenSSH 私钥认证（支持原生文件选择器与私钥口令）、SHA-256 TOFU 主机指纹校验（`known_hosts`）、KeepAlive 心跳与动态窗口尺寸同步。
- **终端交互**支持水平和垂直分屏、WebGL 加速、历史搜索（`Ctrl+Shift+F`）以及 SSH 与本地终端共用的右键菜单。在 **设置 → 终端行为** 可调整选中即复制、快速粘贴和多行粘贴确认。

### 一体化 SFTP 文件管理与在线代码编辑
- **多路复用 SFTP 通道**：直接复用当前 SSH 连接（零额外握手），遇到传输层断链自动透明重连。
- **自动目录跟随**：结合跨分片 OSC 7 解析与零配置 Linux `/proc` 工作目录探测，终端 `cd` 时 SFTP 目录自动同步。
- **拖放与递归传输**支持进度查看、取消和重试。遇到同名冲突可选择跳过、另存为、受保护覆盖或取消。下载先写临时文件，替换前重新核对本地目标。
- **恢复副本**用于保护覆盖前的远端内容。若任务提示有残留备份或临时文件，请先核对提示的路径及内容，再决定是否清理。
- **未保存内容保护**会在关闭、重连、重载和退出前检查修改。排队待保存的文件若有新输入，需要重新确认。离线草稿只保留在内存中，请在退出前复制或保存。
- **安全的文件操作**：提供完整的文件/目录/空白处右键菜单、权限修改（`chmod`）、重命名、新建文件/目录、一键在终端 `cd`、删除二次确认以及 `lstat` 符号链接安全删除保护。
- **多标签 CodeMirror 6 在线编辑器**：双击远端配置文件或脚本即可编辑，内置 13+ 种语言语法高亮（Shell、Nginx、Dockerfile、YAML、JSON、TOML、INI、Python、JS/TS、HTML/CSS、SQL、XML、Markdown），支持 `Ctrl+S` 直存、`mtime` 远端修改冲突预警以及未保存关闭确认。

### 无 Agent 实时服务器监控
- 复用现有 SSH 连接采集 Linux `/proc` 增量数据，实时呈现 CPU 总负载与分核占用、内存/Swap、网卡 RX/TX 速率曲线、磁盘挂载占用、系统负载/运行时间以及 Top 进程列表。
- 严格遵循单会话「启用监控」配置；切换至本地终端标签时自动展示本机实时资源状态（`sysinfo`）。

### 网络诊断工具箱与双离线 IP 库
- **TCPing**：异步 TCP 端口连通性测试，实时统计最小/平均/最大延迟与丢包率。
- **ICMP Ping**：无黑框弹窗，并发双流（`stdout` + `stderr`）实时回显，退出自动清理子进程。
- **高并发端口扫描**：异步扫描常用/自定义端口并识别常见服务，内置单次上限 1,024 端口保护。
- **DNS 与国内外双离线 IP 归属地**：同时支持 **`.xdb`（ip2region）**、**`.mmdb`（DB-IP Lite / MaxMind GeoLite2 / IPinfo，支持 IPv4 + IPv6 + ASN）** 与 **`.dat`（纯真 QQWry）**；内置基于文件时间戳的内存缓存与异步线程池查询，智能融合国内精度与全球覆盖并支持双库结果并排对比。
- **智能目标规范化**：粘贴 `https://host:port/path`、`user@host` 或 `[IPv6]:port` 时自动提取纯净主机/IP。

### 加密凭证库、备份与效率工具
- **本地离线加密存储**：采用 **Argon2id + AES-256-GCM** 加密保存密码与私钥口令，支持内存敏感数据擦除（`zeroize`）、Unix `0600` 权限、可选主密码锁以及 `vault.json.bak` 自动滚动恢复。
- **备份与迁移**：支持独立加密的 `.nsbackup` 备份导出/导入，以及一键导入本机 `~/.ssh/config`。
- **运维提效**：分类快捷指令库（支持分屏同步广播发送）与全局命令面板（`Ctrl+Shift+P`）。

---

## 下载与发行版本说明

请前往 [GitHub Releases](https://github.com/korty258/NextShell/releases/latest) 下载 Windows x64 预编译版本：

| 版本 | 安装包文件名 | 内置离线 IP 库 | 典型体积 | 适用场景 |
| --- | --- | --- | --- | --- |
| **完整版安装程序** *（推荐）* | `NextShell_<ver>_x64-full-ipdb-setup.exe` | 国内 `ip2region.xdb` + 全球 `dbip-city-lite.mmdb` | ~42.9 MB | 开箱即用，完全离线精准查询国内外 IPv4/IPv6 归属地 |
| **极简版安装程序** | `NextShell_<ver>_x64-lite-setup.exe` | 无 *（后续可在设置中随时指定本地 `.xdb`/`.mmdb`/`.dat`）* | ~2.6 MB | 追求极致体积或已有自维护离线 IP 库的用户 |
| **绿色便携版** | `NextShell_<ver>_x64-portable.exe` | 无 *（单文件免安装 `.exe`）* | ~7.5 MB | 随身 U 盘 / 临时免安装运行 |

> 每次正式发版均附带全部产物的 **SHA-256 校验值**，便于下载后核验文件完整性。

**在 Windows 上切换版本**

请先保存工作、退出 NextShell，并备份自行添加或替换的库，然后用新版安装包直接在原目录升级。单独运行已经发布的旧版 Full 卸载器时，它仍可能按文件名删除自备库。

Lite 不附带数据库，仍可能加载安装目录 `ipdb` 中保留的库或设置中指定的文件。Full 只补齐缺失的库。交互安装 Lite 或使用新版卸载器时，程序会对内容与已核验发行包一致的库逐个询问。默认选“否”保留。自行下载的库也可能与发行包完全相同，选“是”只会移除当前所示文件。

静默、被动和更新模式均保留现有库。保留两份原装库约占 130 MiB。自备异内容文件原样保留。遇到占用、链接或无法核验的文件时，请查看安装详情和实际目录。若选择移除后文件仍在，请先关闭占用程序并确认备份，再重试。

---

## 安全与隐私设计

- **100% 本地离线运行**：无任何后台遥测、无云端上报，凭证与 IP 查询请求均在本地完成。
- **高强度密码学保护**：Argon2id 密钥派生 + AES-256-GCM 认证加密（严格校验 12 字节随机 Nonce）+ `zeroize` 内存擦除。
- **SSH 主机指纹校验**：默认执行 SHA-256 TOFU（`known_hosts`）信任校验，远端指纹变更时立即弹窗告警。
- **异常自愈与防崩溃**：凭证库采用原子替换 + 滚动 `.bak` 备份；离线 IP 库二进制解析器具备完整越界与循环重定向防护，遇到损坏文件不崩溃。

---

## 项目架构

```text
├── crates/
│   ├── nextshell-core/        # 共享领域模型、错误类型与 IPC 协议定义
│   ├── nextshell-vault/       # Argon2id + AES-256-GCM 凭证库、滚动备份、~/.ssh/config 导入
│   ├── nextshell-terminal/    # 统一本地 PTY（portable-pty）与 SSH2（russh）引擎
│   ├── nextshell-sftp/        # 多路复用 SFTP（lstat 删除、原子下载、mtime 冲突检查、CWD 探测）
│   ├── nextshell-monitor/     # 无 Agent Linux /proc 增量解析与本机 sysinfo 采集器
│   └── nextshell-net/         # TCPing、双流 Ping、端口扫描、带缓存的 XDB/QQWry/MMDB 引擎
├── docs/                      # 工程规范与发版说明指南
├── scripts/
│   └── download-ipdb.ps1      # 下载 Full 版所需的 ip2region.xdb 与 dbip-city-lite.mmdb
├── src-tauri/                 # Tauri v2 桌面宿主、IPC 命令与 Lite/Full 打包配置
└── src/                       # React 19 + TypeScript + Tailwind CSS v4 + xterm.js + CodeMirror 6
```

---

## 快捷键一览

开启智能复制时，`Ctrl+C` 有选区就复制，无选区就向终端发送中断。开启快速粘贴时，`Ctrl+V` 读取 Windows 剪贴板。终端还提供 `Ctrl+Shift+C` 复制和 `Ctrl+Shift+V` 粘贴。包含换行的粘贴默认先确认，仅末尾有换行也会提示。

升级保留已保存的右键行为和选中即复制偏好。若原先使用右键快速粘贴，可在 **设置 → 终端行为 → 右键行为** 中选择 **打开右键菜单**。

| 快捷键 | 功能说明 |
| --- | --- |
| `Ctrl + Shift + P` | 打开全局命令面板（快速连接 / 快捷指令 / 工具入口） |
| `Ctrl + Shift + F` | 搜索当前终端滚动输出 |
| `Ctrl + Shift + C` / `V` | 终端复制选中内容 / 粘贴剪贴板 |
| `Ctrl + Shift + B` | 展开 / 收起左侧会话边栏 |
| `Ctrl + Shift + J` | 展开 / 收起底部 SFTP 文件面板 |
| `Ctrl + Shift + M` | 展开 / 收起右侧实时监控面板 |
| `Ctrl + S` / `Ctrl + F` | 在线代码编辑器保存 / 搜索替换 |

---

## 本地开发与构建

### 环境依赖
- **Rust**（Stable 工具链，Windows 下需 MSVC Build Tools）
- **Node.js** 20+ 与 npm
- **WebView2 Runtime**（Windows 10/11 默认内置）

### 常用命令

```bash
# 1. 安装前端依赖
npm ci

# 2. 执行严格 Rust 静态检查与全工作区单元测试
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

# 3. 执行前端测试、类型检查与生产构建
npm test
npm run build

# 4. 启动桌面端热重载开发模式
npm run tauri dev

# 5. 构建 Windows Lite 极简安装包（不含 IP 库）
npm run build:lite

# 6. 下载及校验固定版本的离线 IP 库，再构建 Windows Full 安装包
./scripts/download-ipdb.ps1
npm run build:full
```

下载并核验固定的数据库后，可使用 Windows 发行脚本把两份安装包、便携版和校验清单放入独立目录。

```powershell
pwsh -File scripts/build-windows-release.ps1 -OutDir target/release-candidates/v0.1.4 -Tag v0.1.4
```

---

## 相关文档与发版规范

- **更新日志**：[CHANGELOG.zh-CN.md](CHANGELOG.zh-CN.md) | [English Changelog](CHANGELOG.md)
- [v0.1.4 发行说明及 SHA-256 校验](docs/releases/v0.1.4.md)
- [v0.1.3 发行说明及 SHA-256 校验](docs/releases/v0.1.3.md)
- **发版说明规范**：[docs/RELEASE_NOTES_GUIDE.md](docs/RELEASE_NOTES_GUIDE.md)
- **发版说明模板**：[.github/RELEASE_TEMPLATE.md](.github/RELEASE_TEMPLATE.md)

---

## 第三方数据许可声明（Full 完整版）

- 国内 IP 归属地数据来自 **ip2region**（`ip2region.xdb`）。固定的上游版本提供 **Apache-2.0 或 MIT** 许可。[上游许可](https://github.com/lionsoul2014/ip2region/blob/f1781b7f9b7a17c96246433d83804404f0a22120/LICENSE.md)
- 全球 IP 归属地数据：**IP Geolocation by [DB-IP](https://db-ip.com)**（`dbip-city-lite.mmdb`），采用 **Creative Commons Attribution 4.0 International (CC BY 4.0)** 协议。

## 开源协议

NextShell 基于 **GNU General Public License v3.0（`GPL-3.0-only`）** 开源，完整条款见 [LICENSE](LICENSE)。
