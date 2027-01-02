import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Keep activation hooks, disposable lists and profile state private to each case.
function probe(...steps) {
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

apiCase(['extensions.all', 'extensions.getExtension', 'extensions.onDidChange', 'Extension.id', 'Extension.extensionUri',
  'Extension.extensionPath', 'Extension.isActive', 'Extension.packageJSON', 'Extension.extensionKind', 'Extension.exports',
  'Extension.activate', 'ExtensionContext.subscriptions', 'ExtensionContext.extensionUri', 'ExtensionContext.extensionPath',
  'ExtensionContext.extensionMode', 'ExtensionContext.extension', 'ExtensionContext.asAbsolutePath'],
'concurrent calls activate a disk extension once and release its subscriptions on deactivation', () => probe(async () => {
  fs.mkdirSync(extensionPath, { recursive: true });
  const manifest = { publisher: 'demo', name: 'example', version: '1.0.0', main: './index.cjs' };
  fs.writeFileSync(path.join(extensionPath, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(extensionPath, 'index.cjs'), `
    let count = 0;
    exports.activate = async context => {
      const result = { context, count: ++count, disposed: false };
      context.subscriptions.push({ dispose() { result.disposed = true; } });
      await Bun.sleep(1);
      return result;
    };
  `);
  const changes = [];
  v.extensions.onDidChange(() => changes.push(v.extensions.all.map(e => e.id)));
  const loaded = await send('loadExtension', { extensionPath });
  a.equal(loaded.error, undefined);
  a.deepEqual(changes, [['demo.example']]);
  const ext = v.extensions.getExtension('DEMO.Example');
  a.equal(ext.id, 'demo.example');
  a.equal(ext.packageJSON.version, manifest.version);
  a.equal(ext.extensionKind, v.ExtensionKind.UI);
  a.equal(ext.extensionUri.fsPath, extensionPath);
  a.equal(ext.extensionPath, extensionPath);
  a.equal(ext.isActive, false);
  a.equal(ext.exports, undefined);
  const [first, second] = await Promise.all([ext.activate(), ext.activate()]);
  a.equal(first, second);
  a.equal(first.count, 1);
  a.equal(ext.isActive, true);
  a.equal(ext.exports, first);
  const c = first.context;
  a.equal(c.extension.id, ext.id);
  a.equal(c.extension.exports, first);
  a.equal(c.extensionMode, v.ExtensionMode.Production);
  a.equal(c.extensionPath, extensionPath);
  a.equal(c.extensionUri.fsPath, extensionPath);
  a.equal(c.asAbsolutePath('lib/../assets/icon.svg'), path.join(extensionPath, 'assets', 'icon.svg'));
  a.equal(c.subscriptions.length, 1);
  await send('deactivateExtension', { extensionId: ext.id });
  a.equal(first.disposed, true);
  a.equal(ext.isActive, false);
  a.equal(ext.exports, undefined);
}));

apiCase(['ExtensionContext.workspaceState', 'ExtensionContext.globalState', 'ExtensionContext.storageUri',
  'ExtensionContext.storagePath', 'ExtensionContext.globalStorageUri', 'ExtensionContext.globalStoragePath',
  'ExtensionContext.logUri', 'ExtensionContext.logPath', 'Memento.keys', 'Memento.get', 'Memento.get#2', 'Memento.update'],
'mementos isolate scopes, snapshot JSON values and persist updates across host restarts', () => probe(async () => {
  const c = context(), state = c.workspaceState;
  a.equal(c.storagePath, path.join(root, 'User', 'workspaceStorage', 'demo', 'demo.example'));
  a.equal(c.storageUri.fsPath, c.storagePath);
  a.equal(c.globalStoragePath, path.join(root, 'User', 'globalStorage', 'demo.example'));
  a.equal(c.globalStorageUri.fsPath, c.globalStoragePath);
  a.equal(c.logPath, path.join(root, 'logs', 'extension-host', 'demo.example'));
  a.equal(c.logUri.fsPath, c.logPath);
  a.equal(state.get('missing'), undefined);
  a.equal(state.get('missing', 2), 2);
  const obj = { count: 1 };
  const saving = state.update('data', obj);
  obj.count = 5;
  await saving;
  await state.update('obsolete', false);
  a.equal(state.get('obsolete', true), false);
  await state.update('obsolete', undefined);
  a.deepEqual(state.keys(), ['data']);
  a.deepEqual(state.get('data'), { count: 1 });
  await c.globalState.update('data', null);
  a.equal(context('demo.other').workspaceState.get('data'), undefined);
  init({ workspaceId: 'other' });
  a.equal(state.get('data'), undefined);
  a.equal(c.globalState.get('data', true), null);
  init({ workspaceFolders: [] });
  a.equal(c.storageUri, undefined);
  a.equal(c.storagePath, undefined);
}, async () => {
  a.deepEqual(context().workspaceState.get('data'), { count: 1 });
  a.deepEqual(context().workspaceState.keys(), ['data']);
  a.equal(context().globalState.get('data', true), null);
}));

apiCase(['ExtensionContext.secrets', 'SecretStorage.get', 'SecretStorage.store', 'SecretStorage.delete',
  'SecretStorage.keys', 'SecretStorage.onDidChange', 'SecretStorageChangeEvent.key'],
'secret events expose keys only and values stay isolated across profiles without JSON persistence', () => probe(async () => {
  const secrets = context().secrets, changes = [];
  const sub = secrets.onDidChange(e => changes.push(e));
  a.equal(await secrets.get('auth'), undefined);
  await secrets.store('auth', 'demo-value');
  a.equal(await secrets.get('auth'), 'demo-value');
  a.deepEqual(await secrets.keys(), ['auth']);
  a.equal(await context('demo.other').secrets.get('auth'), undefined);
  init({ isDefaultProfile: false, profileId: 'other' });
  a.deepEqual(await secrets.keys(), []);
  await secrets.store('other', 'other-value');
  init();
  a.deepEqual(await secrets.keys(), ['auth']);
  await secrets.delete('auth');
  a.equal(await secrets.get('auth'), undefined);
  sub.dispose();
  await secrets.store('session', 'transient-value');
  a.deepEqual(changes, [{ key: 'auth' }, { key: 'other' }, { key: 'auth' }]);
  a.deepEqual(fs.readdirSync(root), []);
}, async () => {
  a.deepEqual(await context().secrets.keys(), []);
}));

apiCase(['Event.[call]', 'EventEmitter.event', 'EventEmitter.fire', 'EventEmitter.dispose', 'Disposable.dispose'],
'event subscriptions retain their receiver and disposing one duplicate twice leaves the other intact', () => probe(() => {
  const emitter = new v.EventEmitter(), disposables = [], calls = [];
  const sub = emitter.event(function (value) { this.push(value); }, calls, disposables);
  a.equal(disposables[0], sub);
  const listener = n => calls.push(n * 10);
  const first = emitter.event(listener);
  const second = emitter.event(listener);
  emitter.fire(1);
  first.dispose();
  first.dispose();
  emitter.fire(2);
  sub.dispose();
  emitter.fire(3);
  second.dispose();
  emitter.dispose();
  emitter.event(listener);
  emitter.fire(4);
  a.deepEqual(calls, [1, 10, 10, 2, 20, 30]);
}));

apiCase(['window.tabGroups', 'TabGroups.all', 'TabGroups.activeTabGroup', 'TabGroups.onDidChangeTabs',
  'TabGroups.onDidChangeTabGroups', 'TabGroups.close', 'TabGroups.close#2', 'TabGroup.isActive', 'TabGroup.viewColumn',
  'TabGroup.activeTab', 'TabGroup.tabs', 'TabChangeEvent.opened', 'TabChangeEvent.changed', 'TabChangeEvent.closed',
  'TabGroupChangeEvent.opened', 'TabGroupChangeEvent.changed', 'TabGroupChangeEvent.closed', 'Tab.group', 'Tab.label',
  'Tab.isActive', 'Tab.isDirty', 'Tab.isPinned', 'Tab.isPreview', 'Tab.input', 'TabInputText.uri'],
'tab and group close await confirmation, reject stale handles and preserve focus across split editors', () => probe(async () => {
  const groups = v.window.tabGroups, groupChanges = [], tabChanges = [], requests = [];
  groups.onDidChangeTabGroups(e => groupChanges.push(e));
  groups.onDidChangeTabs(e => tabChanges.push(e));
  let allow = false;
  host.on('event', event => {
    if (event.type !== 'closeTabs') return;
    requests.push([event.windowId, event.kind, event.ids, event.preserveFocus]);
    send('messageResponse', { requestId: event.requestId, value: allow });
  });
  const tab = { label: 'a.ts', isActive: true, isDirty: false, isPinned: true, isPreview: false,
    input: { kind: 'text', uri: 'file:///demo/a.ts' } };
  const left = { id: 1, viewColumn: 1, isActive: true, tabs: [{ ...tab, id: 31 }] };
  const right = { id: 2, viewColumn: 2, isActive: false, tabs: [{ ...tab, id: 32 }] };
  const sync = (...groups) => send('tabGroupsChanged', { windowId: 'one', groups: structuredClone(groups) });
  sync(left, right);
  const [one, two] = groups.all, first = one.activeTab;
  a.equal(groups.activeTabGroup, one);
  a.equal(one.isActive, true);
  a.equal(two.viewColumn, 2);
  a.equal(one.tabs[0], first);
  a.equal(first.group, one);
  a.equal(first.label, 'a.ts');
  a.equal(first.isActive, true);
  a.equal(first.isPinned, true);
  a.equal(first.isPreview, false);
  a.equal(first.input.uri.path, '/demo/a.ts');
  a.deepEqual(groupChanges[0].opened, [one, two]);
  a.deepEqual(tabChanges[0].opened, [first, two.activeTab]);
  a.equal(await groups.close(first, true), false);
  a.equal(one.activeTab, first);
  left.tabs[0].isDirty = true;
  left.isActive = false;
  right.isActive = true;
  sync(left, right);
  a.equal(first.isDirty, true);
  a.deepEqual(tabChanges[1].changed, [first]);
  a.deepEqual(groupChanges[1].changed, [one, two]);
  allow = true;
  a.equal(await groups.close([first, first]), true);
  a.equal(await groups.close([one], true), true);
  sync(right);
  a.deepEqual(tabChanges[2].closed, [first]);
  a.deepEqual(groupChanges[2].closed, [one]);
  await a.rejects(groups.close(first));
  await a.rejects(groups.close(one));
  a.deepEqual(requests, [['one', 'tabs', [31], true], ['one', 'tabs', [31], undefined], ['one', 'groups', [1], true]]);
}));

apiCase(['env.clipboard', 'Clipboard.readText', 'Clipboard.writeText'],
'clipboard operations use the originating desktop and never broadcast text to other windows', () => probe(async () => {
  // Exercise both real message dispatchers against an isolated clipboard.
  const cp = require('node:child_process');
  let shellCalls = 0;
  cp.execSync = () => { shellCalls++; throw new Error('No system commands allowed'); };
  const source = fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private _handleMessage('), source.indexOf('private _onRegisterVirtualDocument('));
  const code = new Bun.Transpiler({ loader: 'ts' }).transformSync('class Bridge { ' + methods + ' }');
  const Bridge = new Function('IClipboardService', code + 'return Bridge;')('clipboard');
  const server = fs.readFileSync('src-tauri/extension-host/server.cjs', 'utf8');
  const Connection = new Function('return class Connection { ' + server.slice(server.indexOf('  _setupIPC() {'), server.indexOf('  _onData(chunk) {')) + ' }')();
  const worker = { listeners: new Set() };
  const forwarded = [];
  let text = 'original', fail = false;
  const clipboard = {
    async readText() { if (fail) throw Error('unavailable'); return text; },
    async writeText(value) { await Bun.sleep(1); text = value; }
  };
  const ui = Object.assign(new Bridge(), {
    _tabGroups: { windowId: 'one' }, _ws: {}, _nextId: () => 1,
    instantiationService: { invokeFunction: fn => fn({ get: key => key === 'clipboard' ? clipboard : undefined }) },
    _send: msg => host.handleMessage({ ...msg, sidexWindowId: 'one' })
  });
  for (const id of ['one', 'two']) {
    const connection = Object.assign(new Connection(), {
      _worker: worker, _windowId: id,
      _sendJson(msg) { forwarded.push(id); if (id === 'one') ui._handleMessage(msg); }
    });
    connection._setupIPC();
  }
  host.on('event', event => {
    if (event.type !== 'extensionClipboard') return;
    for (const listener of worker.listeners) listener({ type: 'sidex:host-event', event: structuredClone(event) });
  });
  send('getExtensionState', { workbenchCommands: true });
  host._activeWindowId = 'two';
  await host._contextStorage.run('one', async () => {
    const cb = v.env.clipboard;
    a.equal(await cb.readText(), 'original');
    const sample = 'a\n文字\t"sample"';
    await cb.writeText(sample);
    a.equal(text, sample);
    a.equal(await cb.readText(), sample);
    fail = true;
    await a.rejects(cb.readText(), /clipboard/i);
    a.deepEqual(forwarded, ['one', 'one', 'one', 'one']);
    a.equal(shellCalls, 0);
  });
}));

apiCase(['window.createWebviewPanel', 'Webview.postMessage', 'Webview.html', 'WebviewPanel.title', 'WebviewPanel.dispose'],
'Only the owning connection receives panel contents and custom document state', () => probe(async () => {
  const server = fs.readFileSync('src-tauri/extension-host/server.cjs', 'utf8');
  const Connection = new Function('return class Connection { ' + server.slice(server.indexOf('  _setupIPC() {'), server.indexOf('  _onData(chunk) {')) + ' }')();
  const worker = { listeners: new Set() };
  const received = { one: [], two: [] };
  for (const id of Object.keys(received)) {
    Object.assign(new Connection(), { _worker: worker, _windowId: id, _sendJson: msg => received[id].push(msg.type) })._setupIPC();
  }
  host.on('event', event => {
    for (const listener of worker.listeners) listener({ type: 'sidex:host-event', event: structuredClone(event) });
  });
  const panel = host._contextStorage.run('one', () => v.window.createWebviewPanel('test', 'first', 1));
  await host._contextStorage.run('two', async () => {
    panel.title = 'second';
    panel.webview.html = '<p>content</p>';
    await panel.webview.postMessage({ data: 'extension' });
    host.emit('event', { type: 'customDocument', windowId: 'one', panelId: panel._panelId, dirty: true });
    panel.dispose();
  });
  a.deepEqual(received.one, ['createWebviewPanel', 'webviewPanelUpdate', 'webviewHtmlUpdate', 'webviewPostMessage', 'customDocument', 'webviewPanelDispose']);
  a.deepEqual(received.two, []);
}));
