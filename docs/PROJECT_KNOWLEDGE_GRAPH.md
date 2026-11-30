# SideX 项目知识图谱

> 更新日期：2026-11-30 · 目标分支：`fix-ts` · 本地代码基线：`1192910b`
> 范围：当前工作区的架构、运行时、业务模块、数据、测试与构建关系。尚未提交的 Preferences、P0 测试和高亮/CLI/VSIX 首批实现单独标记；本图谱不是已发布版本的运行结果。

本文件用于回答三个问题：一个功能从哪里进入、最终调用哪个服务、修改它会影响哪些模块和测试。图谱的结构化数据位于 [project-knowledge-graph.json](project-knowledge-graph.json)，含稳定的节点 ID、类型、代码路径和关系证据，可供 AI 上下文检索、影响分析或图数据库导入使用。

## 1. 项目全景

SideX 是基于 VS Code Workbench 移植和 Tauri 的桌面编辑器。TypeScript 前端负责编辑器与交互，Rust 后端负责系统能力和扩展调度，另外还有 Node/WASM 两套扩展运行时、Go 本地服务和独立的云端服务。

```mermaid
flowchart TD
    Boot["index.html / src/main.ts"] --> WB["VS Code Workbench"]
    WB --> Editor["Monaco 编辑器"]
    WB --> Platform["平台与业务服务"]
    Platform --> IPC["Tauri IPC"]
    IPC --> Rust["Rust 命令与状态管理"]
    Rust --> Core["Rust 核心 crates"]
    Rust --> Ext["扩展平台"]
    Rust --> Server["Go 本地服务"]
    Rust --> Data["文件与 SQLite"]
    Ext --> Node["Node 扩展宿主"]
    Ext --> WASM["WASM 扩展宿主"]
    Core --> Cloud["外部服务 / 云端 API"]
```

箭头表示主要调用或依赖方向，而非每次请求必然走过的路径。以下分图补充实际入口和条件分支。

| 层级 | 主要目录 | 职责 |
| --- | --- | --- |
| 启动与构建 | [`index.html`](../index.html)、[`src/main.ts`](../src/main.ts)、[`vite.config.ts`](../vite.config.ts) | 产品配置、加载 Workbench、Vite 打包 |
| 公共基础 | [`src/vs/base`](../src/vs/base)、[`src/vs/platform`](../src/vs/platform) | 工具、事件、生命周期、DI、服务接口 |
| 编辑器 | [`src/vs/editor`](../src/vs/editor) | 文档模型、光标、语言功能、渲染 |
| 工作台 | [`src/vs/workbench`](../src/vs/workbench) | UI 布局、命令、贡献点、业务服务 |
| 桌面桥接 | [`src-tauri/src`](../src-tauri/src) | Tauri 状态、命令注册、文件和进程等系统能力 |
| 核心能力 | [`crates`](../crates) | 工作区、Git、LSP、设置、索引、Agent 等 Rust 库 |
| 原生扩展 | [`extensions-rust`](../extensions-rust)、[`sidex-extension-sdk`](../sidex-extension-sdk) | WASM 组件与宿主 API 契约 |
| JS 扩展 | [`src-tauri/extension-host`](../src-tauri/extension-host) | Node 扩展宿主与兼容层 |
| AI 本地服务 | [`sidexai/sidex-server`](../sidexai/sidex-server) | 独立 Go 服务，桌面端负责其启动与连接 |
| 独立服务 | [`infrastructure/marketplace-proxy`](../infrastructure/marketplace-proxy)、[`tools/baidu-backup-broker`](../tools/baidu-backup-broker) | 市场聚合代理、百度 OAuth Broker |
| 质量与交付 | [`tests`](../tests)、[`scripts`](../scripts)、[`.github/workflows`](../.github/workflows) | 测试、构建预检、多平台发布 |

## 2. 启动与桌面服务

