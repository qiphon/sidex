# AGENTS.md — SideX

## Project skills (mandatory)

At the beginning of every SideX task, read `.agents/skills/sidex-development/SKILL.md` in full. It is the canonical project workflow for collaboration, TDD, Bun-only verification, automatic commit and push, post-push CI monitoring and repair. Apply relevant nested instructions as well. Follow this workflow wherever legacy instructions in `.ai-skills/` or `.monkeycode/` conflict with it.

**Multi-agent collaboration is mandatory for every SideX request**, including small changes, documentation, questions and read-only investigations. The lead must start or reuse at least one real subagent for each request and incorporate its work before delivery. Subagents follow their assigned scope and report to the lead. The lead alone runs the branch and delivery procedures below, including automatic commit and push for verified changes to project skills.

## Key Commands

Develop and deliver on the highest numeric `release-<major>.<minor>.<patch>` branch on `origin` unless the user explicitly requests a different target. Follow the branch selection steps in `.agents/skills/sidex-development/SKILL.md` before editing and recheck before pushing. Verify the local branch tracks its matching remote branch.

```bash
# Install and setup
bun install --frozen-lockfile
bun run setup                    # Generate extension metadata (REQUIRED before dev/build)

# Development
bun run dev                     # Start Vite dev server
bun run tauri dev               # Full Tauri dev (includes Rust backend)

# Build
bun run build                   # Build frontend
bun run tauri build             # Build Tauri app

# Testing
bun run test                    # TypeScript tests
bun run test:git                # Run specific git tests
bun run test:node-free          # Bun-only migration contracts
bun run rust:test               # Desktop Rust tests (requires Tauri system libs)

# Code quality
bun run lint && bun run lint:fix
bun run format && bun run format:check
bun run rust:check && bun run rust:clippy && bun run rust:fmt

# Git workflow (auto-push after task completion)
git status --porcelain=v1 -b   # Check if local is ahead of remote
git push                        # Push to remote when ahead
```

## Auto Push Rules

After completing any code modification task, **must push to remote**:
- Use project skill: `.agents/skills/sidex-development/SKILL.md`
- Check `git status --porcelain=v1 -b` - if ahead of remote, auto push
- Push command: `git push` or `git push -u origin <branch>`
- Immediately after a successful push, run `bun scripts/schedule-actions-check.mjs` in the cloud workspace. It verifies the remote SHA and detaches a single GitHub Actions check due 10 minutes (600 seconds) after the push. Finish the current task without waiting. Do not run a foreground delay, query Actions immediately or poll.
- Use `bun scripts/schedule-actions-check.mjs --show` to read the saved local result on the next task. Report pending work accurately. Inspect logs and repair code-caused failures per the project skill. A new push supersedes the previous timer. If the cloud environment stops, the check may not run.
- Use workflow concurrency to handle superseded runs; do not add status polling for cancellation. Follow the canonical skill for blockers and any explicitly requested manual cancellation or verification.
- Workflow changes (`.github/workflows/`) require explicit user approval; do not push a partial change when the matching workflow migration is necessary for CI.

## Important Constraints

- **Test first (TDD)**: Before implementing or changing a feature, add executable acceptance/regression tests for its expected behavior and relevant edge cases. Run every newly added test and record the initial pass/fail results before changing production code. Preserve existing tests and their assertions; implement the feature, rerun the new tests, then run the full regression suite before pushing.
- **Always run `bun run setup` before `bun run dev` or `bun run build`** — generates extension metadata from `extensions/` directory
- Bun is the only project JavaScript runtime. Use `SIDEX_BUILD_SOURCEMAP=1` only when full build source maps are required.
- First Tauri build takes 5-10 minutes (Rust compilation)

## Project Structure

| Directory | Purpose |
|-----------|---------|
| `src/` | TypeScript frontend entry point |
| `src/vs/` | VSCode workbench移植 (TypeScript) |
| `src-tauri/src/` | Rust后端 |
| `src-tauri/src/commands/` | Rust命令模块 |
| `crates/` | Rust workspace crates (terminal, git, workspace, extensions等) |

## TypeScript Conventions

- 使用 `.js` 扩展名进行导入 (ES modules)
- 使用 VSCode的DI模式: `@inject` 装饰器
- 遵循现有VSCode代码模式

## Rust Conventions

- 命令放在 `src-tauri/src/commands/`
- 在 `src-tauri/src/lib.rs` 注册新命令
- 返回类型使用 `Result<T, String>`
- 使用 `tokio` 进行异步处理

## Reference

- `agent.md` — 详细项目架构说明
- `ARCHITECTURE.md` — VSCode到Tauri的架构映射
- `CONTRIBUTING.md` — 贡献指南
