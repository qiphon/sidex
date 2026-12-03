---
name: sidex-development
description: Follow SideX's repository development, test-first verification, Bun-only build, automatic commit and remote push workflow. Read for every SideX code, test, configuration or documentation modification and for explicit commit/push requests.
---

# SideX development and delivery

## Before editing

1. Read the repository root `AGENTS.md` and the applicable nested project instructions.
2. Confirm the intended branch and configured upstream using `git status --short --branch`, `git branch --show-current` and `git rev-parse --abbrev-ref --symbolic-full-name @{upstream}`. Default to the current branch; for SideX development use `fix-ts` when specified by the user. Preserve unrelated working-tree changes.
3. Add executable regression tests before production changes. Run the new tests to establish the initial result. Do not remove, skip or weaken existing assertions merely to make the tests green.

## Verification before delivery

- Use Bun only for project JavaScript commands: `bun install --frozen-lockfile`, `bun run setup`, `bun run test:all`, `bun run test:p0`, `bun run test:node-free`, and `bun run build`. Run targeted relevant regression suites as well. Test on a PATH without Node/npm/npx when changing the toolchain; run `bun test tests/node-free/clean-host.test.mjs --timeout 1800000`.
- Run relevant lint/type checks and address newly introduced failures. Do not apply repository-wide automatic fixes to unrelated user changes.
- Local Tauri build/packaging is excluded unless requested; GitHub Actions validates desktop packages. Do not claim unexecuted desktop checks passed. Report any pre-existing ignored or pending tests separately.
- Stop delivery if a required check fails, a dependency or permission blocks verification, or the task is not complete. Fix the issue and rerun the gate. Report blockers rather than weakening tests or claiming unverified results.

## Automatic commit and push

For completed, verified modifications, commit and push to the configured upstream without asking the user to repeat the push instruction. Read-only reviews or diagnoses do not trigger commits.

1. Inspect `git status --short --branch`, `git diff --check`, `git diff --stat` and the staged/unstaged changes. Stage only task-owned files, including this skill when changed; never stage secrets, local artifacts or unrelated edits. Do not use broad `git add -A` without first reviewing every path.
2. Review `.github/workflows/` changes. Follow the workflow authorization rule in `AGENTS.md`. If the implementation requires workflow changes that are not authorized, pause the coordinated delivery; do not ship a broken partial migration.
3. Use a descriptive Conventional Commit message. Skip empty commits. Check that the staged diff matches the verified task.
4. Use configured Git credentials and `git push` (or `git push -u origin <branch>` for an explicitly requested new branch). Never embed tokens in a URL, print secrets, force-push, or change remote configuration without authorization.
5. Verify the remote branch head matches the local commit (for example, with `git ls-remote --heads origin <branch>`). If push is rejected, report the precise blocker; do not rewrite history or silently rebase.
6. In the final response report the verified test/build outcomes, actual remote branch and commit hash, and any remaining limitations. A local commit is not a successful push.

This file is tracked with the project. Re-read it at the beginning of future SideX tasks; the current user request takes precedence over older project guidance.
