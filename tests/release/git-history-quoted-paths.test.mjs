import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URI } from '../../src/vs/base/common/uri.ts';
import { readGitRevision } from '../../src/vs/workbench/contrib/scm/browser/gitRevisionContent.ts';

function gitResource(file, ref = 'HEAD') {
  return URI.file(file).with({ scheme: 'git', query: JSON.stringify({ path: file, ref }) });
}

test('GitHD can compare both revisions when git show quotes a UTF-8 filename', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'sidex-quoted-'));
  try {
    const run = async (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    await run(repo, ['init', '-q']);
    mkdirSync(join(repo, 'src'));
    for (const title of ['before', 'after']) {
      writeFileSync(join(repo, 'src', '历史 #1.ts'), title);
      await run(repo, ['add', '.']);
      await run(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', title]);
    }
    const status = await run(repo, ['-c', 'core.quotePath=true', 'show', '--format=%h', '--name-status', 'HEAD']);
    const quoted = status.trim().split('\t').at(-1);
    expect(quoted).toStartWith('"src/');
    const file = join(repo, quoted);
    for (const [ref, title] of [['HEAD~', 'before'], ['HEAD', 'after']]) {
      expect(await readGitRevision(gitResource(file, ref), [URI.file(repo)], run)).toBe(title);
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('literal paths take precedence and invalid octal UTF-8 cannot change the revision path', async () => {
  const root = URI.file(tmpdir());
  const blobs = [];
  const read = (name, content) => readGitRevision(gitResource(join(tmpdir(), name)), [root], async (_, args) => {
    if (args[0] === 'rev-parse') return '';
    blobs.push(args.at(-1));
    return content;
  });
  expect(await read('"\\303\\251.txt"', 'literal')).toBe('literal');
  expect(await read('"\\377.txt"', undefined)).toBeNull();
  expect(await read('"\\056\\056/out"', undefined)).toBeNull();
  expect(blobs).toHaveLength(3);
});
