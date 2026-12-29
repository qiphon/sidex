import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';

export const bun = process.env.SIDEX_TEST_BUN_BINARY || 'bun';
export const hasBun = spawnSync(bun, ['--version'], { encoding: 'utf8' }).status === 0;
if (process.env.SIDEX_REQUIRE_BUN_TESTS === '1') {
  assert.ok(hasBun, 'Bun is required: set SIDEX_TEST_BUN_BINARY to its executable');
}
export const runtimes = [
  { name: 'bun', binary: bun, args: ['--no-install'], available: hasBun },
];
export function fixture(prefix) {
  // tsserver resolves dependency paths through realpath; on Darwin /var
  // is an alias for /private/var and on Windows TEMP may use 8.3 names.
  // Canonicalize the fixture, keeping every definition assertion intact.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  return {
    root,
    write(name, content) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return file;
    },
    // Windows can retain directory handles briefly after a process exits.
    // Node retries EPERM, EBUSY and related transient removal errors.
    dispose() { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); },
  };
}
export function installedOxc(write, platform) {
  write('node_modules/tinypool/dist/index.js', 'pool');
  write('node_modules/oxfmt/dist/cli-worker.js', 'worker');
  for (const tool of ['oxlint', 'oxfmt']) {
    const manifest = JSON.stringify({ version: tool === 'oxlint' ? '1.100.0' : '0.85.0', type: 'module' });
    write(`node_modules/${tool}/package.json`, manifest);
    write(`node_modules/${tool}/dist/cli.js`, 'cli');
    write(`node_modules/${tool}/LICENSE`, 'license');
    for (const arch of ['x64', 'arm64']) {
      const target = platform + '-' + arch + ({ linux: '-gnu', darwin: '', win32: '-msvc' })[platform];
      const dir = `node_modules/@${tool}/binding-${target}`;
      write(`${dir}/package.json`, manifest);
      write(`${dir}/${tool}.${target}.node`, 'native');
    }
  }
}

export function deadline(promise, label, ms = 10000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
  })]).finally(() => clearTimeout(timer));
}

// kill() only requests termination; Windows cannot remove a child's cwd
// until the process has actually stopped and its handles are closed.
export async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill();
  try {
    await deadline(closed, 'child close', 5000);
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await deadline(closed, 'child close after forced termination', 5000);
  }
}
