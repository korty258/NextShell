## NextShell vX.Y.Z — <中文主题> / <English Theme>

> **发布日期 / Release Date**: `YYYY-MM-DD` · **开源协议 / License**: `GPL-3.0-only`
>
> **中文摘要**：用 1–2 句话总结本次版本的核心目标与建议升级原因。
> **Summary**: Summarize the release theme and why users should upgrade in 1–2 concise sentences.

---

### ✨ 核心亮点 / Highlights
- **<亮点 1 中文>** — <简短说明> / **<Highlight 1 EN>** — <Short explanation>.
- **<亮点 2 中文>** — <简短说明> / **<Highlight 2 EN>** — <Short explanation>.
- **<亮点 3 中文>** — <简短说明> / **<Highlight 3 EN>** — <Short explanation>.

---

### 📋 变更详情 / What's Changed

#### 简体中文

<!-- 如有破坏性变更，取消注释并置顶：
##### ⚠️ 破坏性变更
- ...
-->

##### 🛡️ 安全与数据保护
- ...

##### 🚀 新增功能
- ...

##### 🐛 问题修复
- ...

##### ⚡ 性能优化与体验改进
- ...

#### English

<!-- Uncomment if there are breaking changes:
##### ⚠️ Breaking Changes
- ...
-->

##### 🛡️ Security & Safety
- ...

##### 🚀 Added
- ...

##### 🐛 Fixed
- ...

##### ⚡ Improved
- ...

---

### 🔄 升级与兼容性说明 / Upgrade Notes
- **中文**：完全向下兼容旧版 `vault.json` 与本地偏好设置，直接覆盖安装即可。
- **English**: Fully backward-compatible with existing `vault.json` vaults and preferences; install directly over previous versions.

---

### 📦 下载选择指南 / Release Assets

| 安装包 / Asset | 说明 / Description | 体积 / Size |
| --- | --- | --- |
| `NextShell_X.Y.Z_x64-full-ipdb-setup.exe` | **完整版（推荐）**：内置 `ip2region.xdb` + `dbip-city-lite.mmdb` 双离线 IP 库<br>**Full Edition (Recommended)**: Bundled domestic + global offline IPv4/IPv6 IPDBs | ~42.9 MB |
| `NextShell_X.Y.Z_x64-lite-setup.exe` | **极简版**：不含 IP 库，可在设置中随时指定本地 `.xdb`/`.mmdb`/`.dat`<br>**Lite Edition**: Minimal installer without bundled IPDBs | ~2.6 MB |
| `NextShell_X.Y.Z_x64-portable.exe` | **绿色便携版**：单文件免安装 `.exe`（不含 IP 库）<br>**Portable Edition**: Standalone zero-install `.exe` | ~7.5 MB |

---

### 🔐 质量验证与 SHA-256 校验值 / Verification & Checksums

- `npm run build` (`tsc && vite build`): ✅ Passed
- `cargo clippy --workspace --all-targets -- -D warnings`: ✅ 0 warnings
- `cargo test --workspace`: ✅ `<N>/<N>` passed

```text
<SHA256_FULL>  NextShell_X.Y.Z_x64-full-ipdb-setup.exe
<SHA256_LITE>  NextShell_X.Y.Z_x64-lite-setup.exe
<SHA256_PORT>  NextShell_X.Y.Z_x64-portable.exe
```

**Full Changelog**: https://github.com/korty258/NextShell/compare/vPREV...vX.Y.Z
