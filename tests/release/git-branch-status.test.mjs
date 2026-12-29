import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('SCM distinguishes outgoing, diverged and unpublished branches without guessing a remote', async () => {
  const { readGitBranchStatus } = await import('../../src/vs/workbench/contrib/scm/browser/gitBranchStatus.ts');
  const dir = mkdtempSync(join(tmpdir(), 'sidex-branch-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  const read = branch => readGitBranchStatus(async args => git(...args), branch);
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Alice');
    git('config', 'user.email', 'alice@example.org');
    const commit = message => git('commit', '--allow-empty', '-qm', message);
    commit('base');
    expect((await read('main')).publishRemotes).toEqual([]);
    git('remote', 'add', 'origin', join(dir, 'origin.git'));
    git('remote', 'add', 'fork', join(dir, 'fork.git'));
    expect((await read('main')).publishRemotes).toEqual(['fork', 'origin']);
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('branch', '--set-upstream-to=origin/main');
    commit('outgoing');
    commit('another outgoing');
    expect(await read('main')).toEqual({ ahead: 2, behind: 0, publishRemotes: [] });
    git('switch', '-q', '--detach', 'HEAD~2');
    commit('upstream');
    expect((await read('HEAD')).publishRemotes).toEqual([]);
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('switch', '-q', 'main');
    expect(await read('main')).toEqual({ ahead: 2, behind: 1, publishRemotes: [] });
    git('update-ref', '-d', 'refs/remotes/origin/main');
    expect((await read('main')).publishRemotes).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
