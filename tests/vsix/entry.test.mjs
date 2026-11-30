import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('desktop VSIX action is available without a local or remote VS Code server', () => {
  const s = fs.readFileSync('src/vs/workbench/contrib/extensions/browser/extensions.contribution.ts', 'utf8');
  assert.match(s, /installFromVSIX[\s\S]{0,2500}__SIDEX_TAURI__/);
  assert.match(s, /'install_extension'/);
});
