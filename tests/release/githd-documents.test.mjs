import { expect, test } from 'bun:test';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

test('GitHD history document retains its URI, generated text and language', async () => {
  const { root } = prepareBunVscodeShim();
  const result = Bun.spawnSync([process.execPath, '-e', `
    await import('./src-tauri/extension-host/host.cjs');
    const { strict: assert } = require('node:assert');
    const vs = globalThis.__sidex_vscode_shim__;
  const uri = vs.Uri.parse('githd-logs://history//Git History');
  const registration = vs.workspace.registerTextDocumentContentProvider(uri.scheme, {
    provideTextDocumentContent: () => 'commit 123'
  });
  try {
    const doc = await vs.workspace.openTextDocument(uri);
    assert.equal(doc.uri.toString(), uri.toString());
    assert.equal(doc.getText(), 'commit 123');
    assert.equal((await vs.languages.setTextDocumentLanguage(doc, 'githd')).languageId, 'githd');
  } finally { registration.dispose(); }
  `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root } });
  cleanupBunVscodeShim(root);
  expect(result.stderr.toString()).not.toContain('AssertionError');
  expect(result.exitCode).toBe(0);
});
