import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';
import { DisposableMap } from '../../src/vs/base/common/lifecycle.ts';

test('language providers travel with the handshake and changes, including the last disposal', () => {
  const { root } = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      const assert = require('node:assert/strict');
      const host = require('./src-tauri/extension-host/host.cjs');
      host.initialize();
      const vs = globalThis.__sidex_vscode_shim__;
      const changes = [];
      host.on('event', msg => {
        if (msg.type === 'providerCapabilitiesChanged') changes.push(msg.capabilities);
      });
      const snapshot = () => host.handleMessage({ id: 1, type: 'getExtensionState', params: {} }).result.providerCapabilities;
      const tick = () => new Promise(resolve => setImmediate(resolve));
      const hover = vs.languages.registerHoverProvider('css', {});
      const completion = vs.languages.registerCompletionItemProvider('css', {}, '-');
      await tick();
      assert.deepEqual(snapshot(), host.handleMessage({ id: 2, type: 'getProviderCapabilities' }).result);
      assert.deepEqual(changes, [snapshot()]);
      hover.dispose();
      completion.dispose();
      await tick();
      assert.deepEqual(changes[1], {});
      assert.deepEqual(snapshot(), {});
      console.log('verified');
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 5000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString(), child.stderr.toString()).toContain('verified');
  } finally { cleanupBunVscodeShim(root); }
});

test('busy workers do not need another IPC round trip after each activation or after reconnect', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private _handleMessage('), source.indexOf('private _onExecuteWorkbenchCommand('))
    + source.slice(source.indexOf('private _onHandshake('), source.indexOf('private _queryAndRegisterProviders('));
  const { code } = await transform(`class Host { ${methods} }`, { loader: 'ts' });
  const timers = [];
  const Host = new Function('startupSpan', 'setTimeout', code + ';return Host;')(
    () => ({ ready() {}, failed() {} }), fn => timers.push(fn));
  const host = new Host();
  const state = { commands: [], webviewViewProviders: [], providerCapabilities: { hover: ['css'] } };
  const registered = [];
  let requests = 0;
  Object.assign(host, {
    _pendingInstalledExtensions: new Map(), _connected: true, _reconnectAttempts: 1,
    _request: async () => state, logService: { info() {}, warn() {} },
    _syncOpenDocuments() {}, _syncActiveEditor() {}, _startEditorTracking() {},
    _queryAndRegisterProviders: () => requests++,
    _registerProviders: caps => registered.push(caps),
  });
  const connect = () => host._onHandshake({ extensionCount: 0, extensions: [] });
  await connect();
  for (let i = 0; i < 47; i++) host._handleMessage({ type: 'extensionActivated' });
  host._handleMessage({ type: 'providerCapabilitiesChanged', capabilities: { completion: ['css'] } });
  host._handleMessage({ type: 'providerCapabilitiesChanged', capabilities: { completion: ['css'] } });
  state.providerCapabilities = {};
  await connect();
  for (const fn of timers.splice(0)) fn();
  expect(requests).toBe(0);
  expect(registered).toEqual([{ hover: ['css'] }, { completion: ['css'] }, {}]);
  // Previous hosts send only a change notification.
  delete state.providerCapabilities;
  await connect();
  host._handleMessage({ type: 'providerCapabilitiesChanged' });
  expect(requests).toBe(1);
  state.providerCapabilities = { hover: ['css'] };
  host._registerProviders = () => { throw new Error('invalid selector'); };
  host._workerReady = false;
  await connect();
  expect(host._workerReady).toBe(true);
  expect(host._capabilitiesQueried).toBe(false);
});

test('an already active worker advertises its live document and tree providers to each new window', () => {
  const { root } = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      const assert = require('node:assert/strict');
      const host = require('./src-tauri/extension-host/host.cjs');
      host.initialize();
      const vs = globalThis.__sidex_vscode_shim__;
      const snapshot = async () => (await host.handleMessage({ id: 1, type: 'getExtensionState', params: {} })).result;
      const history = vs.workspace.registerTextDocumentContentProvider('githd-logs', { provideTextDocumentContent: () => 'commit' });
      const tree = { getChildren: () => [], getTreeItem: item => item };
      const files = vs.window.createTreeView('githd.files', { treeDataProvider: tree, canSelectMany: true });
      const refs = vs.window.registerTreeDataProvider('githd.refs', tree);
      for (const state of [await snapshot(), await snapshot()]) {
        assert.deepEqual(state.virtualDocumentSchemes, ['githd-logs']);
        assert.deepEqual(state.treeDataProviders, [
          { viewId: 'githd.files', canSelectMany: true },
          { viewId: 'githd.refs', canSelectMany: false },
        ]);
      }
      history.dispose();
      files.dispose();
      refs.dispose();
      const empty = await snapshot();
      assert.deepEqual(empty.virtualDocumentSchemes, []);
      assert.deepEqual(empty.treeDataProviders, []);
      console.log('provider state verified');
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 5000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString(), child.stderr.toString()).toContain('provider state verified');
  } finally {
    cleanupBunVscodeShim(root);
  }
});

test('a reconnect restores history providers before document sync and reconciles missed changes', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private _handleMessage('), source.indexOf('private _onExecuteWorkbenchCommand('))
    + source.slice(source.indexOf('private _onHandshake('), source.indexOf('private _queryAndRegisterProviders('))
    + source.slice(source.indexOf('private _onRegisterTreeDataProvider('), source.indexOf('private _onTreeViewUpdate('));
  const { code } = await transform(`class Host { ${methods} }`, { loader: 'ts' });
  const Host = new Function('startupSpan', 'setTimeout', `${code}\nreturn Host;`)(() => ({ ready() {} }), () => {});
  const host = new Host();
  const state = {
    commands: [], webviewViewProviders: [], virtualDocumentSchemes: ['githd-logs'],
    treeDataProviders: [{ viewId: 'githd.files', canSelectMany: true }],
  };
  const calls = [];
  const tree = {};
  Object.assign(host, {
    _pendingInstalledExtensions: new Map(), _virtualDocuments: new DisposableMap(), _treeDataProviders: new Map(),
    _reconnectAttempts: 1, _nextId: () => 1, _getOrCreateTreeView: () => tree,
    _request: async type => type === 'getExtensionState' ? state : [{ label: 'changed.txt' }],
    _send: msg => calls.push(msg.params.event), logService: { info() {} },
    textModelResolver: { registerTextModelContentProvider(scheme) {
      calls.push(scheme);
      return { dispose() { calls.push('disposed'); } };
    } },
    _syncOpenDocuments: () => calls.push('documents'), _syncActiveEditor() {}, _startEditorTracking() {},
  });
  await host._onHandshake({ extensionCount: 0, extensions: [] });
  expect(calls).toEqual(['githd-logs', 'onView:githd.files', 'documents']);
  expect(tree.canSelectMany).toBe(true);
  expect((await tree.dataProvider.getChildren())[0].label).toEqual({ label: 'changed.txt' });
  await host._syncExtensionState();
  expect(calls).toHaveLength(3);
  state.virtualDocumentSchemes = [];
  state.treeDataProviders = [];
  await host._syncExtensionState();
  expect(calls.at(-1)).toBe('disposed');
  expect(tree.dataProvider).toBeUndefined();
  host._virtualDocuments.dispose();
});
