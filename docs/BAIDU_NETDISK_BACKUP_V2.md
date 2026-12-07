# SideX 百度网盘全量配置备份 V2：实施与验收手册

状态：2026-12-07 `fix-vue` 已接入 V2 配置云端备份代码（显示名称、安全设置、快捷键和 Snippets），真实账号端到端验证仍需 OAuth 服务配置。V2 插件对象、工作区及其他资源的完整云端备份仍未开放。按用户确认直接移除 V1 实现，仅保留 V2；[部署说明](BAIDU_NETDISK_BACKUP_DESIGN.md) 提供授权和当前能力说明。以下 2026-11-30 实施记录为历史进度，不代表当前配置备份状态。

### 当前实现进度（2026-11-30）

- `backup/v2.rs`：安全类型配置采集、插件清单与流式 SHA-256 文件摘要、Snippets、Profiles、限定 MCP/Hook 定义、Rules/Skills、选择的工作区及布局/provider 元数据适配器、V2 候选合并。保留可迁移配置规则，移除 V1 快照构建和恢复分支。
- `backup/v2_archive.rs`：加密本地归档、4MiB 内容块、完整性校验、选择类别、预览绑定当前文件摘要、同卷暂存和进程内提交失败回滚。17MiB 插件测试验证 V1 信封限制之外的内容。测试示例 `backup_v2_driver.rs` 仅面向临时合成数据，不是产品 CLI；不会读取真实凭据和连接百度。
- `backupPlatformClient.ts`、`commands/backup.rs`：新增受控 `backup_coverage`，分类预览 IPC 参数契约完成，云端尚未开放分类恢复。
- **未完成**：V2 百度对象上传、下载、提交 manifest、历史列表和重试/跨设备完整连接；真实桌面来源适配器（Linux 拆分路径、Profiles 关联、真实插件启用状态、provider/布局数据库和工作区映射）；完整配置 schema、插件版本/平台校验、未知扩展数据安全分类、启动崩溃后的事务日志恢复、真实宿主停用与审查确认。当前设置类型、MCP/Hook/快捷键只支持受控子集，`profiles`、`layout`、`models` 等部分资源先进入审查区，并非已完成真实设备应用。V2 云端 tick 和恢复显式拒绝，防止把不含完整对象的 manifest 当成成功备份；桌面不再支持 V1；真实云端上传、历史列表和恢复暂时禁用。不得以离线通过替代真实设备验收。

首轮实现后：`npm run test:backup:v2` 22/22 通过。V1 移除前曾通过其 16 项测试，现已移除旧格式和单文件 worker 专属用例，保留 OAuth、调度、凭据、分块传输等共用测试；V2 原 22 项断言不变。下面 RED 表为实施前历史记录，仍保留作 TDD 证据。

V1 移除后的验证：新增 `backup_v2_only_contract.rs` 5 项通过（其中默认 V2、拒绝旧格式、V2 上传目录三项先 RED 后 GREEN，另验证历史本地文件保留和错误密码/损坏归档拒绝写入）。`npm run test:backup` 共 38/38 通过，`npm run build` 通过。桌面 `cargo check -p sidex --locked` 在当前环境仍因系统 GLib 开发库缺失失败，尚未完成安装包验收。旧版源码删除不包含用户本地或网盘备份文件删除。

## 1. 目标与完成定义

在同一账号授权下，用户选择启用 V2 后，SideX 自动备份可迁移的全部用户配置、插件文件及工作环境，并允许新设备按类别完整恢复，不依赖插件仍存在于市场。V2 不等同于备份整块磁盘：凭据、私人工作区源码、缓存、历史会话、暂存文件和设备绑定状态默认不上传。

完成条件：真实文件和配置可从独立设备恢复、真实使用的路径与服务接入、仅 V2 快照可恢复、自动增量触发、恢复预览不写盘、冲突与跨平台处理、故障回滚、执行型内容独立审查、全部测试原断言通过、安装包及真实百度授权/上传/下载验收。仅 schema 或 UI 通过不能宣称完成。

## 2. 当前实现与实际数据源

现状：`BackupRuntime::portable_snapshot()` 直接调用 V2 capture；默认安全范围为 settings、keybindings、snippets，用户显示名称随快照收集。其余类别等待真实桌面来源适配与明确选择，禁止把整个用户目录、数据库、凭据库或外部目录直接打包。

