import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('desktop CLI has a dedicated argument parser and launch-request integration', () => {
  assert.ok(fs.existsSync('src-tauri/src/cli/args.rs'));
  const main = fs.readFileSync('src-tauri/src/main.rs', 'utf8');
  assert.match(main, /cli::/);
});
