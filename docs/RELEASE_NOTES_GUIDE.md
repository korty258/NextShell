# NextShell 发版说明规范 / Release Notes Guide

本规范定义 NextShell 在版本号管理、提交记录、`CHANGELOG` 维护以及 GitHub Release 发版说明上的统一标准，确保每次发版信息**准确、双语一致、可验证、面向用户价值**。

This guide defines the standard for versioning, commit conventions, changelog maintenance, and bilingual GitHub Release notes in NextShell.

---

## 1. 版本号与标签规范 (Versioning & Tagging)

遵循 **[Semantic Versioning 2.0.0](https://semver.org/)**（`MAJOR.MINOR.PATCH`）：

| 版本位 | 变更类型 | 示例 |
| --- | --- | --- |
| `MAJOR` | 不兼容的配置/凭证格式破坏性变更或重大架构升级 | `1.0.0` |
| `MINOR` | 向下兼容的新功能或显著体验增强 | `0.2.0` |
| `PATCH` | 向下兼容的缺陷修复、安全加固或性能优化 | `0.1.1` |
| Pre-release | 公开测试/候选版本（使用 `-alpha.N` / `-beta.N` / `-rc.N`） | `0.2.0-rc.1` |

- **Git Tag 必须带 `v` 前缀**且使用附注标签：`git tag -a vX.Y.Z -m "NextShell vX.Y.Z"`。
- **版本号三处必须严格同步**：
  1. `Cargo.toml`（`[workspace.package] version`）
  2. `package.json`（`version`）
  3. `src-tauri/tauri.conf.json`（`version`）

---

## 2. 提交信息规范 (Commit Convention)

遵循 **[Conventional Commits 1.0.0](https://www.conventionalcommits.org/)**：

```text
<type>(<scope>): <concise summary>
```

常用 `type` 与对应 Changelog 分类：

| Type | 说明 | 映射到 Changelog / Release 分类 |
| --- | --- | --- |
| `feat` | 用户可见的新功能 | `Added` / 新增功能 |
| `fix` | Bug 修复 | `Fixed` / 问题修复 |
| `security` | 安全漏洞、权限、加密或防误删加固 | `Security & Safety` / 安全与数据保护 |
| `perf` | 显著性能优化 | `Changed & Improved` / 性能优化与体验改进 |
| `refactor` / `chore` / `docs` / `test` / `ci` | 内部工程维护 | 一般不进入面向用户的 Release Highlights |

破坏性变更必须在 `type` 后加 `!`（如 `feat(vault)!: ...`）并在提交正文注明 `BREAKING CHANGE:`。

---

## 3. GitHub Release 标题与正文结构规范

### 3.1 标题格式 (Release Title)

```text
NextShell vX.Y.Z — <3–6 Word English Theme> / <简短中文主题>
```

示例：
- `NextShell v0.1.1 — Robustness & Stability / 健壮性与稳定性加固`
- `NextShell v0.2.0 — OS Keyring & Paste Guard / 系统密钥环与安全粘贴`

### 3.2 必备章节顺序 (Required Sections)

每篇发版说明必须按以下固定顺序组织，采用 **简体中文 + English 双语对应**（可使用先中文后英文，或分段双语对照；统一以 [.github/RELEASE_TEMPLATE.md](../.github/RELEASE_TEMPLATE.md) 为准）：

1. **版本概览（Overview）**：1–2 句话讲清本次版本定位与是否推荐升级。
2. **核心亮点（Highlights）**：提炼最重要的 3–5 项用户可感知变化（避免直接粘贴原始 commit 列表）。
3. **分类变更详情（Changes）**：按以下优先级分组，无内容的分组直接省略：
   - **Breaking Changes / 破坏性变更**（如有，必须置顶并给出迁移步骤）
   - **Security & Safety / 安全与数据保护**
   - **Added / 新增功能**
   - **Fixed / 问题修复**
   - **Improved / 性能优化与体验改进**
4. **升级与兼容性说明（Upgrade & Compatibility Notes）**：说明是否兼容旧版 `vault.json`、配置项或操作系统要求。
5. **发行版下载指南（Download & Release Assets）**：固定表格列出三份 Windows 产物的定位、内置 IP 库情况与体积。
6. **质量门禁与校验值（Verification & SHA-256 Checksums）**：
   - 记录本次构建通过的检查项（`npm run build`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace`）。
   - **必须附带所有发布附件的完整 `SHA-256` 校验值**。
7. **完整变更对比链接（Full Changelog）**：
   - `https://github.com/korty258/NextShell/compare/vPREV...vNEXT`

---

## 4. 撰写原则 (Writing Style Rules)

- **以用户影响为主语**：写“删除指向目录的符号链接时仅移除链接本身，防止误删目标目录”，而不是“修改 `delete_entry` 调用 `symlink_metadata`”。
- **数据量化**：体积、上限、延迟改善尽量写明具体数字（如 `2.59 MB`、`42.88 MB`、单次最多 `1,024` 端口、`20/20` 测试通过）。
- **双语严格一致**：中文与英文条目数量、安全提示和版本号保持完全同步，不遗漏关键细节。
- **禁止发布未验证产物**：所有附件必须在同一个 clean commit 下构建，并核对 `SHA-256` 后上传。

---

## 5. 发布附件命名规范 (Asset Naming Convention)

每次正式发版固定产出以下 3 个 Windows x64 文件并上传至对应 GitHub Release：

```text
NextShell_<X.Y.Z>_x64-full-ipdb-setup.exe   # 完整版安装程序（内置 ip2region.xdb + dbip-city-lite.mmdb）
NextShell_<X.Y.Z>_x64-lite-setup.exe        # 极简版安装程序（不含离线 IP 库）
NextShell_<X.Y.Z>_x64-portable.exe          # 单文件绿色便携版（不含离线 IP 库）
```

---

## 6. 发版前检查清单 (Pre-Release Checklist)

- [ ] 同步更新 `Cargo.toml`、`package.json`、`src-tauri/tauri.conf.json` 中的版本号。
- [ ] 更新 `CHANGELOG.md` 与 `CHANGELOG.zh-CN.md`（将变更归入 `[X.Y.Z] - YYYY-MM-DD` 并更新底部 Compare 链接）。
- [ ] 确认以下三项质量门禁全部通过：
  - `npm run build`（0 TypeScript / Vite 错误）
  - `cargo clippy --workspace --all-targets -- -D warnings`（0 警告）
  - `cargo test --workspace`（全部单元测试通过）
- [ ] 构建 Lite 版（`npm run build:lite`）与 Full 版（`npm run build:full`），归档至 `dist-release/` 并生成 `SHA-256` 校验值。
- [ ] 提交代码并打附注标签：`git tag -a vX.Y.Z -m "NextShell vX.Y.Z"`，推送 `main` 与标签。
- [ ] 基于 [.github/RELEASE_TEMPLATE.md](../.github/RELEASE_TEMPLATE.md) 撰写发版说明，执行 `gh release create vX.Y.Z` 上传三份产物。
