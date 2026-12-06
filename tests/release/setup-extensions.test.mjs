import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, existsSync, rmSync, symlinkSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

const core = ['css', 'html', 'javascript', 'scss', 'theme-defaults', 'typescript-basics'];
const names = [...core, ...Array.from({ length: 8 }, (_, i) => `extra-${i}`)];
const log = { log() {}, warn() {} };

function catalog(path, entries = names) {
  for (const name of entries) {
    const dir = join(path, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }));
  }
}

async function fixture(run) {
  const { setupBuiltinExtensions, VSCODE_VERSION } = await import('../../scripts/setup-extensions.mjs');
  const root = mkdtempSync(join(tmpdir(), 'sidex-extension-test-'));
  try {
    const source = join(root, 'source');
    const subtree = `vscode-${VSCODE_VERSION}/extensions`;
    catalog(join(source, subtree));
    const archive = join(root, 'valid.tar.gz');
    execFileSync('tar', ['-czf', '../valid.tar.gz', subtree], { cwd: source });
    await run({ root, archive, setup: options => setupBuiltinExtensions({ root, candidates: [], log, ...options }) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('HTML error response is rejected and fallback downloads the complete catalog', () => fixture(({ root, archive, setup }) => {
  const calls = [];
  setup({ attemptsPerSource: 1, download(url, target) {
    calls.push(url);
    if (calls.length === 1) writeFileSync(target, '<html>Bad Gateway</html>');
    else copyFileSync(archive, target);
  } });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain('github.com/microsoft/vscode/archive/');
  expect(calls[1]).toContain('codeload.github.com');
  for (const name of names) expect(existsSync(join(root, 'extensions', name, 'package.json'))).toBe(true);
}));

test('truncated gzip retries before publishing resources', () => fixture(({ root, archive, setup }) => {
  const calls = [];
  setup({ download(url, target) {
    calls.push(url);
    if (calls.length === 1) writeFileSync(target, Buffer.from([0x1f, 0x8b, 0x08]));
    else copyFileSync(archive, target);
  } });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toBe(calls[1]);
  expect(existsSync(join(root, 'extensions', 'extra-7', 'package.json'))).toBe(true);
}));

test('exhausted download failures preserve existing resources and fail explicitly', () => fixture(({ root, setup }) => {
  catalog(join(root, 'extensions'), core);
  let calls = 0;
  expect(() => setup({ download() { calls++; throw new Error('HTTP 503'); } })).toThrow(/extension catalog/i);
  expect(calls).toBe(4);
  expect(existsSync(join(root, 'extensions', 'css', 'package.json'))).toBe(true);
  expect(existsSync(join(root, 'extensions', 'extra-0'))).toBe(false);
}));

test('complete local catalog is reused, incomplete local catalog is ignored', () => fixture(({ root, archive, setup }) => {
  const partial = join(root, 'partial');
  const complete = join(root, 'complete');
  catalog(partial, names.filter(name => name !== 'html'));
  catalog(complete);
  setup({ candidates: [partial, complete], download() { throw new Error('unexpected network'); } });
  expect(existsSync(join(root, 'extensions', 'html', 'package.json'))).toBe(true);
  setup({ download() { throw new Error('unexpected network'); } });
  rmSync(join(root, 'extensions', 'html'), { recursive: true });
  let calls = 0;
  setup({ candidates: [partial], download(_url, target) { calls++; copyFileSync(archive, target); } });
  expect(calls).toBe(1);
}));

test('curl rejects HTTP errors and has bounded retries and timeouts', async () => {
  const { downloadArchive } = await import('../../scripts/setup-extensions.mjs');
  let args;
  downloadArchive('https://example.invalid/archive', 'archive.tar.gz', (_command, actual) => { args = actual; });
  for (const flag of ['--fail', '--location', '--retry', '--retry-all-errors', '--connect-timeout', '--max-time', '--retry-max-time']) {
    expect(args).toContain(flag);
  }
});

test('archive extraction uses a local relative filename, even on a Windows drive', async () => {
  const { extractArchive } = await import('../../scripts/setup-extensions.mjs');
  const stage = 'C:\\Users\\runner\\AppData\\Local\\Temp\\sidex';
  let call;
  extractArchive(stage, (command, args, options) => { call = { command, args, options }; });
  expect(call.command).toBe('tar');
  expect(call.args[1]).toBe('vscode.tar.gz');
  expect(call.options.cwd).toBe(stage);
  expect(call.args.some(arg => arg.includes('terminal-suggest/src/test/fixtures/symlink-test'))).toBe(true);
});

test('source-only symlink fixtures are excluded from the extracted extension catalog', () => fixture(({ root, archive, setup }) => {
  const fixtureDir = join(root, 'source', 'vscode-1.115.0', 'extensions', 'terminal-suggest', 'src', 'test', 'fixtures', 'symlink-test');
  mkdirSync(fixtureDir, { recursive: true });
  writeFileSync(join(fixtureDir, 'fixture.txt'), 'not a runtime asset');
  execFileSync('tar', ['-czf', '../valid.tar.gz', 'vscode-1.115.0/extensions'], { cwd: join(root, 'source') });
  setup({ download(_url, target) { copyFileSync(archive, target); } });
  expect(existsSync(join(root, 'extensions', 'terminal-suggest', 'src', 'test', 'fixtures', 'symlink-test', 'fixture.txt'))).toBe(false);
}));

test.skipIf(process.platform === 'win32')('copying local or cached extensions never publishes dangling symlinks to dist', async () => {
  const { copyExtensionCatalog } = await import('../../scripts/setup-extensions.mjs');
  await fixture(({ root, setup }) => {
    const source = join(root, 'local');
    catalog(source);
    const link = join(source, 'extra-0', 'broken.sh');
    symlinkSync('missing.sh', link);
    setup({ candidates: [source], download() { throw new Error('unexpected network'); } });
    expect(() => lstatSync(join(root, 'extensions', 'extra-0', 'broken.sh'))).toThrow();
    symlinkSync('missing.sh', join(root, 'extensions', 'extra-1', 'broken.sh'));
    copyExtensionCatalog(join(root, 'extensions'), join(root, 'dist', 'extensions'), log);
    expect(() => lstatSync(join(root, 'dist', 'extensions', 'extra-1', 'broken.sh'))).toThrow();
    expect(existsSync(join(root, 'dist', 'extensions', 'extra-0', 'package.json'))).toBe(true);
  });
});