| 分类 ID | 当前权威来源 / 定位 | V2 采集、恢复要求 |
| --- | --- | --- |
| `settings` | `UserData/User/settings.json`；`commands/settings.rs` | 注册的可迁移用户设置、语言级 override、插件自定义设置；保持 JSONC 语义与无关本地字段 |
| `keybindings` | `UserData/User/keybindings.json` | 完整键位、when、命令参数及移除条目；本地冲突保留，执行型命令或参数另审查 |
| `snippets` | `UserData/User/snippets` 以及各 profile 的 `snippetsHome` | 文件名、内容与 JSONC 语义；合并冲突、不误删本地文件 |
| `extensions` | `sidex_extensions::paths::user_extensions_dir()`；平台扫描/启用服务 | 扩展 ID、版本、目标平台、启用状态、实际文件树及内容摘要；保留本地 VSIX 解包资源、二进制和可执行位，不依赖市场重新下载 |
| `extensionStorage` | `sidex_extensions::paths::global_storage_dir()`（`data/User/globalStorage`）；各 profile 的扩展存储；Workbench `IStorageService` | 仅通过显式 schema/选择的安全数据适配器迁移，不能复制任意插件数据库或未知敏感文件；分类报告未覆盖数据 |
| `profiles` | `<app-data>/UserData/profiles.json`、`profile-associations.json`；`src/vs/platform/userDataProfile/common/userDataProfile.ts` 对应各 profile 资源 | 稳定 ID、名称、继承标志、独立 settings/keybindings/snippets/扩展关联和配置档案数据；跨设备重建 URI |
| `mcp` | `<app-data>/mcp-servers.json`；`commands/mcp.rs` | 服务名、传输类型、无凭据的 URL 和可迁移定义；环境变量值不备份，恢复需单独审查才允许连接 |
| `hooks` | `<app-data>/hooks.json`；`commands/hooks.rs` | 定义、匹配条件、事件、原期望启用状态；恢复时 `enabled=false`，再次确认后才激活 |
| `models` | `sidex.models.custom`、`sidex.models.enabled` 等设置；`commands/providers.rs` 的 provider 非秘密 base URL 元信息 | 模型列表、名称、启用/默认模型、服务地址；禁止读取 API Key/OAuth，目标端重新授权 |
| `agents` | `sidex.agents.*`、`sidex.tab.*` 等注册设置，`agentsSection.ts`、`tabSection.ts` | 交互、偏好和模型选择；Agent 自定义定义经来源注册及安全分类，不继承设备信任或自动审批 |
| `rules` | 用户规则 `~/.sidex/rules`（旧路径）；项目 `.sidex/rules`；`rulesSection.ts` | 用户及选定项目的 `.md/.mdc`，不扫描其他项目；导入内容先审查再加载 |
| `skills` | 项目 `.sidex/skills` 包含独立 `.md` 或目录里的 `SKILL.md`；`crates/sidex-agent/src/skills.rs` | 按来源登记完整技能定义和明确选择的配套数据文件，不自动执行脚本或激活技能 |
| `workspaces` | Workbench 最近工作区、`profile-associations.json`、选定 `.code-workspace` / `.vscode/settings.json` / `.sidex` 配置；`workspacesService.ts` | 逻辑工作区 ID、显示名、配置、规则和技能、Profile 关联；不复制源码、`.git`、构建输出或绝对路径；恢复前映射到用户选定的目标目录 |
| `layout` | `sidex.windowState` 和 Workbench LayoutStateKeys；`sidex_storage.db` 的限定 scope/key；`commands/window.rs`、`tauriStorageDatabase.ts` | 可迁移的分栏、侧边栏位置、面板位置/显示状态等；窗口尺寸或坐标仅经设备适配，不覆盖无关本地状态；不整库复制 |

终端主题、字号、滚动缓冲等非敏感设置进入 `settings`；指定 Shell 的具体二进制路径、环境变量值、历史命令和 SSH 配置不自动迁移。MCP/Hooks/Rules/Skills 的可执行或含秘密字段需要独立审查；不可在恢复事务中运行任何命令或连接服务。