```mermaid
flowchart TD
    Entry["应用入口 / 产品配置"] --> Main["src/main.ts"]
    Main --> WebMain["web.main.ts"]
    WebMain --> FS["file / vscode-file Provider"]
    WebMain --> UserFS["vscode-userdata Provider"]
    WebMain --> Services["Workbench 服务"]
    FS --> IPC["Tauri invoke"]
    UserFS --> IPC
    Services --> IPC
    IPC --> Registry["lib.rs: generate_handler"]
    Registry --> Commands["commands/*.rs"]
    Commands --> State["Rust State / OS / crates"]
```

- [`src-tauri/src/lib.rs`](../src-tauri/src/lib.rs)：注册 Tauri 插件、共享状态、命令，初始化用户数据目录、数据库、备份和本地服务。新增 IPC 命令必须同时核对实现与 `generate_handler!`。
- [`web.main.ts`](../src/vs/workbench/browser/web.main.ts)：创建 Workbench 服务，注册文件与用户数据 provider。
- [`TauriFileSystemProvider`](../src/vs/platform/files/browser/tauriFileSystemProvider.ts) 与 [`TauriUserDataProvider`](../src/vs/platform/files/browser/tauriUserDataProvider.ts)：将 VS Code 的 URI/文件模型映射到桌面 IO。
- [`TauriStorageDatabase`](../src/vs/workbench/services/storage/browser/tauriStorageDatabase.ts)：将 Workbench 状态存储接入 Rust storage 命令。

## 3. Rust 核心依赖

根 [`Cargo.toml`](../Cargo.toml) 声明 23 个 workspace 成员（21 个 `crates/sidex-*` 库、Tauri 应用及 Extension SDK）。`extensions-rust` 是另一个独立 workspace。下表按职责整理，**成员关系不等于运行时已经接入**。

| 功能域 | Cargo 库 | 桌面接入 / 关键命令 |
| --- | --- | --- |
| 文本与语法 | `sidex-text`、`sidex-syntax`、`sidex-textmate` | `text.rs`、`syntax.rs`、`textmate.rs` |
| 语言智能 | `sidex-lsp` | `lsp.rs`、`extension_wasm.rs` |
| 文件与工作区 | `sidex-workspace` | `fs.rs`、`index.rs`、`search.rs`、`watch.rs` |
| Git | `sidex-git` | `git.rs` |
| 终端 | `sidex-terminal` | 当前注册的 `terminal.rs` 使用桌面 PTY 实现；该库是 workspace 成员，但不是当前 Tauri 的直接 Cargo 依赖 |
| 扩展 | `sidex-extensions`、`sidex-extension-api` | `extensions.rs`、`extension_platform.rs`、`ext_api.rs` |
| 主题与键位 | `sidex-theme`、`sidex-keymap` | `theme.rs`、`keymap.rs` |
| 设置及用户资料 | `sidex-settings`、`sidex-profiles`、`sidex-auth` | `settings.rs`、`profiles.rs`、`auth.rs`、`backup.rs` |
| 持久化 | `sidex-db` | `db_state.rs`、`storage.rs` |
| 远程开发 | `sidex-remote` | `remote.rs` |
| 调试与任务 | `sidex-dap`、`sidex-tasks` | `debug.rs`、`tasks.rs` |
| 更新 | `sidex-update` | `updater.rs` |
| AI 与上下文 | `sidex-agent`、`sidex-context` | `agent.rs`、`context_format.rs` |
| 扩展开发接口 | `sidex-extension-sdk` | `wit/world.wit`、`extensions-rust` |

经 [`src-tauri/Cargo.toml`](../src-tauri/Cargo.toml) 和各库 `Cargo.toml` 确认，关键内部 Cargo 依赖包括：

```mermaid
flowchart TD
    Tauri["Tauri 应用"] --> LSP["sidex-lsp"]
    Tauri --> Syntax["sidex-syntax"]
    Tauri --> Work["sidex-workspace"]
    Tauri --> Agent["sidex-agent"]
    Tauri --> API["sidex-extension-api"]
    LSP --> Text["sidex-text"]
    Syntax --> Text
    Work --> Theme["sidex-theme"]
    Agent --> Context["sidex-context"]
    API --> Ext["sidex-extensions"]
```

