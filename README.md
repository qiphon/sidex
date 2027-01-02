# SideX

SideX 是一款跨平台桌面代码编辑器。它在 Tauri 2 的系统 WebView 中运行源自 Void 和 VS Code 的 TypeScript 工作台，使用 Monaco 编辑代码。Rust 负责文件、Git、终端和语言服务，本机 Go 服务协调 AI 对话和工具调用。

[下载安装包](https://github.com/qiphon/sidex/releases) · [当前分支构建](https://github.com/qiphon/sidex/actions/workflows/release.yml?query=branch%3Arelease-0.3.0) · [反馈问题](https://github.com/qiphon/sidex/issues)

[安装与打开项目](#安装与打开项目) · [技术架构](#技术架构) · [关键功能的技术实现](#关键功能的技术实现) · [数据存储与网络边界](#数据存储与网络边界) · [从源码运行](#从源码运行) · [构建与验证](#构建与验证) · [源码索引](#从哪里读代码)

![SideX 编辑器工作台](docs/assets/preview.jpg)

## 安装与打开项目

在 [Releases](https://github.com/qiphon/sidex/releases) 的 **Assets** 中选择与设备匹配的安装包。要验证 `release-0.3.0` 的某次提交，请打开该提交对应的 **Release** 工作流，在 **Artifacts** 中选择名称包含平台和提交 SHA 的 `sidex-…` 归档。

| 系统 | 构建目标 | 安装包 |
| --- | --- | --- |
| macOS | Apple Silicon、Intel、Universal | `.dmg`。Universal 同时适用于两种架构 |
| Windows | x64、ARM64 | `-setup.exe` |
| Linux | x86_64 | Debian/Ubuntu 选 `.deb`，RPM 系发行版选 `.rpm`，也提供 `.AppImage` |

启动后，通过 **文件 → 打开文件夹** 进入项目。在 macOS 上也可以按 `Cmd+Shift+P`，运行 **Shell Command: Install 'sidex' command in PATH**，随后在项目目录运行 `sidex .` 新建窗口并打开项目。要复用已有窗口，使用 `sidex -r .`。打开指定行列、多根工作区和各平台的 CLI 支持范围见[命令行说明](docs/CLI.md)。

## 编辑器能做什么

| 场景 | 当前实现与入口 |
| --- | --- |
| 编辑与导航 | Monaco 编辑器、TextMate 语法高亮和内置主题。JS/TS 支持定义导航。在 Vue 单文件组件的模板中，可用 Cmd+点击或“转到定义”定位当前缓冲区中的脚本变量、属性或循环绑定。[TS/Vue 高亮](docs/TS_VUE_HIGHLIGHTING.md) |
| 项目开发 | 资源管理器、文件监控、文本搜索和集成终端。终端通过原生 PTY 运行 shell。源代码管理面板提供差异、暂存、提交和分支操作。 |
| 扩展 | 可以搜索和安装扩展。SideX 默认查询自己的扩展市场，主服务不可用时可回退到 Open VSX。自定义市场的查询不会发送到默认备用服务。第三方扩展的可用能力取决于宿主已实现的 API。[市场路由](src/vs/platform/extensionManagement/common/marketplaceQuery.ts) · [API 覆盖情况](EXTENSION_API_COVERAGE.md) · [故障排查](docs/MARKETPLACE_TROUBLESHOOTING.md) |
| AI 对话与代码评论 | 在 **SideX Settings → Models** 中配置并启用模型，在 **General** 中选择默认模型。点击编辑器右下角气泡展开[浮动对话](docs/AI_TEAM_CHAT.md)，可选单 Agent、自动分工或多 Agent。在聊天顶部查看所有运行中的协作任务，点击「接管」即可换窗口处理，关闭原窗口后任务继续执行。彻底退出或重启后，在原项目的「待恢复」中点击[恢复](docs/AI_TEAM_CHAT.md#退出或重启后继续)，已保存完成的子任务会跳过。支持多处添加评论后统一发送。[代码评论用法](docs/AI_CODE_COMMENTS.md) |
| 云盘备份 | 从左下角齿轮进入 **云盘备份**，选择百度网盘、123 云盘、坚果云、群晖 NAS 或自定义 WebDAV。百度保留原有的配置文件登录和设备码授权。其他服务使用 WebDAV 账号和应用密码。可备份配置、扩展和指定文件夹，支持自定义自动备份间隔。 |

工作区搜索、调用层级、终端恢复、Notebook 内核、扩展接口和多设备设置同步的使用方法与限制见[工作台指南](docs/WORKBENCH_PARITY.md)。

## 技术架构

工作台在系统 WebView 中运行，通过 Tauri 的进程间通信（IPC）调用 Rust 命令。JavaScript 扩展宿主和 AI 服务是独立的本机进程，工作台通过不同的 WebSocket 端点连接它们。Rust 主进程还通过 Wasmtime 加载 WASM 语言组件。

```mermaid
flowchart TB
    UI["系统 WebView<br/>TypeScript 工作台 · Monaco"]
    Native["Tauri 2 主进程<br/>Rust 命令与进程管理"]
    JS["Bun 扩展宿主<br/>server.cjs 与 host.cjs"]
    AI["Go 本地服务<br/>sidex-server"]
    OS["操作系统<br/>文件 · Git · PTY"]
    Lang["语言服务<br/>Wasmtime · LSP 客户端"]
    Model["用户选择的模型服务<br/>本机或远端"]

    UI <-->|"命令与事件"| Native
    UI <-->|"本机 WebSocket"| JS
    UI <-->|"本机 WebSocket · /v1/stream"| AI
    Native --> OS
    Native --> Lang
    Native -.-> JS
    Native -.-> AI
    AI <-->|"模型请求与流式响应"| Model
```

实线表示调用或数据交换，虚线表示 Rust 启动和监督子进程。扩展宿主需要完成握手，AI 服务需要通过健康检查。工作台已经显示时，这两项服务可能仍在初始化。

### 工作台如何接入原生能力

SideX 沿用 VS Code 的服务接口和依赖注入机制。[通用工作台入口](src/vs/workbench/workbench.common.main.ts)加载编辑器、面板和功能模块，[Web 工作台入口](src/vs/workbench/workbench.web.main.ts)加载适用于 WebView 的服务实现。

以项目搜索为例，搜索面板依赖 `ISearchService`，SideX 用 `registerSingleton` 将它绑定到 `TauriSearchService`。服务调用 `invoke('search_text', …)`，Rust 命令通过 `spawn_blocking` 把目录扫描交给 [`sidex-workspace`](crates/sidex-workspace/src/search.rs) 的搜索引擎。前端再把匹配项转换成工作台的搜索结果。文件监听、终端输出等持续产生的数据则通过事件推送给前端。

### 启动与窗口恢复

1. [桌面入口](src-tauri/src/main.rs)解析启动参数。[Tauri 初始化](src-tauri/src/lib.rs)创建存储和窗口相关状态，注册命令，并启动本地 AI 服务的进程管理器。
2. [前端入口](src/main.ts)加载语言包和工作台模块，通过 `take_cli_launch` 取出启动请求。[会话选择逻辑](src/desktop-session.ts)在工作台打开工作区存储之前确定目标。没有指定项目时，SideX 会尝试恢复上次仍然存在的工作区。
3. [工作台初始化](src/vs/workbench/browser/web.main.ts)注册文件系统、存储等服务。工作台按工作区恢复编辑器布局和标签。显式新建空窗口会跳过上次的编辑器列表。
4. [扩展平台](src-tauri/src/commands/extension_platform.rs)通过 `extension_platform_bootstrap` 收集扩展清单、选择 TypeScript 后端，并把 JS 宿主连接地址和 WASM 组件状态交给工作台。

[生产构建](vite.config.ts)按入口的静态依赖拆包，提前请求工作台模块和样式。语言包就绪后才执行工作台模块。编辑器和扩展宿主的 Worker 只与主窗口共享双方都需要的依赖。Vue 和 JSX 辅助功能用到的 TypeScript 编译器按需加载。图标样式由主题服务统一生成，快捷键配置的命令列表首次读取时才生成。

## 关键功能的技术实现

### 文件读写、搜索与终端

| 工作台操作 | 请求和返回路径 |
| --- | --- |
| 打开和保存文件 | [文件提供器](src/vs/platform/files/browser/tauriFileSystemProvider.ts)把 `file:` 和 `vscode-file:` URI 解析为本机路径。[文件命令](src-tauri/src/commands/fs.rs)通过 `read_file_binary` 读入字节，流式读取时用 `read_file_chunk` 分块。保存时 `write_file_binary` 直接接收二进制内容。 |
| 浏览大型目录 | 目录树通过 `read_dir` 获取名称和类型。按修改时间排序时，文件提供器将同一轮的多个属性查询合并为 `stat_many`，每批最多 128 条。目录、文件和属性读取共用 8 个后台并发名额。 |
| 感知外部修改 | 同一窗口内，路径集合和递归模式相同的 `watch_start` 请求共享[系统监听](crates/sidex-workspace/src/watch_sessions.rs)，各自保留过滤条件。事件按路径合并后通过 `watch-batch:<窗口标签>` 分批发送，每批最多 256 条。文件服务和扩展宿主按订阅 ID 接收。最后一次 `watch_stop`、关闭或重载窗口时释放监听。 |
| 查找文件和文本 | [搜索服务](src/vs/workbench/services/search/browser/tauriSearchService.ts)将文件名和内容查询分别交给 [`search_files` 和 `search_text`](src-tauri/src/commands/search.rs)。快速打开通过 `quick_open_file_candidates` 获取候选路径。 |
| 运行终端 | [终端后端](src/vs/workbench/contrib/terminal/browser/tauriTerminalBackend.ts)先订阅输出和退出事件，再调用 `terminal_spawn`。[Rust 终端模块](src-tauri/src/commands/terminal.rs)用 `portable-pty` 启动 shell。键盘输入经 `terminal_write` 写入，`terminal-data` 按终端 ID 把输出送回对应面板。 |

### Git 与源代码管理

[Git 工作台入口](src/vs/workbench/contrib/scm/browser/git.contribution.ts)调用 `git_find_repos`，按完整扫描的排序找到首个仓库后停止下探，并向源代码管理服务（SCM）注册提供器。刷新时，[`git_status`](src-tauri/src/commands/git.rs)调用 [`sidex-git`](crates/sidex-git/src/status.rs) 解析 `git status --porcelain=v2 -z -uall` 的输出。同一仓库的重叠刷新请求会合并，文件标记只对变化的路径分批更新。

[启动调度器](src/vs/platform/files/browser/workspaceStartup.ts)在每个窗口协调首次自动 Git 状态查询、递归监听和自动索引。监听立即开始注册。源代码管理视图隐藏时，工作台先读取当前分支，通常等首屏恢复、递归监听注册结束且用户停止操作 600 毫秒再查询状态。打开源代码管理、手动刷新或执行依赖仓库状态的操作会立即触发或复用查询。自动 Git 查询最多排队 4.5 秒，自动索引每次进入调度器最多排队 12 秒。这些时限只约束调度等待，扫描耗时另计。

Linux 和 Android 系统上的递归监听需要遍历目录，每个窗口最多并行注册两个递归监听。所有窗口仍共用四个注册名额。macOS 保留系统的 FSEvents 递归监听方式。窗口关闭或重载后，旧页面的待注册请求失效，已进入系统调用的注册在返回后释放。

例如，先暂存 `说明.md`，再编辑并保存它。解析器分别读取索引相对 `HEAD` 的变化、工作区相对索引的变化，因此同一路径会同时出现在 **Staged Changes** 和 **Changes**。`-z` 用空字符分隔记录，中文路径和含空格的文件名可直接读取。

### 扩展、代码导航与格式化

- **语法高亮**由 TextMate 语法、Oniguruma 和主题决定。`bun run setup` 从扩展清单生成工作台可读取的元数据。如果已有颜色却无法跳转定义，应排查语言服务的启动和文档同步。参见[高亮验证说明](docs/TS_VUE_HIGHLIGHTING.md)。
- **JavaScript 扩展**由 Bun 运行。[Rust 宿主管理器](src-tauri/src/commands/ext_host.rs)启动 [`server.cjs`](src-tauri/extension-host/server.cjs)，后者在回环地址监听连接，并监督 [`host.cjs`](src-tauri/extension-host/host.cjs) 工作进程。工作进程提供 `vscode` 兼容 API，按激活事件加载扩展。处理 `workspaceContains` 时先检查固定路径，同一根目录的相同查询复用正在执行的任务，每个宿主最多同时运行两个通配查询。[工作台桥接层](src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts)完成握手后等待工作进程就绪，再注册命令和语言能力。
- **多扩展启动**时，宿主按语言、命令、视图等激活事件查找匹配的扩展。自动启动队列每轮启动一个扩展，用户命令可以优先加载目标扩展和依赖。扩展更新或停用时，之前的目录扫描结果不能触发旧请求。工作台按能力类型增量更新提供器，保留顺序和内容均未改变的格式化器。单个扩展长时间执行同步代码仍会阻塞自己的宿主进程。
- **WASM 语言扩展**在独立的 [`extensions-rust` 工作区](extensions-rust/)中编译，目标为 `wasm32-wasip2`。组件通过 [SDK 的 WIT 接口](sidex-extension-sdk/)调用 [Rust 宿主](src-tauri/src/commands/extension_wasm.rs)。[文档同步队列](src/vs/workbench/contrib/extensions/browser/documentSyncQueue.ts)按 URI 串行处理打开、修改和关闭。打开时传完整文本，编辑时合并带版本号的增量，拒绝过期批次。
- **TypeScript 导航**在自动模式下优先使用原生 [TSRS](crates/sidex-lsp/src/tsrs.rs)，通过标准语言服务器协议（LSP）通信。缺少原生程序或 TypeScript WASM 组件时选择 [tsserver](crates/sidex-lsp/src/tsserver.rs)。可设置 `SIDEX_TS_BACKEND=tsserver` 单独验证这条路径。
- **Oxc** 将格式化和诊断分开。[格式化提供器](src/vs/workbench/contrib/format/browser/oxfmt.contribution.ts)把当前缓冲区交给 `oxfmt_format`，[Oxfmt 适配器](crates/sidex-lsp/src/oxfmt.rs)通过标准输入传入文本。工作台把返回值应用为编辑操作，保留撤销能力。[Oxlint](src/vs/workbench/contrib/extensions/browser/oxlint.contribution.ts)通过 [LSP 命令](src-tauri/src/commands/lsp.rs)提供诊断和快速修复。

#### 扩展 API 兼容性检查

运行 `bun run test:vscode-api` 后打开 `target/vscode-api/index.html`，可按 API 名称、参数、测试名称和已知限制筛选。机器可读的逐项结果写入同目录的 `cases.json`。指定其他输出目录可用 `bun run test:vscode-api --out /tmp/sidex-api`。测试使用隔离的 Bun 扩展宿主、受控工作台服务和临时工作区，无需登录在线服务。

参照 [VS Code 源码 23887b79](https://github.com/microsoft/vscode/blob/23887b79a94234b2e7f0f37c477e07a75edb62f5/src/vscode-dts/vscode.d.ts) 的公开声明，按命名空间、类、接口、类型别名、枚举及其成员生成 2,757 条用例。重载分别编号，例如 `Range.constructor#2`。排除私有成员和提案 API。这个开发快照用于检查兼容性，SideX 向扩展报告的版本仍为 `1.110.0`。

| 检查 | 通过表示 |
| --- | --- |
| 声明 | SideX 声明具有匹配的公开签名。只有类型的项目无需宿主导出。 |
| 宿主 | 读取实际导出、构造实例、核对枚举值、订阅与释放事件，或检查语言提供器注册和释放，具体见每行标记。 |
| 专项行为 | 本次测试运行通过了对应的具名断言。报告中的建议验证步骤还需要逐项验证，尤其是完整桌面交互与真实扩展组合。 |

在报告中选择“已通过回归”，可复查[上一版的 22 项限制](tests/vscode-api/limitations.mjs)。只有本次运行通过对应场景的测试，报告才会标记该项通过。缺少回归证据或下列任一具体成员缺少行为断言时，`bun run test:vscode-api` 会失败。六项遥测相关操作单列为隐私策略，SideX 始终关闭遥测。

| 核对范围（含重载） | 已登记行为断言 |
| --- | --- |
| 命名空间函数、公开类方法、接口方法 | 156、98、297 |
| 事件、属性 | 113、1,212 |
| 构造签名、枚举常量 | 115、236 |

可按以下场景复查实际行为。

- **Notebook** 按窗口隔离文档、运行和中断。声明的输出渲染器在隔离框架中运行，按编辑器收发消息。可加载扩展目录内的相对模块和使用字符串字面量的动态导入。暂不支持包名、运行时拼接的模块路径和跨渲染器继承。运行 `bun test tests/desktop/notebook-renderer.test.mjs` 可用 Chromium 验证渲染、通信及失败回退。
- **自定义编辑器** 可通过 `Open Active File with Extension Editor` 打开。支持保存、另存为、还原和撤销重做。有工作区存储时，修改后静置一秒会请求扩展备份。恢复布局时按原扩展、资源和备份重新打开文档。
- **文件与工作区** 支持混合本地和远程根目录。跨文件系统复制和移动先暂存数据，失败时尝试恢复。跨提供器操作拒绝符号链接，无法保证跨文件系统原子性。平台回收站不可用时，回收请求会失败，避免永久删除。
- **聊天、树与评审** 通过 `Chat: Ask Extension Participant` 选择扩展和模型，在浮动聊天中查看 Markdown、文件树和链接。模型请求仍需授权。树视图按需读取拖放文件内容。通过 `Comments: Show Extension Review Threads` 查看评论及扩展提供的操作。
- **配置与凭据** 配置按窗口、工作区文件夹和语言选择。`globalState` 按扩展与配置档案隔离，`workspaceState` 还区分工作区。桌面版的 `ExtensionContext.secrets` 通过私有管道访问系统钥匙串，按扩展和配置档案隔离。钥匙串操作失败时返回错误，已关闭窗口的请求会被拒绝。独立测试宿主可使用临时内存存储，不读取个人凭据。
- **历史与服务** 可从命令面板运行 `Timeline: Show Extension History` 查看扩展提供的历史记录，或运行 `MCP: Inspect Extension Servers` 查看扩展声明，选择后再解析服务器定义。查看定义不会启动服务。

新增行为测试时，在 `tests/release/*.test.mjs` 中从 `../vscode-api/case.mjs` 导入 `apiCase`，登记精确的声明编号。更新参考版本时同步替换[独立声明与上游许可](tests/vscode-api/reference/)并更新[源码提交号](tests/vscode-api/inventory.mjs)，然后复查回归场景。仅快速对照运行时结构可执行 `bun scripts/check-vscode-api.mjs /path/to/vscode.d.ts`。

#### Oxc 配置和本地日志

在受信任的工作区中，可以给指定语言使用外部配置。例如，在用户设置中添加以下内容。

```jsonc
{
  "[typescript]": {
    "editor.defaultFormatter": "sidex.oxfmt",
    "oxc.fmt.configPath": "~/config/.oxfmtrc.json",
    "oxc.fmt.disableNestedConfig": true
  }
}
```

内置 Oxfmt 支持本地绝对路径、工作区目录相对路径、`~/`、`${userHome}`、`${workspaceFolder}`、`${fileDirname}` 和本地 `file:///` 地址。清空 `oxc.fmt.configPath` 可恢复自动查找。编辑用户设置文件时只使用用户级格式化配置，避免加载项目提供的脚本。配置或信任状态变化会使正在运行的旧请求失效。

在命令面板运行 **Format: Open Local Log** 即可打开与 `UserData` 同级的 `logs/format.log`。也可在“输出 → Window”里筛选 `[SideX-Format]`。文件按大小轮换。日志包含文件路径和配置路径，分享前请检查这些本机路径。不会写入缓冲区正文、编辑内容或命令行原始错误输出。

- `requestedConfigPath` 是请求时生效的设置。内置 Oxfmt 的 `configPath` 在显式模式下记录解析后的路径，在自动模式下记录按搜索规则找到的候选路径。外部 Oxc 扩展没有返回最终路径时，日志标记 `source=extension-setting` 和 `configPath=null`。
- `result` 的取值包括 `applied`（已应用）、`provided`（向调用方返回编辑）、`unchanged`（无修改）、`cancelled`（已取消）、`skipped`（没有选中提供器）和 `failed`（失败）。失败时可用 `reason` 区分配置不存在、运行时不可用、超时、输出无效等情况。

### AI 对话与本地工具

1. [Rust 进程管理器](src-tauri/src/server.rs)选择 `127.0.0.1` 上的可用端口，启动 [`sidex-server`](sidexai/sidex-server/cmd/server/main.go)。服务通过 `/v1/health` 检查后，工作台从 `server_endpoint` 取得地址。
2. [聊天服务](src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts)通过 `/v1/stream` 发送消息、模型、权限模式和工作区上下文。[Go 请求处理器](sidexai/sidex-server/internal/api/handler.go)组织模型调用，将文本、工具请求和用量等事件逐步送回界面。
3. 启用本地工具时，Go 服务通过 `tool_request` 请求执行操作。[工作台执行器](src/vs/workbench/contrib/sidexChat/browser/localToolExecutor.ts)调用 [`agent_execute_tool`](src-tauri/src/commands/agent.rs)，由 [`sidex-agent`](crates/sidex-agent/) 在本机执行。工作台用同一个 `tool_call_id` 返回 `tool_response`，模型据此继续处理。执行写入工具前，Rust 会尝试保存目标文件的原始内容，供检查点回滚。
4. [多 Agent 调度器](src/vs/workbench/contrib/sidexChat/browser/teamRuntime.ts)在按需启动的[后台执行页](src/vs/workbench/contrib/sidexChat/browser/teamHost.ts)按任务依赖和文件范围分派工作，默认并发为 2。每项任务使用独立的模型会话。[Go 角色检查](sidexai/sidex-server/internal/api/team.go)限制工具权限，[Rust 协作工具](crates/sidex-agent/src/team.rs)核验路径和文件版本。[本机窗口通信](src-tauri/src/commands/team_peer.rs)让不同项目的窗口共享进度，每轮仅一个窗口可以操作。任务沿用原项目、模型和权限，结果写回原会话。[协作设置与审阅](docs/AI_TEAM_CHAT.md)

## 数据存储与网络边界

| 数据 | 位置与传输条件 |
| --- | --- |
| 用户设置和窗口状态 | [用户数据提供器](src/vs/platform/files/browser/tauriUserDataProvider.ts)将 `vscode-userdata:` 映射到本机应用数据目录。[工作台存储](src/vs/workbench/services/storage/browser/tauriStorageDatabase.ts)使用 `sidex_storage.db`，按应用、用户配置文件和工作区区分键。 |
| 系统钥匙串 | [读取清单与授权规则](docs/KEYCHAIN.md)列出启动时统一读取的凭据、后续按需读取的入口，以及多窗口如何识别密钥更新。 |
| AI 会话和用量 | [桌面会话记录](src-tauri/src/commands/chat_sessions.rs)保存在 `sidex_state.db`，Go 服务把[模型用量](sidexai/sidex-server/internal/usage/service.go)记入本机 `usage.db`。选择远端模型时，请求可包含消息、相关代码和工具结果。 |
| AI 上下文检索 | [本地检索工具](crates/sidex-agent/src/tools/context.rs)默认用 BM25 对代码片段排序。仅当设置了 `SIDEX_CLOUD_API` 且工具收到令牌时，才会向指定服务的 `/v1/index/search` 发送工作目录、查询和结果数量上限，合并远端匹配项。 |
| 遥测与联网 | [工作台遥测](src/vs/workbench/services/telemetry/browser/telemetryService.ts)和 SideX 提供的扩展遥测接口均已禁用。扩展市场、更新、公开模型价格查询和第三方扩展仍可能联网。第三方扩展自行发起的请求不受上述接口控制。 |
| 云盘备份 | 自动备份默认关闭。开启后，[备份调度与传输](crates/sidex-settings/src/backup/runtime.rs)按设定间隔检查摘要，通过[增量备份](crates/sidex-settings/src/backup/full/incremental.rs)跨版本复用相同数据，只上传新增的加密分卷与完整清单。本机创建的新版备份默认保留最近 10 份，设为 0 可保留全部。清理过期版本时，只删除没有保留版本引用的分卷。自选文件夹包含隐藏文件，可能带有 `.env` 和私钥，选择前请检查范围。[备份与恢复说明](docs/BAIDU_NETDISK_BACKUP_DESIGN.md) |

## 从源码运行

**启动工作台。** 项目使用 Bun **1.5.0**，依赖版本由 `bun.lock` 锁定。获取源码后进入仓库目录，安装依赖并启动开发服务器。

```sh
git clone --branch release-0.3.0 https://github.com/qiphon/sidex.git
cd sidex
bun install --frozen-lockfile
bun run setup
bun run dev
```

打开终端输出的 Vite 地址（默认 `http://localhost:1420`）。这个入口适合修改工作台界面。要验证真实终端、文件系统、Git、扩展宿主或本地 AI 服务，请使用桌面模式。

**启动桌面模式。** 安装 Rust stable 和对应平台的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)。[主工作区](Cargo.toml)声明 Rust 1.91.0，[桌面应用](src-tauri/Cargo.toml)单独声明 Rust 1.95.0。`tauri dev` 会启动 Vite，请先停止单独运行的 `bun run dev`，避免端口冲突。

开发 AI 功能时还需要 Go 1.26+ 和支持 CGO 的 C 编译器。在仓库根目录运行以下命令，仅开发编辑器时可跳过第一条。

```sh
bun run server:build
bun run tauri dev
```

在 **AI 自检** 中可以查看服务连接、扩展宿主和启动状态，并导出诊断报告。[在线 AI 诊断](src/vs/workbench/contrib/sidexChat/browser/settings/sections/selfCheckSection.ts)需单独启用。启用后，SideX 会在启动时向 OpenAI 发送预设的检查项目和状态，使用配置的 API 密钥，可能产生费用。[模型配置示例](.env.example) · [启动日志](docs/startup-logging.md)

## 构建与验证

只生成工作台静态资源，可运行 `bun run build`。它会生成扩展元数据，执行发布回归测试，调用 Vite，并检查 `dist/` 中的资源。默认使用随仓库提供的基础语法和主题。`bun run setup:full` 会准备完整内置扩展目录，需要 Bash 和本地扩展目录或网络连接。

**从干净检出构建桌面安装包**时，还需要生成 WASI 语言组件。以下示例使用 Bash。在 `extensions-rust/` 内运行 Cargo 时，[该工作区的工具链配置](extensions-rust/rust-toolchain.toml)指定 Rust 1.98.0 和 `wasm32-wasip2` 目标。请先完成上面的 Bun 依赖安装，并使用 rustup 管理 Rust 工具链。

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

桌面构建会暂存 Go 服务并检查其健康状态，打包 Bun、TypeScript 服务和 WASM 扩展。需要支持 CGO 的 C 编译器。脚本优先使用兼容的本地 Go SDK，缺少时会下载并校验固定版本。指定已有 SDK 可设置 `SIDEX_GO_BINARY`。本机默认目标的安装包位于 `target/release/bundle/`。指定目标架构时位于 `target/<target>/release/bundle/`。

**分支与版本。** [版本脚本](scripts/release-version.mjs)从 `release-X.Y.Z` 分支名提取基础版本，再追加 `-preview.<工作流运行编号>`。例如 `release-0.3.0` 的第 304 次构建生成 `0.3.0-preview.304`，对应的 Windows MSI 版本为 `0.3.0.304`。其他分支沿用 [Tauri 配置](src-tauri/tauri.conf.json)中的基础版本。发布正式版时，标签 `vX.Y.Z` 必须与仓库中记录的应用版本一致。

[发布工作流](.github/workflows/release.yml)并行准备同一提交的前端和 WASM 产物。Windows 和 Linux 在各自平台构建。macOS 按触发方式选择构建环境。

- 分支推送或手动选择分支时，Ubuntu 使用 LLVM 19 和 macOS SDK 15.5 交叉编译 ARM64、Intel 的主程序和 Go 服务。两个架构的产物复用于 Universal 包。工作流解开三种 DMG 校验架构，并对比 Universal 安装包和更新包中的主程序。
- 推送 `v*` 标签时，在 macOS 上运行原生测试，由 Tauri 打包。分支预览版使用 ad-hoc 签名，未经 Apple 公证。两种构建都保留 Universal 更新包的 Tauri 签名和校验。

| 要验证的改动 | 从仓库根目录执行 |
| --- | --- |
| 工作台与发布回归，包括 Vue 模板导航、语法高亮 | `bun run test:release` |
| TypeScript 定义导航及原生后端 | `bun run test:ts-navigation` |
| 扩展市场搜索安装、配置备份 | `bun run test:marketplace`、`bun run test:backup` |
| 综合回归、P0 专项、Bun 工具链约束 | `bun run test:all`、`bun run test:p0`、`bun run test:node-free` |

含原生用例的测试需要 Cargo。首次单独运行 `test:p0` 前，先在 `extensions-rust/` 运行 `cargo generate-lockfile`，供测试中的 `--locked` 构建使用。完整脚本入口见 [package.json](package.json)。

## 从哪里读代码

| 改动方向 | 主要入口 |
| --- | --- |
| 启动、编辑器、面板 | [src/main.ts](src/main.ts) 启动工作台。[src/vs/editor/](src/vs/editor/) 是编辑器，[src/vs/workbench/](src/vs/workbench/) 是窗口、面板及功能集成。 |
| 桌面系统调用 | [src-tauri/src/lib.rs](src-tauri/src/lib.rs) 注册 Tauri 命令。[commands/](src-tauri/src/commands/) 连接工作台与原生服务。[crates/](crates/) 包含 Git、PTY、工作区、语言服务、调试适配和存储等 Rust 模块。 |
| 扩展与语言支持 | [extension-host/](src-tauri/extension-host/) 提供 JS 宿主。[extensions-rust/](extensions-rust/) 是独立的 WASM 扩展工作区。[sidex-extension-sdk/](sidex-extension-sdk/) 提供 SDK 和 WIT 接口。[resources/builtin-extensions/](resources/builtin-extensions/) 保存基础语法、主题与语言配置。 |
| AI 与备份服务 | [sidexChat/](src/vs/workbench/contrib/sidexChat/) 提供聊天与设置界面。[server.rs](src-tauri/src/server.rs) 管理 [Go 服务](sidexai/sidex-server/)。设置页通过[备份命令](src-tauri/src/commands/backup.rs)调用 [Rust 备份模块](crates/sidex-settings/src/backup/)。 |
| 独立工具与计算模块 | [sidexai/](sidexai/) 还包含命令行客户端和 Agent 代码。[src-wasm/](src-wasm/) 存放哈希、滚动和 TF-IDF 等计算模块。 |
| 开发与交付 | [scripts/](scripts/) 提供编译和资源校验命令。[tests/](tests/) 保存跨模块回归。[infrastructure/marketplace-proxy/](infrastructure/marketplace-proxy/) 是扩展市场代理。 |

贡献前请阅读[开发约定](AGENTS.md)和[贡献指南](CONTRIBUTING.md)。报告问题时请附操作系统、CPU 架构、安装包对应的提交 SHA 和复现步骤。分享诊断日志前请移除密钥、令牌、私人路径和代码。

SideX 延续了 [Code - OSS](https://github.com/microsoft/vscode)、[Void](https://github.com/voideditor/void) 和[上游 SideX](https://github.com/Sidenai/sidex) 的工作。本仓库采用 [MIT 许可证](LICENSE)。
