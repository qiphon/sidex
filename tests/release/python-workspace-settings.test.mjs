import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { URI } from '../../src/vs/base/common/uri.ts';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

test('Python settings reach the correct workspace before activation and refresh when removed', () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private _syncActiveEditor()'), source.indexOf('private _sendActiveEditor()'));
  const { code } = transformSync('class Bridge { ' + methods + ' }', { loader: 'ts' });
  const Bridge = new Function(code + 'return Bridge;')();
  const bridge = new Bridge();
  const folders = ['/workspace', '/workspace/client'].map(file => ({ uri: URI.file(file) }));
  const key = 'python.defaultInterpreterPath';
  const messages = [];
  let change;
  let override = '/workspace/client/.venv/bin/python';
  bridge.workspaceContextService = { getWorkspace: () => ({ folders }), onDidChangeWorkspaceFolders() {} };
  bridge.configurationService = {
    keys: () => ({ user: [key, 'unrelated.secret'], workspace: ['python.languageServer'], workspaceFolder: [] }),
    getConfigurationData: () => ({ folders: [[folders[1].uri, { keys: [key, 'python-envs.defaultEnvManager', 'other.secret'] }]] }),
    inspect(name, { resource } = {}) {
      if (name === 'python.languageServer') return { value: 'Jedi', workspaceValue: 'Jedi' };
      if (name === 'python-envs.defaultEnvManager') {
        const value = resource === folders[1].uri ? 'ms-python.python:venv' : undefined;
        return { value, workspaceFolderValue: value };
      }
      assert.equal(name, key);
      const workspaceFolderValue = resource === folders[1].uri ? override : undefined;
      return { value: workspaceFolderValue ?? 'python3', userValue: 'python3', workspaceFolderValue };
    },
    onDidChangeConfiguration(listener) { change = listener; },
  };
  bridge.editorService = { onDidActiveEditorChange() {} };
  bridge._connected = true;
  bridge._nextId = () => 1;
  bridge._register = () => {};
  bridge._send = msg => messages.push(msg);
  bridge._sendWorkspaceFolders();
  assert.equal(messages[0].type, 'setConfiguration');
  const initial = messages.splice(0);
  bridge._syncActiveEditor();
  override = undefined;
  change({ affectsConfiguration: section => section === 'python' });
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      const host = require('./src-tauri/extension-host/host.cjs');
      process.removeAllListeners('uncaughtException'); // Let assertion failures terminate the test worker.
      const { workspace, Uri } = require('vscode');
      for (const msg of ${JSON.stringify(initial)}) host.handleMessage(msg);
      const child = workspace.getConfiguration('python', Uri.file('/workspace/client/app.py'));
      const parent = workspace.getConfiguration('python', Uri.file('/workspace/run.py'));
      assert.equal(child.get('defaultInterpreterPath'), '/workspace/client/.venv/bin/python');
      assert.equal(workspace.getConfiguration('python-envs', Uri.file('/workspace/client/app.py')).get('defaultEnvManager'), 'ms-python.python:venv');
      assert.equal(workspace.getConfiguration('python-envs', Uri.file('/workspace/run.py')).get('defaultEnvManager'), undefined);
      assert.equal(child.toJSON().defaultInterpreterPath, child.get('defaultInterpreterPath'));
      assert.equal(child.inspect('defaultInterpreterPath').globalValue, 'python3');
      assert.equal(child.inspect('defaultInterpreterPath').workspaceFolderValue, '/workspace/client/.venv/bin/python');
      assert.equal(parent.get('defaultInterpreterPath'), 'python3');
      assert.equal(parent.inspect('languageServer').workspaceValue, 'Jedi');
      await child.update('defaultInterpreterPath', '/workspace/client/conda/bin/python', 3);
      assert.equal(child.get('defaultInterpreterPath'), '/workspace/client/conda/bin/python');
      assert.equal(parent.get('defaultInterpreterPath'), 'python3');
      let changed = false;
      workspace.onDidChangeConfiguration(event => { changed = event.affectsConfiguration('python.defaultInterpreterPath'); });
      for (const msg of ${JSON.stringify(messages)}) host.handleMessage(msg);
      assert.equal(changed, true);
      assert.equal(child.get('defaultInterpreterPath'), 'python3');
      assert.equal(child.inspect('defaultInterpreterPath').workspaceFolderValue, undefined);
      process.exit(0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 5000 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
});
