import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('desktop Quick Open submits the complete query before limiting results', () => {
  const source = fs.readFileSync('src/vs/workbench/contrib/search/browser/anythingQuickAccess.ts', 'utf8');
  assert.match(source, /if \(\(globalThis as any\)\.__SIDEX_TAURI__ === true\) \{\s*const result = await this\.doGetFileSearchResults\(query\.original, token\)/);
});