此图仅展示库之间的主要收敛关系；JSON 包含 Tauri 声明的全部 20 项内部直接依赖。

## 4. 扩展市场与运行时

### 4.1 搜索和安装

```mermaid
flowchart TD
    UI["Extensions: Marketplace"] --> Gallery["extensionGalleryService"]
    Gallery --> Route["marketplaceQuery"]
    Route --> Req["BrowserRequestService"]
    Req --> Proxy["proxy_request_full / Rust HTTP"]
    Proxy --> Primary["SideX Marketplace Worker"]
    Proxy --> Fallback["Open VSX fallback"]
    Primary --> Registry["Open VSX"]
    Primary --> MS["Visual Studio Marketplace"]
    Fallback --> Registry
    Gallery --> Install["扩展安装与扫描"]
    Install --> Host["ExtensionPlatformSupervisor"]
```

| 关注点 | 代码定位 |
| --- | --- |
| 服务地址初始配置 | [`index.html`](../index.html)：默认绝对 HTTPS gallery URL |
| 旧 URL 归一化、主地址失败回退 | [`marketplaceQuery.ts`](../src/vs/platform/extensionManagement/common/marketplaceQuery.ts) |
| 请求及 JSON 响应解析 | [`extensionGalleryService.ts`](../src/vs/platform/extensionManagement/common/extensionGalleryService.ts) |
| 原生 HTTP 请求桥 | [`requestService.ts`](../src/vs/workbench/services/request/browser/requestService.ts)、[`proxy.rs`](../src-tauri/src/commands/proxy.rs) |
| 云端双上游查询、合并及兼容映射 | [`worker.ts`](../infrastructure/marketplace-proxy/src/worker.ts)、[`gallery.ts`](../infrastructure/marketplace-proxy/src/gallery.ts)、[`merge.ts`](../infrastructure/marketplace-proxy/src/merge.ts) |
| 下载、扩展目录、安装 | [`extensions.rs`](../src-tauri/src/commands/extensions.rs)、[`extension_platform.rs`](../src-tauri/src/commands/extension_platform.rs) |

诊断日志：`[SideX-Marketplace]`（查询、有效 URL、状态、Content-Type、字节数、耗时）。如果出现 `Unexpected token '<'`，优先确认实际请求是否被错误映射为应用 HTML，而非扩展 JSON。默认市场可按限定规则回退到 Open VSX，定制市场不应被随意重定向。云端代理实际部署和网络可达性仍需真机验证。详细说明见 [MARKETPLACE_TROUBLESHOOTING.md](MARKETPLACE_TROUBLESHOOTING.md)。

### 4.2 扩展宿主

```mermaid
flowchart TD
    Contribution["tauriExtensionHost.contribution"] --> Client["extensionPlatformClient"]
    Client --> Supervisor["ExtensionPlatformSupervisor"]
    Supervisor --> Scan["manifest discovery"]
    Supervisor --> Node["Node host / host.cjs"]
    Supervisor --> WASM["Wasmtime runtime"]
    Node --> JS["VS Code 兼容 JS 扩展"]
    WASM --> Native["Rust/WASM 扩展"]
    Native --> SDK["Extension SDK / WIT"]
    Contribution --> Features["Monaco language providers"]
```

主要桥接：[`tauriExtensionHost.contribution.ts`](../src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts)、[`extensionPlatformClient.ts`](../src/vs/workbench/contrib/extensions/browser/extensionPlatformClient.ts)、[`tauriExtensionHostBridge.ts`](../src/vs/workbench/contrib/extensions/browser/tauriExtensionHostBridge.ts)。后端通过 [`ext_host.rs`](../src-tauri/src/commands/ext_host.rs) 与 [`extension_wasm.rs`](../src-tauri/src/commands/extension_wasm.rs) 启动/调用宿主。

