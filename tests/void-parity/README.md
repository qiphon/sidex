# Void → SideX 测试兼容性套件

## 基线和范围

上游：[voideditor/void](https://github.com/voideditor/void/tree/b3166e7ef2aefbdfeb139445fdf248a561b85d4d)，
固定提交 `b3166e7ef2aefbdfeb139445fdf248a561b85d4d`。

`upstream-catalog.tsv` 是完整的上游测试文件清单（使用 `git ls-files '*test.ts' '*test.js' '*spec.ts'`），共 838 个文件：

| 状态 | 文件数 | 含义 |
|---|---:|---|
| ported | 121 | 可运行的上游测试套件 |
| partial | 9 | 已移植，但存在明确的 API 缺口或行为差异 |
| pending | 708 | 尚未适配；不是已经通过或完成的测试 |

镜像目录 `src/vs/` 保留原始测试文件的路径和版权声明。
运行器将这些测试相对于上游生产代码的引用映射到实际 SideX 的 `src/vs/`，
而不是把 Void 的实现一并拷贝进来。测试失败时反映真实的 SideX 行为。
用于运行测试的少数辅助模块也保留在镜像目录中。

## 运行

要求：Node.js 22+（推荐项目 CI 使用的 Node.js 24）、npm 依赖、Rust 工具链。

```sh
npm ci
npm run test:void
npm run test:void -- editor/test/common
npm run test:void -- extensionDescriptionRegistry
npm run test:native
npm run test:parity
```

`test:void` 使用 esbuild 与 Mocha/TDD，不需要 Electron、Tauri WebView 或联网市场。
Ubuntu、Windows、macOS 的条件测试沿用上游平台判断。
在环境允许时使用 `npm run test:all` 同时运行原有前端、原生桌面测试。

真实 TSRS 语言服务测试需要已安装的固定版本
`7.1.0-beta.tsrs5` 和标准库文件，参见 [TSRS 迁移文档](../../docs/ts/OXC_MIGRATION.md)。

```sh
SIDEX_TSRS_BINARY=/absolute/path/to/tsrs npm run test:native:tsrs
```

Windows 在 PowerShell 中先设置环境变量。

本轮 Linux 验证（Node.js 24.22.3、TSRS 7.1.0-beta.tsrs5）：

| 命令 | 结果 |
|---|---|
| `npm run test:void` | 1,534 通过，18 pending |
| `npm run test:native:tsrs` | 201 通过（包含 5 个真实 TSRS 用例） |
| `cargo test --manifest-path extensions-rust/Cargo.toml -p typescript-language-extension` | 17 通过，1 已知差异 ignored |
| `npm test` | 原有 Git 12 项、localServer 17 项均通过 |
| `npm run test:parity` | 通过：包括前端套件和无外部 TSRS 依赖的 Rust 测试 |

未完成完整桌面运行：当前环境缺少 Tauri 的 Linux GLib/WebKit 开发依赖。
上述结果不代表 Windows、macOS 或全部发行包均已通过验证。

## 测试覆盖范围

| 模块 | 对应测试 |
|---|---|
| 基础工具 | 数组、集合、缓存、字符串、Unicode、颜色、事件取消、流、资源、生命周期、模糊搜索 |
| 编辑器 | 坐标、Range、lexer 与行列映射、diff、编辑栈、括号、文本缓冲、语言选择、自动缩进、折行与布局 |
| 平台服务 | 命令、依赖注入、配置、文件、监听器、标记、存储、设置同步、键位及工作区 |
| 扩展 | 清单、扩展描述注册、扩展激活/依赖、RPC、扩展管理与查询 |
| Workbench | 文件搜索与替换、任务匹配、终端环境变量与缓冲、偏好设置、测试视图 |
| TS/JS | Rust 传输、TSRS 跨文件定义/引用/重命名、补全、签名、诊断、格式化、符号、Oxc 语法和 UTF-16 坐标 |

原有 Rust crate 单元测试及 Tauri src-tauri 测试继续保留。
TS/JS 的原生测试参考 Void 的 TypeScript smoke/unit 测试行为，但使用
SideX 的 TSRS session 和 Oxc SDK 转换实现，因为原版扩展依赖 VS Code 扩展宿主。

## 已知差异及待验证项

通过 `npm run test:void:gaps` 可以运行以下保留了原始预期的已知差异；
此命令目前会报告失败，不能用于声称完全兼容：

| 测试 | 当前差异 |
|---|---|
| Date / safeIntl | Collator、Locale 回退行为（2 项） |
| Fuzzy Scorer | 加引号的连续匹配分数与高亮范围（2 项） |
| Glob | 单/多表达式及 sibling 条件行为（3 项） |
| Strings / rcut | 字符串截断行为（2 项） |
| Instantiation Service | 缺少依赖的 accessor 行为（1 项） |

另外，原生 Oxc 的 declaration symbol selection 目前包含类型注解，
保留了带 `#[ignore]` 和原因的 UTF-16 选区测试，可在修复时定向运行。

移植时仅调整测试构造器和测试夹具以匹配 SideX 已有 API（例如行高度、折行上下文、
状态消息 close、registry dispose），并保留上游断言。
以下上游 API 在当前分支不存在，未将对应断言计为已通过：
`arrays.pick`、`numbers.randomInt`、部分 types assert helper、`SafeDisposable`。
其他未适配文件及其原因请查看完整 catalog。
上游还存在原生条件跳过的 Windows/POSIX 测试和性能测试，这是预期行为。

## 完成所有 838 个上游文件还需要

1. Desktop/WebView 自动化运行器：窗口创建、编辑器焦点、布局、键盘、文件选择器、剪贴板。
2. Tauri 平台适配器集成测试：真实临时目录文件系统、Git、本地终端、SQLite、TextMate、DAP。
3. 扩展宿主 E2E：安装/激活/启停/更新、宿主重启、WebView、真实插件工作区隔离。
4. LSP 增强功能：自动导入的 additionalTextEdits、snippet、CodeLens、语义 tokens、Oxlint/Oxfmt。
5. 分平台发行包和无 Node 的原生 TSRS 环境验证。

上述项目是待适配的测试工作，不是本次已经通过的测试。

## 许可证

原上游文件保留 Microsoft MIT 版权及原有注释。
Void 上游的 MIT 与 Apache-2.0 许可文本在本目录的
`LICENSE-VS-Code.txt`、`LICENSE.txt` 中；SideX 的适配修改遵循项目 MIT 许可。
