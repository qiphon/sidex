# AGENTS.md — SideX

## Project skills (mandatory)

At the beginning of every SideX task, read `.agents/skills/sidex-development/SKILL.md` in full before editing. It is the canonical project workflow for TDD, Bun-only verification, automatic commit and push, post-push CI monitoring and repair. Apply relevant nested instructions as well. The legacy `.ai-skills/` files refer to this canonical skill; do not follow outdated commands that conflict with it. Finish verified modifications by committing and pushing automatically, including changes to project skills. Do not require a separate push request.

## Key Commands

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
- After GitHub Actions confirms a run for the pushed SHA, cancel older queued or running push-triggered runs for that workflow on the same branch. Follow the canonical skill to check scope and verify cancellation.
- After each successful push, check GitHub Actions for the exact remote SHA every 3 minutes, with a maximum of 40 minutes of elapsed monitoring time per development task. Diagnose and repair code-caused failures while time remains, re-test, re-commit and re-push without resetting the deadline. At the deadline, report the last observed status and stop polling; do not cancel the remote build. Follow the canonical skill for blockers and cancellation.
- As soon as all required GitHub Actions jobs for the latest pushed SHA are confirmed successful, immediately stop polling and report the result. Do not perform another wait or confirmation check; 40 minutes is only an upper limit.
- As soon as any required job or step fails, immediately stop polling that SHA and begin diagnosis and repair. Do not wait for the other platforms or poll the failed SHA again. Resume monitoring only for a newly pushed repair SHA, within the original deadline.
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