Node 扩展的运行依赖与 Rust/WASM 组件资源须分别检查；开发机器能够启动 Node 不表示安装包中也包含它。`extension_diagnostics.rs` 及前端的扩展 runtime 统计可用于定位激活失败和耗时。

## 5. TypeScript / JavaScript 语言能力

```mermaid
flowchart TD
    Gesture["F12 / 引用 / 补全 / Hover"] --> Provider["Monaco provider"]
    Provider --> Select["扩展平台选择后端"]
    Select --> Node["Node TS 扩展"]
    Select --> Native["WASM TypeScript 扩展"]
    Node --> Legacy["tsserver"]
    Native --> Oxc["Oxc 本地语法与诊断"]
    Native --> TSRS["TSRS LSP，可选"]
    Native --> Legacy
    TSRS --> LSP["sidex-lsp / stdio"]
    Legacy --> Result["位置、诊断等返回值"]
    LSP --> Result
    Result --> Editor["编辑器更新 / 打开目标"]
```

| 模块 | 职责 |
| --- | --- |
| [`tauriExtensionHost.contribution.ts`](../src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts) | 注册 definition、references、completion 等 provider；同步文档及映射返回坐标 |
| [`extension_wasm.rs`](../src-tauri/src/commands/extension_wasm.rs) | `wasm_provide_*`、文档同步、`__sidex.tsserver` / `__sidex.tsrs` 宿主分发 |
| [`typescript-language-extension/src/lib.rs`](../extensions-rust/typescript-language-extension/src/lib.rs) | TS/JS 扩展入口、语言功能、tsserver 兼容响应解析 |
| [`syntax.rs`](../extensions-rust/typescript-language-extension/src/syntax.rs) | Oxc 解析与语义相关诊断 |
| [`tsrs.rs`](../extensions-rust/typescript-language-extension/src/tsrs.rs) | TSRS 请求与 LSP 结果转换 |
| [`sidex-lsp`](../crates/sidex-lsp) | LSP 客户端、进程传输、文档同步、位置转换 |

**运行条件：** 当前本地待提交实现默认自动选择可用的 TSRS，native 组件成功加载后优先使用，并在自动模式下回退 tsserver。TSRS 需可用可执行文件（`SIDEX_TSRS_BINARY` 或可发现的 `tsrs`）；tsserver 由 `crates/sidex-lsp/src/tsserver.rs` 负责原生 URI、协议和工作区根，JS 运行资源由 postbuild 打包，仍需可用 Node 可执行文件。Oxc 本地解析不等同于完整 TypeScript 类型检查。真实依赖跳转及剩余安装包验收见 [TS_NAVIGATION_FIX.md](ts/TS_NAVIGATION_FIX.md)。

跳转故障排查顺序：provider 是否注册 → 文档 URI、版本与文本是否同步 → 后端实际选择/启动 → definition/references 响应结构及路径 → 行列与 URI 转换。注意 UTF-16 坐标、未保存文件、多工作区和跨文件引用。进一步设计见 [TS 文档](ts/README.md)、[OXC 迁移](ts/OXC_MIGRATION.md)。

## 6. 文件、搜索、Git、终端、调试

| 用户操作 | 前端入口 | 后端实现 / 数据依赖 |
| --- | --- | --- |
| 资源管理器、打开/保存 | `tauriFileSystemProvider.ts` | `commands/fs.rs`、`commands/watch.rs`、OS 文件系统 |
| 全局搜索 | `tauriSearchService.ts` | `commands/search.rs` → `sidex-workspace::search` |
| 工作区文本索引 | Workbench 索引功能 | `commands/index.rs` 自身维护倒排与 trigram 索引；`sidex-workspace` 另有工作区索引模块 |
| 源代码管理 | [`git.contribution.ts`](../src/vs/workbench/contrib/scm/browser/git.contribution.ts) | `commands/git.rs` → `sidex-git` |
| 终端 | [`tauriTerminalBackend.ts`](../src/vs/workbench/contrib/terminal/browser/tauriTerminalBackend.ts) | `commands/terminal.rs` → PTY、进程和输出事件 |
| 调试 | [`tauriDebugAdapterService.ts`](../src/vs/workbench/contrib/debug/tauri/tauriDebugAdapterService.ts) | `commands/debug.rs` → `sidex-dap` |
| 任务 | Workbench Tasks | `commands/tasks.rs`、`sidex-tasks` |
| 远程连接 | Workbench Remote | `commands/remote.rs`、`sidex-remote` |

