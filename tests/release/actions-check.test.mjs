import { expect, test } from 'bun:test';

const job = { sha: '1'.repeat(40), branch: 'release-0.3.0', pushedAt: 10_000 };
const run = { id: 42, event: 'push', name: 'Release', head_sha: job.sha, head_branch: job.branch, status: 'in_progress', html_url: 'https://github.com/qiphon/sidex/actions/runs/42' };

async function simulate({ current = true, remote = job.sha, runs = [run] } = {}) {
  const { checkLater } = await import('../../scripts/schedule-actions-check.mjs');
  const events = [];
  const result = await checkLater(job, {
    now: () => job.pushedAt + 12,
    sleep: async ms => events.push(ms),
    current: () => current,
    head: branch => { events.push(branch); return remote; },
    api: path => {
      events.push(path);
      if (path.endsWith('/runs/42/jobs?per_page=100')) {
        return { jobs: [
          { name: 'Prepare shared frontend', conclusion: 'success' },
          { name: 'preview (windows-x64)', status: 'in_progress' },
          { name: 'macos-cross', conclusion: 'failure', steps: [{ name: 'Compile', conclusion: 'failure' }] }
        ] };
      }
      return { workflow_runs: runs };
    }
  });
  return { events, result };
}

test('one delayed snapshot reports only the pushed SHA, including running jobs and failed steps', async () => {
  const { events, result } = await simulate({ runs: [{ ...run, head_sha: 'old', id: 43 }, run] });
  expect(events).toEqual([
    599_988, job.branch,
    `repos/qiphon/sidex/actions/runs?event=push&branch=${job.branch}&head_sha=${job.sha}&per_page=100`,
    'repos/qiphon/sidex/actions/runs/42/jobs?per_page=100'
  ]);
  for (const text of [run.html_url, 'Prepare shared frontend', 'windows-x64', 'in_progress', 'macos-cross', 'failure', 'Compile']) {
    expect(result).toContain(text);
  }
});

test('a cancelled timer or superseded branch never contacts Actions', async () => {
  expect((await simulate({ current: false })).events).toEqual([599_988]);
  expect((await simulate({ remote: 'changed' })).events).toEqual([599_988, job.branch]);
});

test('missing release is reported once without polling', async () => {
  const { result, events } = await simulate({ runs: [] });
  expect(events).toHaveLength(3);
  expect(result).toContain('Release not dispatched');
});
