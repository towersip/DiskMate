<div align="center">
  <img src="app/logo.png" width="88" alt="DiskMate">
</div>

# DiskMate 磁盘管家

DiskMate 面向 **Windows 10 / 11 x64**，用 Rust 和 Tauri v2 管理本机磁盘、应用与启动项。界面沿用原生 HTML、CSS 和 JavaScript，通过 WebView2 运行。Node.js 只用于开发、测试和发布。

[下载正式版](https://github.com/towersip/DiskMate/releases/latest) · [更新日志](CHANGELOG.md) · [MIT 许可证](LICENSE)

## 安装与迁移

下载对应版本的 `DiskMate_*_x64-setup.exe` 并运行。安装包面向所有用户，正式版启动时会请求管理员权限。开发版按当前用户权限运行。

从 Electron 3.x 迁移时，请先退出旧版，备份 `%ProgramData%\DiskMate`，再安装 Tauri 版。两个版本的安装器不同，旧版可能仍在「已安装的应用」中。确认新版的设置和搬家记录无误后，可卸载旧程序。请勿手动删除已搬应用的目录联接或目标文件夹。

## 功能与数据

| 功能 | 实现与注意事项 |
| --- | --- |
| 首页、空间分析、大文件、重复文件 | Rust 在后台遍历，跳过重解析点。空间分析提供矩形树图和目录树。大文件按大小取前 500 项，查重展示最多 200 组候选，回收前逐字节复核。 |
| 应用搬家与还原 | 复制到其他本地磁盘，校验后切换目录联接。记录写入失败时尝试回滚。搬家前退出目标软件，确认有足够空间。卸载入口打开 Windows 设置。 |
| 垃圾、隐私、深度、注册表、微信和 QQ 清理 | 先扫描再确认。失效注册表项先导出 .reg 备份。定时清理默认不启用，启用后每周日凌晨 3 点清理临时目录顶层文件并清空回收站。 |
| 系统管理 | 支持进程、启动项、右键菜单、系统调优、驱动备份、硬件信息、磁盘健康、网络工具、winget 软件升级和系统工具箱。 |
| 设置 | 浅色与深色主题、图片或视频背景、自动检查更新。点击侧栏底部版本号也可检查更新。 |

配置和调优备份保存在 `%ProgramData%\DiskMate\config.json`，搬家记录保存在同目录的 `moves.json`。注册表备份位于 `reg-backup-*` 子目录。清空回收站、文件粉碎、清理聊天数据等操作可能无法恢复，请先备份重要文件。

## 本地开发

准备 Node.js 22+、Rust stable（最低 1.89）、Visual Studio C++ 桌面开发工具、Windows SDK 和 WebView2。建议选择 Rust 的 `x86_64-pc-windows-msvc` 工具链。所有命令在仓库根目录执行。

```powershell
npm ci
npm run build
npm run app:dev
```

`npm run build` 检查脚本语法和静态资源清单。Tauri 直接打包 `app/`，该目录下不要安装 npm 依赖。开发调试可用 F12，调试时可通过 `DISKMATE_DATA_DIR` 指定单独的数据目录。

```powershell
npm run rust:check
npm run rust:test
npm run test:release
cargo build --locked --manifest-path src-tauri/Cargo.toml
npm run test:ui
npm run app:win
```

`test:ui` 使用临时 WebView2 配置和样本文件，检查 21 个页面、两种窗口尺寸、扫描和查重。它不会运行实际的清理、搬家或系统优化。双击 `build.bat` 可安装锁定依赖并打包，输出位于 `src-tauri/target/release/bundle/nsis/`。

## 发布与自动更新

[发布工作流](.github/workflows/release.yml) 监听 `vX.Y.Z` 标签。它先核对版本与锁文件，运行前端检查、发布测试和 Rust 测试，再构建 Windows x64 NSIS 安装包。安装包和 SHA-256 校验文件准备完成后，工作流创建 GitHub Release。推送普通分支不会发布。

### 签名更新与密钥管理

官方仓库已在 Tauri 配置中内置更新公钥。维护者发布新版本时请沿用同一密钥，重新生成密钥会使旧客户端无法验证更新。下方生成步骤仅供独立发行版首次配置使用。

在可信设备上生成一对长期使用的密钥。命令中的文件名应指向新文件。妥善备份私钥和密码，禁止提交到仓库。

```powershell
New-Item -ItemType Directory -Force "$HOME\.tauri" | Out-Null
npx tauri signer generate -w "$HOME\.tauri\diskmate.key"
```

在仓库的 **Settings → Secrets and variables → Actions** 配置以下内容。

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| Variable | `TAURI_UPDATER_PUBKEY` | `diskmate.key.pub` 的完整内容，也可直接填入 [Tauri 配置](src-tauri/tauri.conf.json) 的 `plugins.updater.pubkey` |
| Secret | `TAURI_SIGNING_PRIVATE_KEY` | `diskmate.key` 的完整内容 |
| Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 创建私钥时的密码，无密码可留空 |

工作流把公钥编入应用，在独立步骤给安装包签名并验证签名和版本，额外上传 `.sig` 和 [latest.json](https://github.com/towersip/DiskMate/releases/latest/download/latest.json)。只配置一把密钥或密钥不匹配会中止发布。更新签名与 Windows Authenticode 代码签名相互独立。

- **已内置公钥的版本**在启动约 3 秒后检查更新。用户确认后下载，校验安装包来源、版本和签名，验证通过后安装并重新启动。可在设置中关闭自动检查、跳过本版或手动检查。
- **未配置密钥**时仍可发布普通安装包与 SHA-256 文件。没有公钥或无法取得有效签名清单时，应用仅通过 GitHub Releases API 检查版本并提供官方发布页入口。首次启用签名更新，需要手动安装一次含对应公钥的版本。

### 发布版本

先更新代码和更新日志，再同步版本并推送对应标签。以下命令以 4.0.1 为例。

```powershell
npm run release:bump -- 4.0.1
node scripts/release-bump.mjs --check v4.0.1
git add package.json package-lock.json src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/tauri.conf.json
git commit -m "chore(release): v4.0.1"
git tag v4.0.1
git push origin main
git push origin v4.0.1
```

若标签已推送但未触发构建，可在 GitHub 的 **Actions → DiskMate Windows release → Run workflow** 选择 `main` 并填写原标签。补发流程检出该标签对应的源码，保留原有标签和已发布的版本。

## 源码入口

- [前端](app/) 负责页面、主题、交互和更新提示。
- [Rust 入口](src-tauri/src/main.rs) 注册原生窗口、单实例和系统命令。
- [磁盘扫描](src-tauri/src/scan.rs)、[清理](src-tauri/src/cleanup.rs) 与 [应用搬家](src-tauri/src/moves.rs) 处理本地文件。
- [Windows 系统任务](src-tauri/src/system.rs) 只接受预定义操作，参数通过 JSON 传给随程序内置的 PowerShell 脚本。
- [更新器](src-tauri/src/updater.rs) 与 [发布脚本](scripts/release-assets.mjs) 共同约束安装包版本、来源和签名。