共用边界：文件变化通知、工作区路径、缓存失效、取消/超时、进程生命周期。新增文件操作接口还应检查文件监视器、SCM 刷新和索引是否一致。

## 7. SideX Chat、上下文索引和内置代码图谱

```mermaid
flowchart TD
    UI["SideX Chat"] --> Service["sidexChatService / localServer"]
    Service --> Go["Go 本地服务"]
    Service --> IPC["Tauri commands"]
    IPC --> Agent["sidex-agent"]
    Agent --> Index["IncrementalIndexer / FileCache"]
    Index --> Chunks["AST chunks"]
    Chunks --> Graph["CodeGraph"]
    Chunks --> Search["检索 / 排序"]
    Graph --> Expand["关系邻域扩展"]
    Search --> Assemble["上下文预算与组装"]
    Expand --> Assemble
    Assemble --> Agent
```

关键源文件：

- [`sidexChatService.ts`](../src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts)、[`localServer.ts`](../src/vs/workbench/contrib/sidexChat/browser/localServer.ts) 与 [`server.rs`](../src-tauri/src/server.rs)：Chat、本地服务连接与生命周期。
- [`crates/sidex-agent/src/tools/context.rs`](../crates/sidex-agent/src/tools/context.rs)：增量索引、构建图、检索及拼装上下文。
- [`crates/sidex-context/src/graph/mod.rs`](../crates/sidex-context/src/graph/mod.rs)：`GraphNode`、`Edge`、`CodeGraph`、邻居查询及多层邻域。
- [`builder.rs`](../crates/sidex-context/src/graph/builder.rs)、[`expansion.rs`](../crates/sidex-context/src/graph/expansion.rs)：从代码 chunks 构建和扩展关系。
- [`chunker`](../crates/sidex-context/src/chunker)、[`search`](../crates/sidex-context/src/search)、[`embeddings`](../crates/sidex-context/src/embeddings)：代码切分、检索、向量化。

注意区分：本 `docs/` 图谱是人工核实的项目架构层知识图谱；`sidex-context::CodeGraph` 是应用运行时的代码关系图。当前文档 JSON 并非运行时索引格式，也不会自动载入数据库。

## 8. 用户设置、数据与百度云备份

```mermaid
flowchart TD
    Settings["左下角设置 / Preferences"] --> Panel["SidexSettingsPanel"]
    Panel --> Pref["Editor / Keybindings / Import / Reset"]
    Panel --> Backup["Baidu Backup section"]
    Pref --> Local["用户配置文件 / Storage"]
    Backup --> Client["backupPlatformClient"]
    Client --> Cmd["commands/backup.rs"]
    Cmd --> Runtime["sidex-settings::backup::runtime"]
    Runtime --> Snapshot["快照与加密"]
    Local --> Snapshot
    Runtime --> Key["OS Keyring"]
    Runtime --> Broker["OAuth Broker"]
    Snapshot -. "V2 云端待接入" .-> Netdisk["百度网盘"]
    Broker --> Netdisk
```

