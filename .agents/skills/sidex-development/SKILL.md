---
name: sidex-development
description: Follow SideX's repository development, test-first verification, Bun-only build, automatic commit and push, GitHub Actions monitoring and failed-build repair workflow. Read for every SideX code, test, configuration or documentation modification and for explicit commit/push requests.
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
6. Schedule the single delayed GitHub Actions verification below for the final successful push. A local commit or successful push alone is not a successful build.

## Post-push CI verification and repair

Record the repository, branch, exact remote commit SHA, expected workflows and time of the **last successful push** in the development task. Schedule **one status check 15 minutes (900 seconds) after that push completes**, using a single delayed task or timer. Do not query Actions immediately or use a recurring polling schedule. A subsequent successful push cancels the previous pending check and starts a new 15-minute timer for the latest SHA. A user `stop` cancels the pending check, not the remote build.

- At the scheduled time, verify that the branch still points to the scheduled SHA. If superseded, skip the obsolete check. Otherwise query Actions once for that exact branch and `head_sha` with the configured GitHub connection or authenticated `gh` CLI; fetch the matching run's jobs in the same check. Inspect all required jobs (including shared preparation and all six Release matrix platforms), not just aggregate status.
- Report the snapshot and stop **regardless of outcome**: successful, failed, queued, running, not dispatched, or unavailable. Do not schedule another check, wait for dispatch, perform a confirmation poll, or retry the status query automatically. Never mistake an older successful run for the scheduled SHA's result. Report the run URL and platform statuses when available; clearly distinguish pending from success.
- If a required job or step fails, use the failing job's available logs for diagnosis, without another status check. For code-caused failures, preserve unrelated edits, add regression tests where feasible, fix the source, run the applicable local tests and Bun build, then commit and push the repair. Only a newly pushed repair SHA starts a fresh independent 15-minute one-time check. Stop and report infrastructure, permission or missing-secret blockers instead of blindly modifying code, rerunning jobs or exposing credentials.
- Let existing workflow concurrency handle superseded push-triggered runs. Do not perform extra automatic status queries or cancellation checks. If the user explicitly requests manual cancellation, scope it to older queued or running push-triggered runs of the same repository, branch and workflow; exclude manual, tag and pull request runs. Do not cancel a build solely because it remains pending at the scheduled check.
- Obtain separate, explicit user approval for every modification to `.github/workflows/`. Do not infer further workflow authorization from a previous approval or a CI failure. Stop and report an actionable blocker when logs, permissions, secrets, external runner issues, or user decisions prevent safe progress.
- Report the single check's result, including the run URL, platform, failed step or repair commit. Claim CI success only if all required jobs for the checked SHA completed successfully. If a one-time delayed check cannot be scheduled or executed, report that limitation; do not fall back to polling. Additional checks require an explicit user request.

In the final response report the verified local and CI outcomes, actual remote branch and commit hash, and any remaining limitations. This file is tracked with the project. Re-read it at the beginning of future SideX tasks; the current user request takes precedence over older project guidance.
