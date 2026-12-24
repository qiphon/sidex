# SideX

SideX 是一个跨平台桌面代码编辑器。它将来自 Void 和 VS Code 的 TypeScript 工作台运行在 Tauri 2 的系统 WebView 中：Monaco 负责编辑，Rust 后端负责文件、Git 和终端，本机 Go 服务为 AI 对话和工具调用提供支持。本仓库在 `fix-vue` 分支开发。

[下载安装包](https://github.com/qiphon/sidex/releases/tag/fix-vue) · [查看构建](https://github.com/qiphon/sidex/actions/workflows/release.yml?query=branch%3Afix-vue) · [反馈问题](https://github.com/qiphon/sidex/issues)

![SideX 编辑器工作台](docs/assets/preview.jpg)

## 安装与打开项目

在 Release 页的 **Assets** 中选择与设备匹配的安装包。开发分支的发布页会持续更新。要验证某次修复，请在 Actions 中打开对应提交的 Release 运行，从 **Artifacts** 下载名称包含平台和提交 SHA 的 `sidex-…` 安装包归档。

| 系统 | 构建目标 | 安装包 |
| --- | --- | --- |
| macOS | Apple Silicon、Intel、Universal | `.dmg`。Universal 同时适用于两种架构 |
| Windows | x64、ARM64 | `-setup.exe` |
| Linux | x86_64 | Debian/Ubuntu 选 `.deb`，RPM 系发行版选 `.rpm`，也提供 `.AppImage` |

启动后，通过 **文件 → 打开文件夹** 进入项目。在 macOS 上也可以按 `Cmd+Shift+P`，运行 **Shell Command: Install 'sidex' command in PATH**，随后在项目目录运行 `sidex .`。打开指定行列、多根工作区和各平台的 CLI 支持范围见[命令行说明](docs/CLI.md)。

## 编辑器能做什么

| 场景 | 当前实现与入口 |
| --- | --- |
| 编辑与导航 | Monaco 编辑器、TextMate 语法高亮和内置主题。JS/TS 支持定义导航。在 Vue 单文件组件的模板中，可用 Cmd+点击或“转到定义”定位当前缓冲区中的脚本变量、属性或循环绑定。[TS/Vue 高亮](docs/TS_VUE_HIGHLIGHTING.md) |
| 项目开发 | 资源管理器、文件监控、文本搜索和集成终端。终端通过原生 PTY 运行 shell。源代码管理面板提供差异、暂存、提交和分支操作。 |
| 扩展 | 可从 Open VSX 搜索、安装扩展。桌面端包含基于 Bun 的 JavaScript 扩展宿主和 Rust/WASM 语言扩展。第三方扩展的可用能力取决于宿主已实现的 API。[API 覆盖情况](EXTENSION_API_COVERAGE.md) · [市场故障排查](docs/MARKETPLACE_TROUBLESHOOTING.md) |
| AI 对话与自检 | 在 **SideX Settings → Models** 配置模型。桌面端启动监听本机回环地址的 Go 服务，由它连接模型提供方、读取或编辑文件及执行命令。模型可使用 API 密钥、本地端点或支持的 CLI 登录。**AI 自检** 可检查服务连接、扩展宿主和启动状态，并导出诊断报告。[服务入口](sidexai/sidex-server/) |
| 配置备份 | 左下角齿轮 → **百度云备份**。登录百度网盘并设置独立备份密码后，可备份显示名、受支持的用户设置、快捷键和代码片段，也可预览后恢复。插件文件和工作区源码不在当前云备份范围内。在设置中保存应用的 AppKey 和 SecretKey，然后点击「登录百度网盘」。SideX 会自动使用固定的本机回调地址。[部署与恢复说明](docs/BAIDU_NETDISK_BACKUP_DESIGN.md) |

## 从源码运行

**先启动工作台。** 项目使用 Bun **1.4.5**，依赖版本由 `bun.lock` 锁定。获取源码后进入仓库目录，安装依赖并启动开发服务器。

```sh
git clone --branch fix-vue https://github.com/qiphon/sidex.git
cd sidex
bun install --frozen-lockfile
bun run setup
bun run dev
```

打开终端输出的 Vite 地址（默认 `http://localhost:1420`）。这个入口适合修改工作台界面。要验证真实终端、文件系统、Git、扩展宿主或本地 AI 服务，请使用桌面模式。

**启动桌面模式。** 安装 Rust stable（主工作区声明的最低版本为 1.91）和对应平台的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)。在仓库根目录运行：

```sh
bun run tauri dev
```

开发 AI 对话功能时，先安装 Go **1.26+** 和可供 CGO 使用的 C 编译器，再运行 `bun run server:build`，然后启动桌面模式。桌面应用会查找构建出的本地服务。对话依赖模型配置。可在 **AI 自检** 中查看服务是否已连接。可选的在线 AI 诊断需单独启用，并使用配置的 OpenAI API 密钥，可能产生 API 费用。[模型配置示例](.env.example) · [启动日志](docs/startup-logging.md)

## 构建与验证