Linux 的配置目录和扩展目录不同，macOS/Windows 又可能同根。实现必须从已有路径 resolver 传入明确 `BackupSources`，不能硬编码当前开发机或把 `.sidex` 当作唯一位置。测试使用独立临时根，其中 `extensions`、`data/User/globalStorage`、`rules`、`skills` 分别代表已注入的来源，不能读取真实 HOME。Profiles 按 `userRoamingDataHome` 解析 `UserData/User/profiles/<id>`；注册表位置为 `UserData/profiles.json`，不要混用。

## 3. 数据结构与兼容性

所有新快照默认使用 schema_version 2 和 V2 capture；`backup/state.json` 只保留 V2 选项和共用 OAuth/调度状态。旧版自动备份开关不继承；用户确认 V2 范围后方可启用未来云端功能。`merge_restore` 仅接受完整合法的 V2 manifest，旧版快照明确拒绝。旧本地与网盘备份文件保留原样，不迁移、不删除。

V2 manifest 采用结构化 JSON，`profile`、`settings`、`keybindings`、`extensions` 为基础字段；新增 `snippets`、`profiles`、`mcp`、`hooks`、`models`、`rules`、`skills`、`workspaces`、`layout`、`extensionStorage`、`files`。Agent/Rules 等普通偏好保存在安全的 `settings` 键，定义文件位于各分类。每个必填 section 即使没有内容也使用空集合。恢复合并输出是候选数据或事务计划，不代表已落盘。

```json
{
  "schema_version": 2,
  "profile": {"name": "Alice"},
  "settings": {"editor.fontSize": 14, "terminal.integrated.fontSize": 15},
  "keybindings": [],
  "extensions": [{"id": "sample.formatter", "version": "2.1.0", "enabled": true}],
  "snippets": {}, "profiles": [], "mcp": [], "hooks": [],
  "models": {}, "rules": {}, "skills": {}, "workspaces": [],
  "layout": {}, "extensionStorage": {}, "files": []
}
```

`files[]` 使用 `category`、逻辑 `path`、`size`、`sha256`，可附加文件 mode/平台和密文对象引用；路径以已注册来源为根，不将设备绝对路径上传。小型普通 JSON 由 manifest 表达，插件大文件通过内容对象存储，不能全部 base64 放进 V1 16MiB JSON 信封。对象流式处理、分块上传、校验、完成后再提交 manifest；独立加密对象使用现有经审核的认证加密实现、独立随机 nonce 和身份绑定，不复用同一密钥下 nonce。跨账号或备份密码不去重；未提交对象不视为有效快照。具体云端传输须沿用已经验证的 Baidu upload plan，并在真实 API 测试确认限制后调整，不在本阶段假定新的平台配额。

安全分类：已注册键的类型/范围验证、敏感键递归排除、未知扩展存储使用显式 schema 或用户选择的允许字段；不可仅依赖名称关键词过滤。对任意文本或二进制不能承诺识别全部秘密；默认不采集私人或未知 opaque 数据，显示排除理由及人工审阅选项。日志只包含分类、大小、阶段、耗时、错误码，不包含原始配置或凭据。

## 4. 自动增量备份流程

```mermaid
flowchart TD
    Event["启动 / 配置文件变更 / 手动备份"] --> Collect["按类别采集与过滤"]
    Collect --> Compare["规范化摘要与文件 SHA-256"]
    Compare --> Changed{"发生可备份变更"}
    Changed -->|否| Idle["不上传"]
    Changed -->|是| Stage["构建密文 manifest 和内容块"]
    Stage --> Upload["上传缺失对象"]
    Upload --> Commit["验证并提交快照"]
    Commit --> State["更新成功状态和历史"]
```

- 复用共用单任务调度、防抖、重试、绑定账号 generation 和本地密文暂存；新增文件通知只标记 dirty，后台限并发哈希、以大小及 mtime 缓存作为提示，内容摘要作为最终依据；不可每 15 秒全文遍历所有扩展目录。
- 唯有完成了全部对象的校验和 manifest 提交才标为成功；网络失败继续重试，不覆盖已成功历史。新增、修改、删除资源均改变摘要；缓存或临时文件不触发备份。
- 不跟随 symlink/junction 到来源外、不遍历任意目录或源码；文件数、大小、并发、磁盘空间和取消限制明确；在配置、插件安装、Profile 状态变化时取得一致快照，读取不一致时重试。

