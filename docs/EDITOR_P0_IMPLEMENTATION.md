# TS/JS 高亮、Shell CLI、VSIX：P0 首批实现记录

目标分支 `fix-ts`；当前为本地待提交工作区，2026-11-29。

## 已实现（待安装包验收）

- 内置 TS/TSX/JS/JSX TextMate 语法资源，离线生成元数据。使用真实 Oniguruma + TextMate 分词测试，构建后检查必要资源。
- 桌面程序处理单一文件或文件夹、`--goto FILE:LINE[:COLUMN]`、`--help`、`--version`。启动请求通过 Tauri 命令传入 Workbench，文件使用编辑器打开 API，目录进入 workspace provider。
- macOS/Linux 用户级 Shell Command 安装/卸载入口：`~/.local/bin/sidex`，不修改 shell 配置，不覆盖已有无关命令。用户需确保目录在 PATH 中。
- VSIX 安装入口：扩展面板、命令面板、资源管理器上下文菜单，使用原生文件选择器、已有 Rust 安装命令和 Workbench 扩展管理服务。安装支持多文件顺序处理，完成后提示重新加载。
- 本地 VSIX 升级采用临时目录完成提取后替换旧版本；安装失败保留旧版本，避免升级遗留旧文件。在阻塞任务中执行解压并记录 `[SideX-VSIX]` 日志。
- 全量回归发现既有 LSP 文档同步的三个 Unicode 失败；修复 UTF-8 边界及 LSP UTF-16 坐标，原有 6 个 `p0_document_sync` 测试全部通过。TSRS 协商 `textDocumentSync` 后仅在支持增量的服务端发送变更范围，原有 5 个 `p0_tsrs_wire` 测试全部通过。

## 测试先行记录

| 验收测试 | 初次执行 | 实现后 |
| --- | --- | --- |
| 离线 Grammar + 真实分词 | FAIL：缺少 TS grammar | PASS |
| 打包资源缺失检查 | FAIL：预检未阻止 | PASS |
| CLI 参数模块进入桌面入口 | FAIL：模块不存在 | PASS |
| CLI 参数解析（2 项） | FAIL：缺少实现 | PASS |
| CLI 安装冲突、重复安装与卸载 | FAIL：缺少实现 | PASS（Unix） |
| VSIX 桌面入口 | FAIL：菜单和本地桥接缺失 | PASS（静态集成检查） |
| VSIX 离线升级、失败保留旧版本 | FAIL：旧文件残留 | PASS |
| 既有 LSP 文档同步（6 项） | 3 PASS / 3 FAIL | 6 PASS |
| 既有 TSRS stdio 文档同步（5 项） | 3 PASS / 2 FAIL | 5 PASS |

运行：`npm run test:editor-p0`（需要 Node、Rust 工具链）。Windows 跳过 Unix symlink 语义测试。

## 未完成 / 尚不能视为验收通过

- TS 语义着色、复杂 TSX 场景、主题切换、输入延迟及安装包真机测试。
- CLI 进程间转发、`-n`/`-r` 精确窗口语义、Windows 安装器 PATH、等待关闭、CLI `--install-extension` 及多目标打开。
- VSIX 的完整平台与引擎兼容性校验、跨服务注册失败的回滚、实际激活验证、拖拽和依赖处理。
- 桌面 Rust 全量构建依赖 GTK/GLib/WebKit 等系统开发库；当前环境执行 `cargo check -p sidex --locked` 时因 `glib-2.0` / `gio-2.0` 缺失而未完成。不要把前端构建成功等同于桌面安装包成功。
- 旧 `npm run test:p0` 前端专项仍有 11 项已知失败，涵盖编辑同步队列、二进制文件传输和索引刷新；未修改原测试。P0 大文件性能测试尚不能标记通过。发布门禁未满足。

发布门禁仍然是完整测试通过后再推送，本文不声明上述未完成能力已发布。
