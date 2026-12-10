import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'bun:test';
import ts from 'typescript';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

test('extension notifications carry modal options and return the selected original item', () => {
  const { root } = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      const host = require('./src-tauri/extension-host/host.cjs');
      const assert = require('node:assert/strict');
      const events = [];
      host.on('event', event => events.push(event));
      const { window } = globalThis.__sidex_vscode_shim__;
      const item = { title: 'Open output', value: 42 };
      const response = window.showErrorMessage('Server failed', { modal: false }, item);
      const request = events.find(event => event.type === 'showMessageRequest');
      assert.deepEqual(request.items, ['Open output']);
      assert.equal(request.modal, false);
      host._handleMessageResponse(1, { requestId: request.id, value: 0 });
      assert.equal(await response, item);
      events.length = 0;
      const confirmation = window.showWarningMessage('Confirm', { modal: true, detail: 'Details' });
      const modal = events.find(event => event.type === 'showMessageRequest');
      assert.equal(modal.modal, true);
      assert.equal(modal.detail, 'Details');
      assert.deepEqual(modal.items, []);
      host._handleMessageResponse(1, { requestId: modal.id });
      assert.equal(await confirmation, undefined);
      process.exit(0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 5000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  } finally {
    cleanupBunVscodeShim(root);
  }
});

test('repeated extension errors share one silent notification and never take over quick input', async () => {
  const path = 'src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts';
  const source = readFileSync(path, 'utf8');
  const method = source.slice(source.indexOf('private async _onShowMessageRequest('), source.indexOf('private _langConfigDisposables'));
  const code = ts.transpileModule(`class Bridge { ${method} }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const severity = { Error: 3, Warning: 2, Info: 1 };
  const priority = { SILENT: 1, DEFAULT: 0 };
  const Bridge = new Function('_Severity', 'NotificationPriority', code + 'return Bridge;')(severity, priority);
  const bridge = new Bridge();
  const notifications = [];
  const responses = [];
  let dialog;
  let quickInputCount = 0;
  bridge._extensionMessageRequests = new Map();
  bridge._nextId = () => 0;
  bridge._send = response => responses.push(response.params);
  bridge.quickInputService = { pick: async () => { quickInputCount++; return undefined; } };
  bridge.notificationService = {
    prompt(level, message, choices, options) {
      notifications.push({ level, message, choices, options });
    }
  };
  bridge.dialogService = { prompt: async options => { dialog = options; return { result: undefined }; } };
  const first = bridge._onShowMessageRequest(1, 'error', 'Server failed', ['Open output']);
  const second = bridge._onShowMessageRequest(2, 'error', 'Server failed', ['Open output']);
  assert.equal(quickInputCount, 0);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].options.priority, priority.SILENT);
  notifications[0].choices[0].run();
  await Promise.all([first, second]);
  assert.deepEqual(responses, [{ requestId: 1, value: 0 }, { requestId: 2, value: 0 }]);
  await bridge._onShowMessageRequest(3, 'warning', 'Confirm', [], true, 'Details');
  assert.equal(dialog.detail, 'Details');
  assert.deepEqual(responses[2], { requestId: 3, value: undefined });
});