## 5. 恢复事务和冲突策略

```mermaid
flowchart TD
    Select["选择历史快照与类别"] --> Verify["下载并验证、解密、schema 校验"]
    Verify --> Preview["预览变更、版本、冲突、工作区映射"]
    Preview --> Confirm{"用户确认且本地基线仍一致"}
    Confirm -->|否| Exit["不写入 / 重新预览"]
    Confirm -->|是| Staging["同卷暂存、内容校验、旧状态日志"]
    Staging --> Apply["逐资源提交"]
    Apply --> Success{"全部提交成功"}
    Success -->|否| Rollback["回滚旧配置与文件"]
    Success -->|是| Review["刷新配置 / 插件和执行型内容审查"]
```

| 分类 | 默认冲突处理与提交行为 |
| --- | --- |
| settings、models、agents | 用户选中的远端安全键覆盖对应本地键；未选中及凭据键不动；provider 按 ID 合并并保留本地其他 provider |
| keybindings | 保留本地冲突键位；新非冲突项保留 when、args 及语义；危险命令/参数另行审查 |
| snippets / profiles / plugin storage | 按文件或逻辑 ID 合并，冲突显示双方版本，未涉及资源不删除 |
| extension files | 检查 ID/版本/目标平台/引擎，暂存完整内容树并校验；保留旧版本供回滚；新安装先处于禁用待审查状态，原期望启用状态单独记录，审查后恢复 |
| MCP / Hooks | MCP 定义暂存在 review 区而非活动配置，Hook 文件可恢复但默认 disabled；通过独立审查才连接/运行 |
| Rules / Skills | 恢复到隔离 review 区并记录来源，审查后才发布到运行时实际目录；拒绝自动触发或载入为 Agent 指令 |
| workspaces | 使用逻辑 ID 和目标端用户选择目录映射；未映射不写入；不修改项目源码；映射后仅应用获准配置 |
| layout | 合并安全布局字段并适配屏幕；保留无关本地状态 |

预览结果绑定账号、snapshot ID、选择类别、映射、当前配置/文件摘要、过期时间；确认操作只接收 `restoreId`，不能替换已审查的内容。使用同卷暂存、事务日志、回滚副本、原子改名及进程崩溃后的恢复检查点。对于多个磁盘/数据库不存在简单的一次 rename 原子性，必须实现可恢复的补偿事务和启动恢复，错误不能伪装成成功。应用前暂停备份、插件宿主和相关写入服务，成功后刷新 provider、Profile、设置、布局与扩展扫描；恢复操作不得在下载或 preview 阶段启动扩展、MCP、Hooks 或 Skills。

## 6. 实现模块与任务顺序

| 任务 | 主要代码位置（计划） | 验收 |
| --- | --- | --- |
| BK2-01 | `crates/sidex-settings/src/backup/snapshot.rs` 与 V2 schema 模块 | 版本兼容、覆盖策略、纯合并、凭据排除 |
| BK2-02 | `backup/runtime.rs`、新增 `sources` 适配器 | 真实配置来源、多 Profile、Snippets、MCP/Hooks、Rules/Skills |
| BK2-03 | `sidex-extensions` 与 Workbench 扩展管理、storage adapters | 文件内容、版本/启用状态、安全自定义状态、17MiB 二进制 |
| BK2-04 | `commands/providers.rs`、`profiles.rs`、`window.rs`、Workbench storage/workspaces | 非秘密 provider 元数据、工作区映射、布局 |
| BK2-05 | `scheduler.rs`、`baidu.rs`、V2 内容对象及未来发布模块 | 加密流式分块、去重、离线重试、失败保留历史 |
| BK2-06 | `backup/runtime.rs`、独立 restore transaction 模块 | 预览、选择、冲突、校验、回滚、恢复后刷新 |
| BK2-07 | `commands/backup.rs`、`backupPlatformClient.ts`、`backupSection.ts` | 分类覆盖和恢复预览、排除统计、IPC 只返回必要数据 |
| BK2-08 | offline driver、旧测试、真实安装包 | 增量/完整恢复、跨平台、无真实秘密的离线验收、云端真机验收 |

