# SideX 百度网盘备份：V2 部署说明

> 2026-11-30：按项目要求移除 V1 备份实现和兼容恢复。仅保留 V2；[实施与验收手册](BAIDU_NETDISK_BACKUP_V2.md) 说明当前开发进度。V2 离线核心已验证，云端完整备份尚未开放。

## 使用入口

编辑器左下角管理齿轮 → **百度云备份**；也可通过命令面板打开该页面。
可主动连接百度网盘并设置独立备份密码。云端传输完成前，自动备份、立即上传、历史列表和云端恢复均不可用；不会回退到旧版实现。旧网盘文件及本地历史备份文件保持原样，不提供兼容恢复。

## 结构与数据边界

| 模块 | 责任 |
| --- | --- |
| `sidex-settings::backup::snapshot` | V2 共用配置校验、规范化摘要和密钥派生 |
| `backup::baidu` | 百度 OAuth 响应校验，precreate → superfile2 → create，下载 URL 校验 |
| `backup::scheduler` | 单任务调度、内容去重、失败退避 |
| `backup::v2` | V2 便携配置、插件文件清单和候选恢复 |
| `backup::v2_archive` | V2 离线加密对象归档、预览和事务回滚 |
| `backup::runtime` | 桌面授权、V2 采集、持久状态；云端操作暂时拒绝 |
| `src-tauri/src/commands/backup.rs` | IPC、系统钥匙串、阻塞任务隔离与后台定时器 |
| `tools/baidu-backup-broker` | 独立 HTTPS OAuth 授权代理 |

默认本地采集安全的用户设置、快捷键和 Snippets；其他类别仍需明确选择，并接入实际桌面来源。V2 流式处理插件二进制并加密各内容块，恢复先预览、检查冲突、暂存并回滚；可执行资源不能自动激活。备份密码、OAuth grant 仅存系统安全凭据库。云端新上传计划仅使用 V2 目录，尚未接入 V2 对象发布/下载。详见 V2 手册。

## 百度 OAuth 代理部署

百度网盘开放平台：[pan.baidu.com/union](https://pan.baidu.com/union)。
必须创建获批的网盘应用并开通所需权限，登记真实 HTTPS OAuth 回调
`https://<你的域名>/v1/backup/oauth/callback`。开发机本地 Go 服务不充当公开回调服务。

此处 URL 的 `/v1/` 为 OAuth 代理 API 协议版本，与备份文件格式无关，继续保留。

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
