// Run in a fresh checkout on a machine/image provisioned with Bun, Rust,
// Go and system build tools, but without Node/npm/npx.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const bun = process.env.SIDEX_TEST_BUN_BINARY || 'bun';
const timeout = 30 * 60 * 1000;
function run(args) {
  const result = spawnSync(bun, args, {cwd:root, encoding:'utf8', timeout, maxBuffer:16*1024*1024});
  assert.equal(result.status, 0, result.error?.message || result.stderr || result.stdout);
  return result.stdout;
}
function checkEnvironment() {
  const names = process.platform === 'win32' ? ['node.exe','npm.cmd','npx.cmd','npm.exe','npx.exe'] : ['node','npm','npx'];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const found = dirs.flatMap(dir => names.map(name => path.join(dir,name)).filter(file => fs.existsSync(file)));
  assert.deepEqual(found, [], 'provision a clean host without Node/npm/npx on PATH');
  assert.match(run(['-e','console.log(process.versions.bun || "NOT_BUN")']), /^\d+\./);
}

test('ENV: Bun-only machine can execute the toolchain', checkEnvironment);
test('PKG: frozen install succeeds twice with unchanged lockfile', () => {
  checkEnvironment();
  const lockfile = ['bun.lock','bun.lockb'].find(name => fs.existsSync(path.join(root,name)));
  assert.ok(lockfile,'missing Bun lockfile');
  const original = fs.readFileSync(path.join(root,lockfile));
  for (let i=0;i<2;i++) {
    run(['install','--frozen-lockfile']);
    assert.deepEqual(fs.readFileSync(path.join(root,lockfile)),original);
  }
  assert.match(run(['run','--bun','vite','--version']), /vite/i);
  assert.match(run(['run','--bun','tauri','--version']), /tauri/i);
});

test('BUILD: real frontend build produces application and syntax resources', () => {
  checkEnvironment();
  run(['run','build']);
  for (const name of ['index.html','extensions-meta.json','onig.wasm']) {
    assert.ok(fs.statSync(path.join(root,'dist',name)).size > 0,name);
  }
});

for (const name of ['test:marketplace','test:backup','test:preferences','test:ts-navigation','test:editor-p0','test:bun','test:all']) {
  test(`REGRESSION: ${name} succeeds without Node`, () => {
    checkEnvironment();
    run(['run',name]);
  });
}
