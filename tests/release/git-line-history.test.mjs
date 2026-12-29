import { expect, test } from 'bun:test';

const hash = '123456789abcdef0123456789abcdef012345678';
const blame = `${hash} 1 4 1
author Alice
author-mail <alice@example.org>
author-time 1710000000
summary [unsafe](command:run)
filename 说明.ts
\tconst value = 1;
`;

test('line blame is limited to the requested line and rejects stale or uncommitted content', async () => {
  const { readLineBlame } = await import('../../src/vs/workbench/contrib/scm/browser/gitLineHistory.ts');
  const run = async args => {
    expect(args).toEqual(['blame', '--line-porcelain', '-L', '4,4', '--', '说明.ts']);
    return blame;
  };
  const read = (text, git = run) => readLineBlame(git, '说明.ts', 4, text);
  const info = await read('const value = 1;');
  expect(info.hash).toBe(hash);
  expect(info.email).toBe('alice@example.org');
  expect(await read('stale')).toBeUndefined();
  expect(await read('const value = 1;', async () => blame.replace(hash, '0'.repeat(40)))).toBeUndefined();
  expect(await read('const value = 1;', async () => 'invalid')).toBeUndefined();
});

test('history treats commit subjects and unusual filenames as untrusted text', async () => {
  const { readLineBlame, historyMarkdown } = await import('../../src/vs/workbench/contrib/scm/browser/gitLineHistory.ts');
  const info = await readLineBlame(async () => blame, '说明.ts', 4, 'const value = 1;');
  const parts = historyMarkdown(info, '3\t1\t说明 文件.ts\0-\t-\tbin\0');
  expect(parts.every(part => !part.isTrusted)).toBe(true);
  expect(parts[0].value).not.toContain('[unsafe](command:run)');
  expect(parts[1].value).toContain('说明 文件.ts');
  expect(parts[1].value).toContain('+3');
  expect(parts[1].value).toContain('-1');
  expect(parts[1].value).toContain('bin');
  const lines = parts[1].value.split('\n').filter(line => line.includes(' | '));
  expect(lines.map(line => Bun.stringWidth(line.split(' | ')[0]))).toEqual([12, 12]);
});

test('local blame offers only file and line actions for the captured URI and line', async () => {
  const { URI } = await import('../../src/vs/base/common/uri.ts');
  const { historyMarkdown, readLineBlame } = await import('../../src/vs/workbench/contrib/scm/browser/gitLineHistory.ts');
  const info = await readLineBlame(async () => blame, '说明.ts', 4, 'const value = 1;');
  const uri = URI.file('/repo/说明 #% (1).ts');
  const [header, files] = historyMarkdown(info, '3\t1\t说明.ts\0', { uri, line: 4 });
  expect(header.value).toContain('(history: [file]');
  expect(header.value).toContain(' || [line]');
  expect(header.value).not.toContain('[unsafe](command:run)');
  expect(header.isTrusted).toEqual({ enabledCommands: ['sidex.git.viewFileHistory', 'sidex.git.viewLineHistory'] });
  expect(files.isTrusted).toBeFalsy();
  const links = Array.from(header.value.matchAll(/\]\((command:[^ )]+)/g), m => URI.parse(m[1]));
  expect(links.map(link => link.path)).toEqual(header.isTrusted.enabledCommands);
  for (const link of links) {
    const [file, line] = JSON.parse(decodeURIComponent(link.query));
    expect(URI.revive(file).toString()).toBe(uri.toString());
    expect(line).toBe(4);
  }
});
