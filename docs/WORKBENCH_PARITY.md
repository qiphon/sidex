# SideX 工作台使用指南

用 `F1` 或 `Cmd+Shift+P`（Windows 和 Linux 使用 `Ctrl+Shift+P`）打开命令面板。下文使用命令的英文名称，已安装的语言包可能显示译名。

## 搜索与导航

- 在搜索面板开启「全词匹配」，未打开的文件也使用 `editor.wordSeparators`。开启正则后可用 `foo\nbar` 查找相邻两行。搜索支持 LF 和 CRLF，范围以编辑器的 UTF-16 列计算。文件名筛选、按同名文件排除、忽略文件、父级与全局 Git 忽略设置在统计结果数之前生效。磁盘搜索使用 Rust 正则引擎，不支持环视和反向引用。
- 在资源管理器的 **Outline** 查看文件符号。把光标放在标识符上，执行 **Peek Call Hierarchy** 查看调用方和被调用方，执行 **Peek Type Hierarchy** 查看父类型和子类型。JS/TS 内置调用层级使用 tsserver。其他语言和类型层级需要对应的语言提供器。
- 扩展可通过 `registerInlineCompletionItemProvider` 提供行内补全。显示建议时按 Tab 接受。手动执行 **Detect Language from Content** 会考虑当前编辑器未保存的内容、文件名和首行。识别依据为内置规则。

## 任务、调试、测试与终端

| 操作 | 行为与适用范围 |
| --- | --- |
| **Tasks: Run Task** | 枚举扩展提供的 Shell 和 Process 任务，支持任务解析、启动、终止和结束通知。自定义 `CustomExecution` 暂未接到任务终端。 |
| **Run and Debug** | 支持动态调试配置、可执行程序、内联及连接式调试适配器。焦点变化会更新扩展的活动会话。调试器所需的外部程序仍需本机安装。 |
| **Testing** | 加载扩展测试树，按运行配置执行或取消，显示通过、失败、输出和错误消息。暂未覆盖完整的覆盖率明细。 |
| 集成终端 | 启用 `terminal.integrated.enablePersistentSessions` 后，同一窗口重载尝试重连仍存活的交互式 shell。完全退出后按工作目录和分屏布局新建 shell，不回放历史命令。支持扩展伪终端和 shell 集成事件。 |

## Notebook

打开本地 `.ipynb` 文件，选用已安装扩展注册的 `jupyter-notebook` 控制器。在已有代码单元格内按 Shift+Enter 或点击运行。执行中可中断。保存会写回代码、执行序号和输出。直接展示文本、错误、PNG 和 JPEG，其他输出以静态文本为主。运行期间文件发生变化时，SideX 保留新内容并提示重新执行。

请只运行可信代码。需要相应的内核扩展和本地执行环境。此版本未集成任意 HTML/JavaScript 输出渲染器，也未验证所有 Jupyter 扩展组合。

## 配置档案与设置同步

1. 运行 **Profiles: Create Profile...** 创建并进入档案，使用 **Profiles: Switch Profile...** 切换。也可以运行 `sidex --profile Android ./project`。
2. 在设备 A 运行 **Settings Sync: Sync Now...**，选择专用的可信共享目录。SideX 会在其中创建 `sidex-settings.json`。待文件在设备 B 上可见后，在 B 的目标档案中运行相同命令，选择对应目录。
3. 开启后每分钟检查一次。两端对不同设置的修改会自动合并。同一个设置被改成不同值，或一端删除、另一端修改时，自动同步会暂停。点击通知或再次执行同步命令，逐项选择保留本机值或共享值。取消选择会保持冲突待处理。
4. 执行 **Settings Sync: Turn Off** 停止当前档案的同步。共享文件保留在原目录。

同步默认关闭，依靠用户选择的挂载目录或云盘客户端传输文件。同步范围限于[列出的 21 个界面和编辑偏好](../src/vs/workbench/contrib/userDataProfile/browser/portableSettings.ts)，包括字号、缩进、主题、括号着色和终端字体。不会同步 API 密钥、任意插件配置、快捷键、扩展安装包和项目文件。完整备份与恢复仍使用原有云盘备份功能。请勿在多个档案间共用同一目录，除非希望合并它们的设置。

## 第三方扩展

- 通过 `vscode.scm` 注册的仓库和文件组显示在源代码管理中。插件评论显示在代码行旁，可执行 **Comments: Show Extension Review Threads** 定位评论。当前支持阅读和跳转，完整回复流程仍依赖扩展。
- 认证提供器可注册和更新会话。其他扩展请求会话需要授权，静默请求无法取得其他提供器的令牌。
- 使用 `vscode.lm.selectChatModels()` 选择可用模型，通过 `sendRequest` 提交文本。每次调用均需确认，可能产生服务费用。扩展获得文本结果，无法通过此接口取得模型密钥。响应收集完成后通过异步迭代器返回，暂不支持逐 token 传输、图片和工具调用。

## 命令行

`sidex --diff before.ts after.ts` 直接比较两个文件。`sidex --wait file.ts` 等待对应标签关闭。`sidex --merge current incoming base result` 用 Git 生成可编辑的三方合并草稿，解决冲突后需要显式保存。退出状态、平台差异和扩展安装选项见 [CLI 文档](CLI.md)。