| 数据或能力 | 权威入口 | 边界 |
| --- | --- | --- |
| 用户配置与快捷键 | `TauriUserDataProvider` / `UserData/User/settings.json`、`keybindings.json` | 用户数据目录与工作区配置分开 |
| Workbench 状态 | `TauriStorageDatabase`、`sidex_storage.db` | SQLite 持久化 |
| Rust 业务状态 | `sidex-db`、`sidex_state.db` | 与 Workbench 存储用途不同 |
| Preferences | [`generalSection.ts`](../src/vs/workbench/contrib/sidexChat/browser/settings/sections/generalSection.ts) | 打开原生设置/快捷键、VS Code 导入、重置对话；最新 `preferencesActions.ts` 与 `preferencesImport.ts` 尚为本地待提交工作 |
| 备份管理 | [`backupSection.ts`](../src/vs/workbench/contrib/sidexChat/browser/settings/sections/backupSection.ts)、[`backupPlatformClient.ts`](../src/vs/workbench/contrib/sidexChat/browser/settings/backupPlatformClient.ts) | 用户授权及 V2 覆盖；云端操作暂时禁用 |
| 跨平台数据位置 | [`app_dirs.rs`](../src-tauri/src/app_dirs.rs) | 数据目录解析及旧位置迁移 |
| 凭据管理 | [`commands/backup.rs`](../src-tauri/src/commands/backup.rs) | OS 安全凭据库；日志、图谱、备份不能直接记录密钥或 token |

备份后端在 [`crates/sidex-settings/src/backup`](../crates/sidex-settings/src/backup) 内分为 `snapshot`、`runtime`、`scheduler`、`baidu`、`v2` 和 `v2_archive`；独立 [`OAuth Broker`](../tools/baidu-backup-broker) 承担服务端授权交互。V1 单文件实现已移除，V2 云端上传和恢复暂时禁用，离线事务已验证。更完整的协议与数据范围见 [BAIDU_NETDISK_BACKUP_DESIGN.md](BAIDU_NETDISK_BACKUP_DESIGN.md)。

## 9. 构建、测试与交付关系

```mermaid
flowchart TD
    Commit["固定 checkout commit"] --> Setup["npm install / npm run setup"]
    Setup --> Preflight["release tests / 资源预检"]
    Preflight --> Front["Vite 前端构建"]
    Commit --> Components["Rust WASM 扩展构建"]
    Front --> Bundle["Tauri build"]
    Components --> Bundle
    Bundle --> Packages["macOS / Windows / Linux 安装包"]
    Packages --> Smoke["安装后的功能冒烟"]
```

重点：发布流程应 checkout 对应触发提交；构建前核验命令实现/注册、宿主和扩展资源。`package.json` 的 `build` 内含 setup 和 release tests。工作流与真实构建产物仍须分别核验，不能以文档图谱推断 CI 或安装包已通过。

| 测试入口 | 主要覆盖 |
| --- | --- |
| `npm run test:release` | [`tests/release`](../tests/release)：命令注册、资源、发布 checkout、文件预览 |
| `npm run test:marketplace` | [`tests/marketplace`](../tests/marketplace)：路由、响应验证、失败回退 |
| `npm run test:backup` | [`tests/backup`](../tests/backup) + `sidex-settings` 备份 contract |
| `npm run test:void` | [`tests/void-parity`](../tests/void-parity)：参考 Void/VS Code 测试，覆盖编辑器、基础能力及部分平台服务 |
| `npm run test:native` | Rust LSP 与 TypeScript WASM 扩展测试，部分 TSRS 测试依赖原生可执行文件 |
| `npm run test:ts-navigation` | 实际 tsserver、特殊 URI、node_modules、pnpm、@types、未保存跨文件跳转和 WASM 解析 |
| `npm run test:all` | parity、TypeScript 通用测试和 Rust workspace 测试；应另行明确运行专项测试 |
| `npm run test:preferences` | 当前工作区新增 Preferences 测试，尚未提交 |
| `npm run test:p0` | 当前工作区新增性能与同步回归，尚未提交；先前存在 LSP 同步失败，不作为通过状态 |

测试范围映射与手动验收见 [Void parity matrix](parity/void-parity-matrix.md) 和 [smoke checklist](parity/void-smoke-checklist.md)。

## 10. 变更影响与性能排查索引

