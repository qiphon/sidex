import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('release preflight rejects an incomplete syntax bundle', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-bundle-test-'));
  try {
    fs.mkdirSync(path.join(root, 'dist/extensions'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src-tauri/extension-host'), { recursive: true });
    for (const name of ['host.cjs', 'server.cjs']) fs.writeFileSync(path.join(root, 'src-tauri/extension-host', name), '');
    fs.writeFileSync(path.join(root, 'dist/extensions-meta.json'), '[]');
    const result = spawnSync(process.execPath, [path.resolve('scripts/verify-build-resources.js')], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /grammar|Oniguruma/i);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
