# AGENTS.md — SideX

## Project skills (mandatory)

At the beginning of every SideX task, read `.agents/skills/sidex-development/SKILL.md` in full before editing. It is the canonical project workflow for TDD, Bun-only verification, automatic commit and push, post-push CI monitoring and repair. Apply relevant nested instructions as well. The legacy `.ai-skills/` files refer to this canonical skill; do not follow outdated commands that conflict with it. Finish verified modifications by committing and pushing automatically, including changes to project skills. Do not require a separate push request.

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
- After the last successful push in a development task, wait **10 minutes (600 seconds)** from push completion, then perform exactly one GitHub Actions status check for the latest remote SHA. Do not make an immediate Actions query, repeat the check, or poll while any job is queued or running. Cancel any pending check for a superseded push and reset the 10-minute timer for the new final SHA.
- Report the result of that single check even if jobs are still running or no workflow has been dispatched. If any required job failed, inspect its available logs and repair code-caused failures; only a newly pushed repair commit starts another independent 10-minute single-check timer. Do not check the same SHA again automatically.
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