| 问题 / 改动 | 首查节点 | 下游影响 / 回归重点 |
| --- | --- | --- |
| 安装包启动错误 | `bootstrap`、`tauri`、`release` | 资源路径、命令注册、Node/WASM 宿主、用户数据初始化 |
| 扩展搜索失败 | `gallery`、`request`、`marketplace_worker` | Content-Type/JSON、主地址、限定回退、下载和安装 |
| 引用跳转或找定义 | `ext_front`、`wasm_host`、`ts_extension`、`tsrs`、`tsserver` | provider、URI、UTF-16、版本、跨文件及未保存文件 |
| 大项目卡顿 | `files`、`search`、`sidex-workspace`、`context_graph` | 监视器去重、增量索引、取消、内存上限、缓存失效 |
| 打字触发高开销 | `ext_front`、`oxc`、`sidex-lsp` | 重复全文同步、解析频率、过期诊断、锁竞争；实测后再优化 |
| Git 刷新慢 | `git_ui`、`sidex-git`、`files` | 多仓库、递归扫描、文件监视器事件合并 |
| 插件启动慢 | `ext_supervisor`、`node_host`、`wasm_host` | 扫描、激活并发、阻塞初始化和 profile 统计 |
| 设置导入错误 | `preferences`、`files`、`app_data` | JSONC、用户/工作区范围、配置合并、备份与回滚 |
| 备份阻塞/失败 | `backup_ui`、`backup`、`baidu_broker` | 上传重试、调度重叠、凭据权限、加密快照恢复 |
| AI 上下文不准确 | `sidex-agent`、`context_graph` | 索引增量更新、邻域扩展、检索预算、文件增删改 |

这些是从依赖关系导出的排查优先级和风险点，不代表已经测得性能瓶颈或确认所有缺陷存在。

## 11. 结构化数据使用与维护

JSON 格式：

- `nodes[]`：`id`、`kind`、`label`、`paths`；可选 `status`、`runtimePaths`、`url`。
- `edges[]`：`source`、`target`、`relation`、`evidence`。`cargo_dependency` 是清单中声明的直接依赖，`ipc` 是跨边界调用，`verifies`/`verifies_subset` 表示测试覆盖范围，不表示测试已通过。
- `baseline`：记录工作区基线与范围。`local_pending` 表示仅存在于当前待提交工作区的节点。

在仓库根目录可查找某个节点及其双向关系。例如：

```sh
node --input-type=module -e 'import fs from "node:fs"; const g=JSON.parse(fs.readFileSync("docs/project-knowledge-graph.json","utf8")); console.log(g.nodes.find(n=>n.id==="ts_extension")); console.table(g.edges.filter(e=>e.source==="ts_extension"||e.target==="ts_extension"))'
```

维护原则：每次新增主要模块、改变 IPC 注册、替换语言后端或外部服务时，先补充验收测试，再实现功能，最终同步更新图谱节点、关系和证据路径。删除或重命名模块时同时清理旧关系。可通过 Git diff 审查图谱变化，避免将规划中的功能标成已上线功能。

关联文档：[架构总览](../ARCHITECTURE.md)、[项目开发规则](../AGENTS.md)、[测试计划](../TEST_PLAN.md)、[扩展 API 覆盖](../EXTENSION_API_COVERAGE.md)。

当前待提交的编辑体验 P0 首批实现与验收缺口见 [EDITOR_P0_IMPLEMENTATION.md](EDITOR_P0_IMPLEMENTATION.md)。结构化图谱的 `highlighting_pending`、`cli_pending`、`vsix_pending` 节点对应这三条新增本地链路，其状态并非已发布或完整验收通过。

百度云备份 V2 的离线 manifest、加密内容块与恢复事务模块已新增到本地工作区（`backup_v2_pending`），完整云端对象传输与桌面来源/恢复适配仍待实现，详见 [BAIDU_NETDISK_BACKUP_V2.md](BAIDU_NETDISK_BACKUP_V2.md)。
