---
name: sidex-development
description: Use mandatory multi-agent collaboration for every SideX request, including questions and small changes. Covers release branch selection, TDD, Bun verification, automatic commit and push, and GitHub Actions monitoring and repair.
---

# SideX development and delivery

## Mandatory multi-agent collaboration

For every top-level SideX request, the lead must start or reuse at least one real subagent. Delegate a concrete part of the current request early and work in parallel where possible. Task size never waives this requirement.

- For questions, read-only investigations and small changes, have a subagent independently check evidence, reproduce the issue or review the proposed answer or diff. Keep read-only work read-only.
- For larger changes, split independent work by module or responsibility and assign an independent review. Give each subagent a goal, scope, acceptance checks and expected output. Use one writer per file at a time. Coordinate shared interfaces and handoffs through the lead.
- Subagents must not spawn other agents. Work in the lead's selected worktree, respect the test-first sequence below, preserve others' changes and report findings, edited paths, checks and unresolved risks. Only the lead may switch branches, stage, commit, push or manage Actions checks.
- The lead collects and verifies the results, resolves disagreements, integrates changes and runs the applicable delivery checks. If a subagent fails, retry or reassign its work. If delegation is technically unavailable, disclose the limitation and identify any unreviewed work. Never present a self-review as a second agent's work.

The lead applies the project-wide procedures below once per request. Subagents follow the relevant editing and verification rules within their assignments.

## Before editing

1. Read the repository root `AGENTS.md` and the applicable nested project instructions.
2. Inspect `git status --short --branch` and `git worktree list`. Select the development branch below. Re-read the applicable instructions if they changed on switching branches.
3. Add executable regression tests before production changes. Run the new tests to establish the initial result. Do not remove, skip or weaken existing assertions merely to make the tests green.

## Select the development branch

Unless the user explicitly names another target, develop, commit and push on the latest remote `release-<major>.<minor>.<patch>` branch. Query live heads on `origin` for each task. Compare version numbers numerically, so `release-0.10.0` takes precedence over `release-0.9.9`. Ignore tags, local-only branches and suffixed names.

```bash
branch=$(git ls-remote --heads --sort=-version:refname origin 'refs/heads/release-*' |
  awk -F/ 'NF == 3 && $3 ~ /^release-[0-9]+\.[0-9]+\.[0-9]+$/ { print $3; exit }')
```

1. If the lookup fails or returns no match, resolve the access issue or ask for the target. Never silently fall back to the current checkout.
2. Fetch the selected head with `git fetch --no-tags origin "refs/heads/$branch:refs/remotes/origin/$branch"`. In single-branch clones, ensure Git can resolve the tracking ref by including `-c "remote.origin.fetch=+refs/heads/$branch:refs/remotes/origin/$branch"` on the Git commands below when needed.
3. Use the existing worktree for that branch when available. Otherwise run `git switch "$branch"` for an existing local branch or `git switch --track -c "$branch" "origin/$branch"` for a new local checkout. Preserve unrelated work in its original worktree.
4. Verify `git branch --show-current` equals `$branch` and `git rev-parse --abbrev-ref --symbolic-full-name '@{upstream}'` equals `origin/$branch`. Fast-forward with `git merge --ff-only "origin/$branch"`. Inspect any local-only commits or divergence before proceeding.

When the user requests a new release branch, create it from the requested base or the latest synchronized development head. Check for naming conflicts and set its upstream on the first push. The packaging script derives preview versions from the exact `release-X.Y.Z` branch, including the MSI numeric fields. When creating a new release branch, also align the checked-in app version in `package.json`, both Tauri app configs, `src-tauri/Cargo.toml` and the `sidex` entry of both Cargo lockfiles for local builds and tag validation. Keep internal crate versions independent. Create a tag only when explicitly requested.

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
4. For the default target, repeat the release lookup before pushing. If a newer branch appeared, preserve the work, apply only the task’s changes to the new target and verify again there. Confirm the branch and upstream. Use configured Git credentials and `git push` (or `git push -u origin <branch>` for an explicitly requested new branch). Never embed tokens in a URL, print secrets, force-push, or change remote configuration without authorization.
5. In the same shell, immediately follow a successful push with the local scheduler. Use `git push && bun scripts/schedule-actions-check.mjs` or append the same command to the initial upstream push. The script confirms that the branch on `origin` matches the local commit and prints the repository, branch, SHA, expected Release workflow, push and check times, worker PID and log path.
6. Finish the current turn as soon as the detached timer is scheduled. Report the commit and scheduled time. No foreground sleep, wait for the worker, or immediate Actions request. If the scheduler fails, report the scheduling error separately from the push outcome.

## Post-push CI verification and repair

Use only the cloud workspace background process. It requires authenticated `gh` and a running environment. Closing or suspending the environment may interrupt it. The worker saves its result under the common Git directory in `sidex-actions/<sha>.log`. It does not send messages or start an agent.

- At the start of the next SideX task, run `bun scripts/schedule-actions-check.mjs --show` to read the latest local snapshot without querying GitHub. Report relevant results and distinguish a timer with no recorded result from a successful build.
- The timer performs one status check 10 minutes (600 seconds) after the final push. A newer scheduled push replaces the previous marker. A user request to stop the pending check uses `bun scripts/schedule-actions-check.mjs --cancel` and leaves the remote build alone. At the deadline the worker skips cancelled or superseded SHAs, otherwise it queries push runs for that exact branch and SHA once and records each run URL, all jobs and failed or active steps.
- Report the recorded snapshot even when still queued, running, not dispatched or unavailable. Never wait for dispatch, poll, or schedule an automatic repeat. Verify shared preparation and all six Release platforms before reporting success.
- If a required job or step fails, use the failing job's available logs for diagnosis, without another status check. For code-caused failures, preserve unrelated edits, add regression tests where feasible, fix the source, run the applicable local tests and Bun build, then commit and push the repair. Only a newly pushed repair SHA starts a fresh independent 10-minute one-time check. Stop and report infrastructure, permission or missing-secret blockers instead of blindly modifying code, rerunning jobs or exposing credentials.
- Let existing workflow concurrency handle superseded push-triggered runs. Do not perform extra automatic status queries or cancellation checks. If the user explicitly requests manual cancellation, scope it to older queued or running push-triggered runs of the same repository, branch and workflow; exclude manual, tag and pull request runs. Do not cancel a build solely because it remains pending at the scheduled check.
- Obtain separate, explicit user approval for every modification to `.github/workflows/`. Do not infer further workflow authorization from a previous approval or a CI failure. Stop and report an actionable blocker when logs, permissions, secrets, external runner issues, or user decisions prevent safe progress.
- Additional status checks require an explicit user request.

In the final response report the verified local outcome, actual remote branch, commit hash, background check schedule and remaining limitations. Report CI results only when available. This file is tracked with the project. Re-read it at the beginning of future SideX tasks. The current user request takes precedence over older project guidance.
