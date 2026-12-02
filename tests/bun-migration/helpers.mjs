import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const bun = process.env.SIDEX_TEST_BUN_BINARY || 'bun';
export const hasBun = spawnSync(bun, ['--version'], { encoding: 'utf8' }).status === 0;
if (process.env.SIDEX_REQUIRE_BUN_TESTS === '1') {
  assert.ok(hasBun, 'Bun is required: set SIDEX_TEST_BUN_BINARY to its executable');
}
export const runtimes = [
  { name: 'node', binary: process.execPath, args: [], available: true },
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
    dispose() { fs.rmSync(root, { recursive: true, force: true }); },
  };
}
export function deadline(promise, label, ms = 10000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), ms);
  })]).finally(() => clearTimeout(timer));
}
