import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

function exerciseHost() {
  const assert = require('node:assert/strict');
  const shim = require('./src-tauri/extension-host/bun-vscode-shim.cjs');
  const { root } = shim.prepareBunVscodeShim();
  process.env.SIDEX_BUN_SHIM_DIR = root;
  const host = require('./src-tauri/extension-host/host.cjs');
  const uri = 'file:///delta-test.ts';
  const resync = [];
  host.on('event', event => { if (event.type === 'documentResyncRequired') resync.push(event.uri); });
  const send = (type, params) => host.handleMessage({ id: 1, type, params: { uri, ...params } });
  send('documentOpened', { languageId: 'typescript', version: 1, text: '😀a\r\nb\u200b' });
  try {
    const reply = send('documentChanged', { previousVersion: 1, version: 2, changes: [
      { rangeOffset: 5, rangeLength: 1, text: 'B' }, { rangeOffset: 2, rangeLength: 1, text: 'A' }
    ] });
    assert.equal(reply.result, true);
    assert.equal(host._textDocuments.get(uri).text, '😀A\r\nB\u200b');
    assert.equal(host._textDocuments.get(uri).version, 2);
    assert.ok(send('documentChanged', { previousVersion: 1, version: 3, changes: [{rangeOffset:0,rangeLength:1,text:'x'}] }).error);
    assert.ok(send('documentChanged', { previousVersion: 2, version: 3, changes: [{rangeOffset:99,rangeLength:1,text:'x'}] }).error);
    assert.deepEqual(resync, [uri, uri]);
    assert.equal(host._textDocuments.get(uri).text, '😀A\r\nB\u200b');
    assert.equal(host._textDocuments.get(uri).version, 2);
    assert.equal(send('documentChanged', { version: 4, text: 'replacement', changes: [] }).result, true);
    assert.equal(host._textDocuments.get(uri).text, 'replacement');
  } finally { send('documentClosed', {}); shim.cleanupBunVscodeShim(root); }
  console.log('delta assertions complete');
}

test('extension host applies versioned UTF-16 deltas atomically without a snapshot', () => {
  const result = spawnSync(process.execPath, ['-e', `(${exerciseHost.toString()})()`], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /delta assertions complete/, result.stderr || result.stdout);
});

test('normal workbench edits carry only deltas and include a recovery version', () => {
  const source = fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const change = source.slice(source.indexOf('private _trackDocumentChanges('), source.indexOf('private _syncActiveEditor('));
  assert.match(change, /previousVersion/);
  assert.match(change, /documentResyncRequired|isFlush/);
  assert.doesNotMatch(change, /const text = sanitizeForExtHost\(model.getValue\(\)\)/);
});
