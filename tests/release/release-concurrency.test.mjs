import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = Bun.YAML.parse(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8'));

// Validate the exact GitHub expression structure, then model its two branches
// for synthetic event contexts without executing arbitrary workflow text.
function policy(github) {
  assert.ok(workflow.concurrency, 'Release requires workflow-level concurrency');
  const condition = "github.event_name == 'push' && github.ref_type == 'branch'";
  assert.equal(workflow.concurrency['cancel-in-progress'], '${{ ' + condition + ' }}');
  assert.equal(workflow.concurrency.group, '${{ ' + condition + " && format('sidex-release-push-{0}', github.ref) || format('sidex-release-isolated-{0}-{1}', github.run_id, github.run_attempt) }}");
  const cancel = github.event_name === 'push' && github.ref_type === 'branch';
  return { group: cancel ? `sidex-release-push-${github.ref}` : `sidex-release-isolated-${github.run_id}-${github.run_attempt}`, cancel };
}

const context = (event_name, ref_type, ref, run_id, run_attempt = 1) => ({ event_name, ref_type, ref, run_id, run_attempt });
const push = (branch, id) => context('push', 'branch', `refs/heads/${branch}`, id);

test('new branch pushes share a cancellation group only on the same branch', () => {
  const old = policy(push('fix-ts', 101));
  const next = policy(push('fix-ts', 102));
  assert.equal(old.group, next.group);
  assert.equal(next.cancel, true);
  assert.notEqual(next.group, policy(push('main', 103)).group);
});

test('manual and tag releases are isolated, including repeated runs of the same ref', () => {
  const contexts = [push('fix-ts', 201), context('workflow_dispatch', 'branch', 'refs/heads/fix-ts', 202), context('workflow_dispatch', 'branch', 'refs/heads/fix-ts', 203), context('push', 'tag', 'refs/tags/v1', 204), context('push', 'tag', 'refs/tags/v1', 205), context('workflow_dispatch', 'branch', 'refs/heads/fix-ts', 202, 2)];
  const policies = contexts.map(policy);
  assert.equal(new Set(policies.map(p => p.group)).size, contexts.length);
  assert.ok(policies.slice(1).every(p => p.cancel === false));
});

test('all six platform jobs remain in the same workflow run and keep fail-fast disabled', () => {
  assert.equal(workflow.jobs.build.strategy['fail-fast'], false);
  assert.equal(workflow.jobs.build.strategy.matrix.include.length, 6);
  assert.equal(workflow.jobs.build.concurrency, undefined);
});
