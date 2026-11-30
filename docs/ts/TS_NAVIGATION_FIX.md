# TS 跨文件与 node_modules 跳转修复记录

2026-11-30 · 目标 `fix-ts` · 本地待提交。真实语言进程已验证；桌面安装包尚未完成验收。

## 根因与修复

| 根因 | 修复位置 |
| --- | --- |
| tsserver 的 `definition` 返回 `body: Location[]`，原解析只识别 `refs` / `definitions` | `extensions-rust/typescript-language-extension/src/lib.rs` 识别 body 数组、bound span、references，校验 1-based 范围并转换为 0-based |
| WASM 直接去掉 `file://`，导致 `%20`、Unicode、Windows 路径与 JSON 转义错误 | WASM 传完整 URI；`crates/sidex-lsp/src/tsserver.rs` 在原生侧解码、校验并结构化构建 JSON；结果路径转义 `#`、`%`、空格、Unicode，支持 Windows drive 和 UNC |
| 手工 stdout 字符串判断请求号，读阻塞无法真正限制响应等待 | 新 native tsserver 进程按 Content-Length 和准确 request_seq 匹配响应，独立读取线程、响应等待超时、退出后重建 |
| 跨文件未保存内容未同步，重复 open 整个文档 | `extension_wasm.rs` 按已打开文件状态同步其他 TS 编辑器模型；变更通过 `change_arguments` 生成 UTF-16 增量 change，工作区改变时重建服务 |
| 打开语言文件时未显式指定 projectRootPath | 从工作区中选择最深匹配根目录，没有匹配时查找 tsconfig/jsconfig 或父目录；正确 TS/TSX/JS/JSX script kind |
| Type Definition 和 Implementation 只在 native TSRS 模式注册 | `tauriExtensionHost.contribution.ts` 两种后端均注册导航；WASM guest 在 legacy/auto 回退时使用真实 tsserver `typeDefinition` / `implementation`，声明入口使用 definition 作为兼容结果 |
| 安装包依赖项目安装 TypeScript | `postbuild.js` 从已固定 npm TypeScript 版本复制运行资源至 `src-tauri/extension-host/typescript`，Tauri bundle 增加资源声明，预检核对 tsserver、typescript.js 与 lib.d.ts |

## 后端选择

- 默认自动选择：找到可用 TSRS 可执行文件和 TS WASM 组件并成功加载组件时优先 native；native 请求失败可回退 tsserver。若 native 条件不满足，保留 legacy tsserver 及 Node TS 扩展。Node 宿主启动失败不会阻止 WASM 初始化。
- `SIDEX_TS_BACKEND=tsserver`：明确使用 tsserver；`SIDEX_TS_BACKEND=tsrs`：存在有效 native binary/组件时严格使用 TSRS。缺少 native 组件/二进制时回到 legacy；具体真实安装需要确认运行时是否存在。
- `SIDEX_TSRS_BINARY` 指定原生可执行文件（绝对路径）；否则通过 PATH 发现 `tsrs`。TSRS 会根据当前文件选择 workspace root，而非固定使用第一个 workspace。
- tsserver 优先使用打包的 JS 运行资源，复用桌面发现的 Node；没有 bundled TS 资源时检查 workspace 和已有全局安装。**本次不打包每个 OS/architecture 的 Node/TSRS 可执行文件本身**，相应二进制分发及安装包真机验证仍为发布任务。

## 测试与实际结果

`npm run test:ts-navigation`（先 `npm install`，确保真实 tsserver 可用）

| 测试 | 结果 |
| --- | --- |
| WASM 解析验收（body 数组、引用范围、特殊 URI、失败响应） | 初始 3 FAIL；修复后 3 PASS |
| native bridge 专项 | 7 PASS；其中真实 tsserver 测试包含 NodeNext exports/types、paths 别名、node_modules、跨文件 references、pnpm 风格 symlink、@types、未保存增量导出、Type Definition 和 Implementation；后端选择/增量坐标通过 |
| 发布资源与双后端 provider 检查 | 初始 2 FAIL；修复后 2 PASS |
| TSRS 真实服务（需二进制） | 独立执行 6 PASS，其中新增 `node_modules/index.d.ts` 跳转通过 |
| 全量 `sidex-lsp` 默认测试 | 214 PASS；6 个受原生二进制条件限制的测试另行运行并通过 |
| TypeScript WASM lib 测试 | 20 PASS、1 原有 ignored |
| WASM `wasm32-wasip2` release build | 通过 |
| 前端生产 build / 资源预检 | 通过 |
| Tauri `cargo check -p sidex --locked` | 当前环境缺少 GLib 开发库，阻塞，未完成桌面编译 |

真实 TSRS 可执行文件测试：

```sh
SIDEX_TSRS_BINARY=/absolute/path/to/tsrs cargo test -p sidex-lsp --locked -- --ignored
```

测试直接使用 Rust `TsServerProcess` 与实际 npm tsserver，不是模拟语言服务输出。依赖用隔离临时目录构造，不安装任何包、不连接网络、不修改真实用户项目。已有测试断言不改动。初始缺少 native helper 的测试无法编译，随后实现 helper 后通过。

## 安装后手动验收

1. 打开项目，使用 F12 跳转普通相对 import、tsconfig alias、第三方 npm 包的 `.d.ts`。
2. 对 `node_modules` 跳转目标再次触发定义，确认 URI 指向实际文件。
3. 在另一个未保存的文件新增导出，再从调用处跳转；无需保存即可定位。
4. 检查 pnpm monorepo 的包引用、@types、Type Definition、Implementation、Shift+F12。
5. 在 Window 或桌面日志中查找 `[SideX-TS]`：选择 backend、Node 可用性、definition/reference 的 success 和位置数量、失败原因。

Windows/macOS 安装包、Yarn PnP（无 node_modules 模式）、复杂 TSRS monorepo 与包架构匹配仍需真机验证，不将本地 Linux 真实进程结果等同于所有平台完成。项目整体的已有 P0 性能门禁和桌面编译未满足前不推送。
