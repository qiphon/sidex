import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Keep activation hooks, disposable lists and profile state private to each case.
export function probe(...steps) {
  const shim = prepareBunVscodeShim();
  try {
    const data = join(shim.root, 'userdata');
    mkdirSync(data);
    for (const run of steps) {
      const child = Bun.spawnSync([process.execPath, '--no-install', '-e', `
        const a = require('node:assert/strict');
        const fs = require('node:fs'), path = require('node:path');
        const host = require('./src-tauri/extension-host/host.cjs');
        const v = require('vscode');
        const root = process.env.SIDEX_USER_DATA_DIR;
        const extensionPath = path.join(root, 'extensions', 'demo.example');
        const send = (type, params = {}) => host.handleMessage({ type, params });
        const init = (params = {}) => send('initialize', { windowId: 'one', workspaceId: 'demo',
          workspaceFolders: [root], isDefaultProfile: true, ...params });
        init();
        const context = (id = 'demo.example') => host._createExtensionContext(id, { extensionPath, manifest: {} });
        try { await (${run})(); console.log('verified'); process.exit(0); }
        catch (error) { console.error(error.stack); process.exit(1); }
      `], { timeout: 6000, env: { ...process.env, SIDEX_USER_DATA_DIR: data, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules } });
      assert.equal(child.exitCode, 0, child.stderr.toString());
      assert.match(child.stdout.toString(), /verified/);
    }
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}