前端 IPC 合同新增 `backup_coverage`，只返回 `{schemaVersion,categories:[{id,count,bytes,excluded}]}` 等受控元信息。`backup_preview_restore` 可额外传入 `categories` 和经校验的工作区映射，返回 `{restoreId,summary,reviewRequired}` 等摘要；`backup_confirm_restore` 接收预览 ID。既有调用不带 `categories` 时保持兼容。真实凭据、配置原文和插件文件不能通过这些摘要 API 暴露。

## 7. 可执行测试和初始 RED 结果

运行（项目根目录）：

```sh
npm run test:backup:v2    # 新验收：即使前一组失败也继续运行后一组
npm run test:backup       # 共用回归与 V2-only 验收
```

| 测试文件 | 内容 | 初次结果 |
| --- | --- | --- |
| [`backup_v2_contract.rs`](../crates/sidex-settings/tests/backup_v2_contract.rs) | 15 项实际 Rust runtime 采集及纯 restore 候选合并，包括插件摘要、配置、凭据、MCP/Hooks、模型、Agent、Profiles、Snippets、Rules/Skills、布局与工作区 | 1 PASS / 14 FAIL（当前无 V2；拒绝非法 V2 通过不代表完整校验已实现） |
| [`ui.test.mjs`](../tests/backup-v2/ui.test.mjs) | 2 项真实 TypeScript client IPC 调用契约 | 0 PASS / 2 FAIL（coverage 方法与分类预览参数未实现） |
| [`restore-transaction.test.mjs`](../tests/backup-v2/restore-transaction.test.mjs) | 5 项实际文件事务验收（工作区/布局/模型采集、17MiB 插件、预览过期、故障回滚、隔离执行型配置） | 0 PASS / 5 BLOCKED：尚无 offline driver；测试进程以失败退出，不算功能已执行验证 |
| [`test-backup-v2.mjs`](../scripts/test-backup-v2.mjs) | 跨组执行器 | 返回 1，符合测试先行 |

实施前总计 22 项：1 通过、16 功能合同失败、5 因 driver 缺失未到达实际事务断言（测试运行器统计为失败）。当时原 `npm run test:backup` 16/16 通过。当前进度见本文顶部；不得改动已经运行的测试断言来获得绿色状态。

### 7.1 离线事务 driver 合同

已新增 `crates/sidex-settings/examples/backup_v2_driver.rs`。该入口只接受测试临时数据根、stdin JSON 请求、stdout JSON 结果；内部调用 V2 收集与本地加密 restore transaction 模块，不自己复制文件伪造通过。桌面云端适配器尚未接入该事务。`fault` 仅为测试注入器，不得暴露为生产 IPC。

```sh
cargo build -p sidex-settings --example backup_v2_driver --locked
# 自定义 Cargo target 目录时传入实际生成位置：
SIDEX_BACKUP_V2_TEST_DRIVER=/path/to/backup_v2_driver npm run test:backup:v2
```

| command | 请求 | 返回 |
| --- | --- | --- |
| `capture` | `source, archive, categories, selectedWorkspaces?, adapter?`；`adapter` 是注入布局与 provider 非秘密元数据的假数据源 | `ok, manifest`；实际密文对象保存在 `archive` |
| `restore` | `target, archive, categories, confirm`，可测试 `fault:after_first_commit` | `ok, restoreId?, committed?, rolledBack?, activationPending?, pendingCategories?` |
| `confirm` | `target, archive, restoreId`；使用先前持久化且绑定基线的预览 | `ok`；本地改动时拒绝 |

每次测试创建并清理独立目录，绝不读取真实用户 HOME、凭据库或连接百度网盘；17MiB 字节文件用于验证超过 V1 信封限制的分块路径。当前 driver 已接入并执行上述断言；这验证离线边界，不代表真实云端传输已经实现。

### 7.2 发布前继续补充并执行的验收层

后续实现每个阶段前追加对应可执行边界测试：真实扩展启用状态适配器；对象缺失/校验失败/下载中断；断电事务恢复；同名 Profile 与跨平台不兼容插件；JSONC 保真；大型目录增量性能与取消；所有分类独立选择、只读 preview、映射确认；真实百度 OAuth 与跨设备完整恢复。不得将此处的计划列表算作已实现测试。共用回归、V2-only 验收及项目既有全量测试同样是发布门禁。
