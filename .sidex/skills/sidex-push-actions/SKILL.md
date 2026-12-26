---
name: sidex-push-actions
description: 完成 qiphon/sidex 的改动后自动提交并推送，推送成功 10 分钟后仅检查一次对应提交的 GitHub Actions 构建结果。
user-invocable: true
---

读取并执行仓库根目录下的 [统一流程](../../../.agents/skills/sidex-push-actions/SKILL.md)。SideX 和 Codex 共用这套步骤，每次推送只启动一次检查。
