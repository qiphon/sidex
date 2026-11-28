# SideX 百度网盘备份：实现与部署说明

## 使用入口

编辑器左下角管理齿轮 → **百度云备份**；也可通过命令面板打开该页面。
首次使用必须主动连接百度网盘，并设置独立的备份密码。自动备份默认关闭。
在启用后，后台每 15 秒检查允许同步的用户层配置摘要。变化防抖 60 秒，
连续变化最多等待 15 分钟，两次成功上传间隔至少 5 分钟。
未改变的内容不重复上传；网络或服务失败按 30/120/300/900 秒退避。

## 结构与数据边界

| 模块 | 责任 |
| --- | --- |
| `sidex-settings::backup::snapshot` | 便携配置允许名单、规范化摘要、加密信封及恢复校验 |
| `backup::baidu` | 百度 OAuth 响应校验，precreate → superfile2 → create，下载 URL 校验 |
| `backup::scheduler` | 单任务调度、内容去重、失败退避 |
| `backup::worker` | 可注入网关／日志的备份事务契约 |
| `backup::runtime` | 桌面编排、持久状态、加密暂存、云端列表、确认恢复 |
| `src-tauri/src/commands/backup.rs` | IPC、系统钥匙串、阻塞任务隔离与后台定时器 |
| `tools/baidu-backup-broker` | 独立 HTTPS OAuth 授权代理 |

本版桌面采集范围为用户层的便携编辑器与 Workbench 偏好（如字号、Tab 大小、
主题、行号、自动换行、自动格式化、自动保存等）、无条件且无参数的简单快捷键，
以及显式设定的用户显示名称（备份菜单内设置或 `SIDEX_USER_NAME`）。不采集机器名称、
项目目录、工作区设置、聊天历史、模型 API Key、登录 Token 或数据库。
核心快照结构还支持扩展清单，以及显式选择的邮箱与 snippets；
桌面采集及恢复这些附加资源仍需单独完善并验证，尤其是非默认用户配置档案选择、扩展启用状态。
恢复快捷键只补充本地尚未使用的键位，不覆盖已有条件或参数。

备份使用 AES-256-GCM 随机 nonce、随机盐和 PBKDF2-HMAC-SHA256（600,000 次）；
当前依赖缓存不含 Argon2，采用已有的成熟标准 KDF，信封版本标记为 SIDEXBK1。
备份密码、OAuth grant 和不透明刷新句柄仅存系统安全凭据库，不使用现有的明文回退。
本地暂存只包含密文及摘要，重试复用相同路径和密文；成功后清理暂存。
云端文件位置：`/apps/<已注册应用名>/SideX-backups/v1/default/<时间-随机ID>.sidexbackup`。
不覆盖已有文件、不自动删除历史备份，也不主动清理云端内容。
恢复需要先下载、认证解密、验证 schema 与路径，再显示确认提示；仅合并白名单字段。
恢复后应重新加载窗口确认 Workbench 已读到磁盘和 Rust 用户层的更新。

## 百度 OAuth 代理部署

百度网盘开放平台：[pan.baidu.com/union](https://pan.baidu.com/union)。
必须创建获批的网盘应用并开通所需权限，登记真实 HTTPS OAuth 回调
`https://<你的域名>/v1/backup/oauth/callback`。开发机本地 Go 服务不充当公开回调服务。

独立 Node 服务（Node 20+，无第三方运行依赖）：

| 服务端环境变量 | 用途 |
| --- | --- |
| `SIDEX_BAIDU_CLIENT_ID` | 注册应用 API Key |
| `SIDEX_BAIDU_CLIENT_SECRET` | 注册应用 Secret Key，只在服务端密钥管理中配置 |
| `SIDEX_BAIDU_REDIRECT_URI` | 上述完全匹配的 HTTPS 回调地址 |
| `SIDEX_BAIDU_BROKER_KEY` | 随机 32 字节密钥的 Base64，用于封装刷新令牌 |
| `PORT` | 本地监听端口，默认 8787 |

服务端启动：`node tools/baidu-backup-broker/server.mjs`。
仅监听 127.0.0.1；部署时必须由可信 HTTPS 反向代理转发该服务，设置请求速率限制、
禁止记录回调 query 和 OAuth 请求/响应内容、固定回调域名。单实例授权会话保存在内存，
重启后用户需要重新发起进行中的授权；刷新句柄由服务端密钥加密封装。
禁止把 Secret Key 或代理密钥打包进桌面安装包。

桌面启动环境：

- `SIDEX_BAIDU_APP_NAME`：百度开放平台登记的产品名（决定 /apps/ 路径）。
- `SIDEX_BAIDU_BACKUP_BROKER_URL`：已部署的 HTTPS 代理基地址，不含敏感密钥。

未配置服务时，授权入口明确报错，不伪造成功、不访问真实账号。
解除连接停止后续自动上传并删除本地 OAuth grant；云端已有备份及独立备份密码不自动删除。
如需撤销百度账号授权，可在百度账号授权管理中撤销应用。

## 验证

```sh
npm run test:backup
cargo test -p sidex-settings --locked
npm run test:p0
npm run test:void
npm test
cargo check -p sidex --lib --locked
```

备份测试使用虚拟数据、模拟 HTTP 和虚拟 OAuth 服务，不使用真实百度账号。
上一轮磁盘中的 54 个测试文件已不在本次恢复后的工作区；
此次独立测试套件依据已记录契约重建，不替换现有 Void/P0 测试。
发布门槛仍包括完整回归、实际桌面运行及获授权的百度应用端到端联调。
