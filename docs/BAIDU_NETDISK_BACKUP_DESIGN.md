# SideX 百度网盘备份：V2 部署说明

> 2026-12-07：V2 用户配置云端备份已接入百度 OAuth、加密上传、历史与预览确认恢复；完整插件/工作区备份仍未开放。真实账号联调需要已获批的应用和部署好的 OAuth 代理。

## 使用入口

编辑器左下角管理齿轮 → **百度云备份**；也可通过命令面板打开该页面。
点击「登录百度网盘」打开授权弹窗，再在系统浏览器中的百度官方页面输入账号/手机号或扫码授权。SideX 不接收百度登录密码。授权完成后设置独立加密密码，可立即备份或主动开启自动备份、查看历史、预览并确认恢复。新设备使用同一个百度账号及原备份密码即可读取对应备份。恢复后建议重启 SideX。旧历史文件保持原样，不回退到 V1。

## 结构与数据边界

| 模块 | 责任 |
| --- | --- |
| `sidex-settings::backup::snapshot` | V2 共用配置校验、规范化摘要和密钥派生 |
| `backup::baidu` | 百度 OAuth 响应校验，precreate → superfile2 → create，下载 URL 校验 |
| `backup::scheduler` | 单任务调度、内容去重、失败退避 |
| `backup::v2` | V2 便携配置、插件文件清单和候选恢复 |
| `backup::v2_archive` | V2 离线加密对象归档、预览和事务回滚 |
| `backup::runtime` | OAuth 登录、续期、V2 采集、配置云端上传、历史、恢复预览和持久状态 |
| `src-tauri/src/commands/backup.rs` | IPC、系统钥匙串、阻塞任务隔离与后台定时器 |
| `tools/baidu-backup-broker` | 独立 HTTPS OAuth 授权代理 |

当前云端范围为显示名称、受控用户设置、快捷键和 Snippets。每份配置快照使用随机 salt 和认证加密，上传到 `/apps/<应用名>/SideX-backups/v2/config/`，密文大小上限约 16 MiB；仅在上传确认成功后记录成功状态，未变化时跳过，失败按调度退避。下载严格校验所属目录、大小及密文完整性，恢复先预览、核对本地基线、确认后事务写入；其他类别不应假装已上传，插件二进制及工作区等 V2 内容对象仍需进一步云端接入。备份密码、OAuth grant 仅存系统安全凭据库。

## 百度 OAuth 代理部署

百度网盘开放平台：[pan.baidu.com/union](https://pan.baidu.com/union)。
必须创建获批的网盘应用并开通所需权限，登记真实 HTTPS OAuth 回调
`https://<你的域名>/v1/backup/oauth/callback`。开发机本地 Go 服务不充当公开回调服务。

此处 URL 的 `/v1/` 为 OAuth 代理 API 协议版本，与备份文件格式无关，继续保留。

独立 Bun 服务（无第三方运行依赖）：

| 服务端环境变量 | 用途 |
| --- | --- |
| `SIDEX_BAIDU_CLIENT_ID` | 注册应用 API Key |
| `SIDEX_BAIDU_CLIENT_SECRET` | 注册应用 Secret Key，只在服务端密钥管理中配置 |
| `SIDEX_BAIDU_REDIRECT_URI` | 上述完全匹配的 HTTPS 回调地址 |
| `SIDEX_BAIDU_BROKER_KEY` | 随机 32 字节密钥的 Base64，用于封装刷新令牌 |
| `PORT` | 本地监听端口，默认 8787 |

服务端启动：`bun tools/baidu-backup-broker/server.mjs`。
仅监听 127.0.0.1；部署时必须由可信 HTTPS 反向代理转发该服务，设置请求速率限制、
禁止记录回调 query 和 OAuth 请求/响应内容、固定回调域名。单实例授权会话保存在内存，
重启后用户需要重新发起进行中的授权；刷新句柄由服务端密钥加密封装。
禁止把 Secret Key 或代理密钥打包进桌面安装包。

发行方可在编译桌面程序时设置以下两个公开值，安装后用户即可直接点击「登录百度网盘」。自托管版本仍可在桌面启动时通过同名环境变量覆盖。

- `SIDEX_BAIDU_APP_NAME`：百度开放平台登记的产品名，默认 `sidex`，对应 `/apps/sidex`。使用其他登记名称的私有部署可以覆盖。
- `SIDEX_BAIDU_BACKUP_BROKER_URL`：已部署的 HTTPS 代理基地址，不含敏感密钥。

授权完成后，桌面端核对百度账号并读取 /apps 的目录列表，成功后保存连接。已连接的网盘 API 请求遇到 HTTP 401 或百度错误码 -6、111 时，通过 SideX 授权服务刷新令牌并重试该请求一次。

未配置服务时，授权入口明确报错，不伪造成功、不访问真实账号。
解除连接停止后续自动上传并删除本地 OAuth grant；云端已有备份及独立备份密码不自动删除。
如需撤销百度账号授权，可在百度账号授权管理中撤销应用。

## 验证

```sh
bun run test:backup
cargo test -p sidex-settings --locked
bun run test:p0
bun run test:void
bun test
cargo check -p sidex --lib --locked
```

备份测试使用虚拟数据、模拟 HTTP 和虚拟 OAuth 服务，不使用真实百度账号。
上一轮磁盘中的 54 个测试文件已不在本次恢复后的工作区；
此次独立测试套件依据已记录契约重建，不替换现有 Void/P0 测试。
发布门槛仍包括完整回归、实际桌面运行及获授权的百度应用端到端联调。
