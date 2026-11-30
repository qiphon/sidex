import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('type-definition and implementation navigation are registered for both backends', () => {
  const source=fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts','utf8');
  assert.match(source,/this\._registerTsNavigationProviders\(\);\s*if \(this\._nativeTsEnabled\)/);
  const guest=fs.readFileSync('extensions-rust/typescript-language-extension/src/lib.rs','utf8');
  assert.match(guest,/tsserver_request\("typeDefinition"/);
  assert.match(guest,/tsserver_request\("implementation"/);
});
