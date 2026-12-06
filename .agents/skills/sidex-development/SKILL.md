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
6. Start the post-push GitHub Actions verification loop below. A local commit or successful push alone is not a successful build.

## Post-push CI verification and repair

After every successful push, record the repository, branch, exact remote commit SHA and expected build workflows. Immediately query GitHub Actions for that SHA using the configured GitHub connection (or authenticated `gh` CLI). Check again every **180 seconds (3 minutes)** while the development task is active, until all required jobs succeed, a real blocker requires the user's decision, the user stops the task, or the **40-minute (2,400-second) monitoring deadline** is reached, whichever comes first.

- **Immediate success exit:** On the first check that confirms every required job for the latest pushed SHA has completed with `success` (including all six Release matrix platforms), stop the monitoring loop immediately and deliver the final result from that check. Do not sleep for another interval, perform an extra confirmation poll, or continue monitoring until the 40-minute deadline. Cancel only local monitoring timers or background polling tasks; leave the completed GitHub workflow untouched. The 40-minute deadline is a maximum, not a minimum.
- **Immediate failure exit:** On the first check that detects any required job or step with a `failure` conclusion, stop the status polling loop for that SHA immediately and cancel local polling timers. Inspect that failure's step and logs and start diagnosis and repair without waiting for the other platforms or polling the failed SHA again. Once a code/build repair has been tested and pushed, monitor only the new SHA within the original deadline. Scoped superseded-run cancellation is a separate operation, not continued status monitoring. For infrastructure or permission blockers, report the actionable blocker instead of blindly modifying code.
- Start the deadline at the first post-push monitoring check for the current development task. Include time spent waiting for dispatch, queued runners, execution, API retries and repair cycles; do not reset the deadline on a repair commit or workflow rerun. Before each wait or query, check the remaining time and shorten the final wait to the deadline. Never start another poll after 40 minutes.
- At the deadline, stop checking even if jobs remain queued or running. Report the branch, latest monitored SHA, run URL, each platform's last observed status, any confirmed failures and that monitoring stopped at the time limit. Leave remote Actions jobs running; do not cancel, rerun, or mark them failed merely because monitoring timed out. Resume monitoring only when explicitly requested by the user.

- Match runs by branch and `head_sha`; inspect all required matrix jobs, not only the aggregate workflow status. For a newly pushed SHA with no run yet, wait for dispatch; do not mistake an older green run for success. Treat `queued`, `in_progress`, `requested`, `waiting` and other nonterminal states as pending.
- Once GitHub Actions shows a run triggered by the push for the exact new SHA, cancel superseded push-triggered runs of that same workflow on the same branch in the same repository. Confirm the remote branch still points to the new SHA and check that each candidate targets an older ancestor commit and is still queued or in progress. Apply this independently to each workflow as its replacement appears. Keep manual, tag, and pull request runs outside the cancellation scope.
- Use the configured GitHub connection or authenticated `gh run cancel <run-id> --repo <owner/repo>`. Verify each cancellation and report the old and replacement run links. If cancellation is denied or unavailable, report the blocker and continue monitoring the new run within the original deadline.
- When a terminal job fails, inspect the failing step and available logs. Distinguish reproducible code/build failures from unavailable runners, infrastructure, permissions, missing secrets, cancellation or superseded commits. Do not expose credentials from logs or blindly rerun failures.
- For code-caused failures, while time remains, return to the local checkout, confirm the branch head and preserve unrelated edits, add a regression test where feasible, fix the source, run the applicable local tests and Bun build, commit and push the repair automatically. Monitor the new remote SHA within the original deadline. Repeat only while time remains; never weaken assertions, skip required jobs or force-push just to obtain a green status.
- Obtain separate, explicit user approval for every modification to `.github/workflows/`. Do not infer further workflow authorization from a previous approval or a CI failure. Stop and report an actionable blocker when logs, permissions, secrets, external runner issues, or user decisions prevent safe progress.
- Report progress at each meaningful status change, including the run URL, platform, failed step or repair commit. Report final success only after all required jobs for the latest repair SHA have completed successfully. If the development session cannot keep the 3-minute watch active, report the last observed state and the monitoring limitation; do not claim unattended monitoring or future repair is guaranteed.

In the final response report the verified local and CI outcomes, actual remote branch and commit hash, and any remaining limitations. This file is tracked with the project. Re-read it at the beginning of future SideX tasks; the current user request takes precedence over older project guidance.
