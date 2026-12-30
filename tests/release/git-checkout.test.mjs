import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('checkout preserves ref identity, reuses tracking branches and never restores a path', async () => {
  const { listCheckoutRefs, checkoutRef } = await import('../../src/vs/workbench/contrib/scm/common/gitCheckout.ts');
  const dir = mkdtempSync(join(tmpdir(), 'sidex-refs-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
  const run = async args => git(...args);
  try {
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Alice');
    git('config', 'user.email', 'alice@example.org');
    const file = join(dir, 'gone');
    writeFileSync(file, 'committed');
    git('add', '.');
    git('commit', '-qm', 'a | b <test>');
    git('tag', 'same');
    git('commit', '--allow-empty', '-qm', 'next');
    git('branch', 'same');
    git('branch', 'origin/local');
    git('remote', 'add', 'fork', join(dir, 'fork.git'));
    const remote = 'refs/remotes/fork/feature/HEAD-fix';
    git('update-ref', remote, 'HEAD');
    git('symbolic-ref', 'refs/remotes/fork/HEAD', remote);

    const refs = await listCheckoutRefs(run);
    expect(refs.map(r => r.id).sort()).toEqual([
      'refs/heads/main', 'refs/heads/origin/local', 'refs/heads/same', remote, 'refs/tags/same'
    ]);
    expect(refs.filter(r => r.current).map(r => r.name)).toEqual(['main']);
    expect(refs.find(r => r.id === 'refs/tags/same').subject).toBe('a | b <test>');
    await checkoutRef(run, 'refs/heads/origin/local');
    expect(git('branch', '--show-current').trim()).toBe('origin/local');
    await checkoutRef(run, 'refs/heads/same');
    expect(git('branch', '--show-current').trim()).toBe('same');
    await checkoutRef(run, 'refs/tags/same');
    expect(git('branch', '--show-current').trim()).toBe('');
    expect(git('rev-parse', 'HEAD')).toBe(git('rev-parse', 'refs/tags/same'));

    await checkoutRef(run, remote);
    expect(git('branch', '--show-current').trim()).toBe('feature/HEAD-fix');
    expect(git('rev-parse', '--symbolic-full-name', '@{upstream}').trim()).toBe(remote);
    git('branch', '-m', 'renamed');
    git('checkout', '-q', 'main');
    await checkoutRef(run, remote);
    expect(git('branch', '--show-current').trim()).toBe('renamed');

    writeFileSync(file, 'my edit');
    for (const invalid of ['gone', 'refs/heads/gone', '--force', 'refs/heads/--force']) {
      await expect(checkoutRef(run, invalid)).rejects.toThrow();
    }
    expect(readFileSync(file, 'utf8')).toBe('my edit');
    expect(git('branch', '--show-current').trim()).toBe('renamed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