只生成工作台静态资源，可运行 `bun run build`。它会生成扩展元数据，执行发布回归测试，调用 Vite，并检查 `dist/` 中的资源。默认使用随仓库提供的基础语法和主题。`bun run setup:full` 会准备完整内置扩展目录，需要 Bash 和本地扩展目录或网络连接。

**从干净检出构建桌面安装包**时，还需要生成 WASI 语言组件。以下示例使用 Bash。在 `extensions-rust/` 内运行 Cargo 会采用该目录锁定的 Rust 1.91.0 工具链及 `wasm32-wasip2` 目标。请先完成上面的 Bun 依赖安装，并使用 rustup 管理 Rust 工具链。

```sh
bun run setup:full
cd extensions-rust
cargo generate-lockfile
cargo build --locked --release --target wasm32-wasip2 \
  -p typescript-language-extension -p rust-language-extension \
  -p go-language-extension -p python-language-extension -p cpp-language-extension
cd ..
bun scripts/verify-release-wasm.mjs
bun run tauri build
```

桌面构建会暂存 Go 服务并检查其健康状态，打包 Bun、TypeScript 服务和 WASM 扩展。需要 CGO 编译器。脚本优先使用兼容的本地 Go SDK，缺少时会下载并校验固定版本。指定已有 SDK 可设置 `SIDEX_GO_BINARY`。本机默认目标的安装包位于 `target/release/bundle/`。指定目标架构时位于 `target/<target>/release/bundle/`。

[发布工作流](.github/workflows/release.yml) 并行准备同一提交的前端和 WASM 产物。Windows 和 Linux 在各自平台构建。macOS 按触发方式选择构建环境。

- 分支推送或手动选择分支时，Ubuntu 使用 LLVM 19 和 macOS SDK 15.5 交叉编译 ARM64、Intel 的主程序和 Go 服务。两个架构的产物复用于 Universal 包。工作流解开三种 DMG 校验架构，并对比 Universal 安装包和更新包中的主程序。
- 推送 `v*` 标签时，在 macOS 上运行原生测试，由 Tauri 打包。分支预览版使用 ad-hoc 签名，未经 Apple 公证。两种构建都保留 Universal 更新包的 Tauri 签名和校验。

| 要验证的改动 | 从仓库根目录执行 |
| --- | --- |
| 工作台与发布回归，包括 Vue 模板导航、语法高亮 | `bun run test:release` |
| TypeScript 定义导航及原生后端 | `bun run test:ts-navigation` |
| Open VSX 搜索安装、配置备份 | `bun run test:marketplace`、`bun run test:backup` |
| 综合回归、P0 专项、Bun 工具链约束 | `bun run test:all`、`bun run test:p0`、`bun run test:node-free` |

含原生用例的测试需要 Cargo。首次单独运行 `test:p0` 前，先在 `extensions-rust/` 运行 `cargo generate-lockfile`，供测试中的 `--locked` 构建使用。完整脚本入口见 [package.json](package.json)。

## 从哪里读代码

| 改动方向 | 主要入口 |
| --- | --- |
| 启动、编辑器、面板 | [src/main.ts](src/main.ts) 启动工作台。[src/vs/editor/](src/vs/editor/) 是编辑器，[src/vs/workbench/](src/vs/workbench/) 是窗口、面板及功能集成。 |
| 桌面系统调用 | [src-tauri/src/lib.rs](src-tauri/src/lib.rs) 注册 Tauri 命令。[commands/](src-tauri/src/commands/) 连接工作台与原生服务。[crates/](crates/) 包含 Git、PTY、工作区、语言服务、调试适配和存储等 Rust 模块。 |
| 扩展与语言支持 | [extension-host/](src-tauri/extension-host/) 提供 JS 宿主。[extensions-rust/](extensions-rust/) 是独立的 WASM 扩展工作区。[sidex-extension-sdk/](sidex-extension-sdk/) 提供 SDK 和 WIT 接口。[resources/builtin-extensions/](resources/builtin-extensions/) 保存基础语法、主题与语言配置。 |
| AI 与备份服务 | [sidexChat/](src/vs/workbench/contrib/sidexChat/) 提供聊天与设置界面。[server.rs](src-tauri/src/server.rs) 管理 [Go 服务](sidexai/sidex-server/)。百度网盘授权使用系统浏览器和本机回调。 |
| 独立工具与计算模块 | [sidexai/](sidexai/) 还包含命令行客户端和 Agent 代码。[src-wasm/](src-wasm/) 存放哈希、滚动和 TF-IDF 等计算模块。 |
| 开发与交付 | [scripts/](scripts/) 提供编译和资源校验命令。[tests/](tests/) 保存跨模块回归。[infrastructure/marketplace-proxy/](infrastructure/marketplace-proxy/) 是扩展市场代理。 |

贡献前请阅读[开发约定](AGENTS.md)和[贡献指南](CONTRIBUTING.md)。报告问题时请附操作系统、CPU 架构、安装包对应的提交 SHA 和复现步骤。启动或扩展问题可附相关诊断日志。

SideX 延续了 [Code - OSS](https://github.com/microsoft/vscode)、[Void](https://github.com/voideditor/void) 和[上游 SideX](https://github.com/Sidenai/sidex) 的工作。本仓库采用 [MIT 许可证](LICENSE)。
