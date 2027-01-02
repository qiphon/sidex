import { workspaceStartup } from '../../src/vs/platform/files/browser/workspaceStartup.ts';
import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { transform } from 'esbuild';
import { deadline, fixture, stopChild } from '../bun-migration/helpers.mjs';

async function withWorker(run) {
  const f = fixture('sidex-restored-window-');
  const sockets = [];
  let child;
  try {
    const manifest = { publisher: 'fixture', name: 'startup', main: './main.cjs', activationEvents: ['*'] };
    f.write('plugin/package.json', JSON.stringify(manifest));
    f.write('plugin/main.cjs', `
      const { window, workspace, languages, commands } = require('vscode');
      exports.activate = context => {
        commands.registerCommand('fixture.workspace', async checkReadOnly => {
          await Promise.resolve();
          return {
            name: workspace.name,
            file: workspace.workspaceFile?.toString(),
            folders: workspace.workspaceFolders?.map(folder => folder.name),
            edit: checkReadOnly ? workspace.updateWorkspaceFolders(0, 1) : undefined
          };
        });
        commands.registerCommand('fixture.profile', async value => {
          if (value) await context.globalState.update('profile', value);
          await new Promise(resolve => setTimeout(resolve, 10));
          return [workspace.rootPath, context.globalState.get('profile'), workspace.getConfiguration('oxc.fmt').get('configPath')];
        });
        commands.registerCommand('fixture.state', async value => {
          if (value) await context.workspaceState.update('state', value);
          await new Promise(resolve => setTimeout(resolve, 10));
          return { trusted: workspace.isTrusted, value: context.workspaceState.get('state') };
        });
        const item = window.createStatusBarItem('fixture.info', 2, 5);
        item.text = 'starting';
        item.show();
        item.command = 'fixture.check';
        item.text = 'ready';
        const hidden = window.createStatusBarItem('fixture.hidden');
        hidden.show();
        hidden.hide();
        const watch = workspace.createFileSystemWatcher('**/*.ts');
        let changes = 0;
        watch.onDidChange(() => changes++);
        commands.registerCommand('fixture.changes', () => changes);
        const decoration = window.createTextEditorDecorationType({ color: 'blue' });
        const config = languages.setLanguageConfiguration('fixture', { comments: { lineComment: '//' } });
        const panel = window.createWebviewPanel('fixture.panel', 'Fixture', 1);
        let disposed = false;
        panel.onDidDispose(() => disposed = true);
        commands.registerCommand('fixture.check', () => ({ disposed, pid: process.pid }));
        commands.registerCommand('fixture.clear', () => {
          item.dispose(); watch.dispose(); config.dispose(); decoration.dispose();
          return true;
        });
        commands.registerCommand('fixture.slow', async value => {
          await new Promise(resolve => setTimeout(resolve, 150));
          return value;
        });
      };
    `);
    const init = f.write('init.json', JSON.stringify({ extensions: [{
      identifier: { id: 'fixture.startup' }, packageJson: manifest,
      extensionLocation: { scheme: 'file', path: path.join(f.root, 'plugin') }
    }] }));
    child = spawn(process.execPath, ['--no-install', path.resolve('src-tauri/extension-host/server.cjs')], {
      cwd: f.root, stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, SIDEX_INIT_DATA_FILE: init, SIDEX_EXTENSIONS_DIR: f.root, SIDEX_USER_DATA_DIR: f.root,
        SIDEX_GLOBAL_STORAGE_DIR: f.root, SIDEX_EXTENSION_SEARCH_PATHS: '[]' }
    });
    const [line] = await deadline(once(createInterface({ input: child.stdout }), 'line'), 'server port');
    const { port } = JSON.parse(line);
    async function connect() {
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/');
      sockets.push(ws);
      const pending = new Map();
      const handshake = new Promise(resolve => pending.set('sidex:handshake', resolve));
      ws.onmessage = event => {
        const msg = JSON.parse(event.data);
        const key = msg.id ?? msg.type;
        pending.get(key)?.(msg);
        pending.delete(key);
      };
      await deadline(handshake, 'handshake');
      let seq = 0;
      return async (type, params = {}, id = ++seq) => {
        const response = new Promise(resolve => pending.set(id, resolve));
        ws.send(JSON.stringify({ id, type, params }));
        const msg = await deadline(response, type);
        if (msg.error) throw new Error(msg.error);
        return msg.result;
      };
    }
    const first = await connect();
    await first('initialize', { workspaceFolders: [f.root] });
    await first('getExtensionState');
    await first('activateExtension', { extensionId: 'fixture.startup' });
    await run(first, await connect(), f.root, async () => {
      const closed = new Promise(resolve => sockets[0].addEventListener('close', resolve, { once: true }));
      sockets[0].close();
      await deadline(closed, 'first window closed');
    });
  } finally {
    for (const socket of sockets) socket.close();
    if (child) await stopChild(child);
    f.dispose();
  }
}

test('a restored window sees current registrations even after activation events have passed', () =>
  withWorker(async (first, second, root) => {
    const state = await second('getExtensionState');
    expect(state.statusBarItems).toEqual([expect.objectContaining({
      id: 'fixture.info', text: 'ready', command: 'fixture.check', alignment: 2, priority: 5
    })]);
    expect(state.fileWatches).toEqual([{ watcherId: 1, paths: [root], pattern: '**/*.ts', recursive: true }]);
    expect(state.languageConfigurations).toEqual([expect.objectContaining({ language: 'fixture' })]);
    expect(state.decorationTypes).toEqual([{ key: 'deco-1', options: { color: 'blue' } }]);
    await first('executeCommand', { command: 'fixture.clear' });
    const empty = await second('getExtensionState');
    for (const key of ['statusBarItems', 'fileWatches', 'languageConfigurations', 'decorationTypes']) {
      expect(empty[key]).toEqual([]);
    }
  }), 20000);

test('a window arriving during startup does not dispose another window’s open panels', () =>
  withWorker(async (first, second) => {
    const check = () => first('executeCommand', { command: 'fixture.check' });
    const before = await check();
    expect(before.disposed).toBe(false);
    await second('resetPanels');
    expect(await check()).toEqual(before);
  }), 20000);

test('simultaneous windows can use the same request ID without consuming each other’s worker replies', () =>
  withWorker(async (first, second) => {
    const [value, state] = await Promise.all([
      first('executeCommand', { command: 'fixture.slow', args: ['first'] }, 88),
      second('getExtensionState', {}, 88)
    ]);
    expect(value).toBe('first');
    expect(state.commands).toContain('fixture.check');
  }), 20000);

test('shared workers route async mementos and trust by the requesting window', () =>
  withWorker(async (first, second, root) => {
    await first('initialize', { workspaceFolders: [root], windowId: 'first', workspaceId: 'workspace-1', isTrusted: true });
    await second('initialize', { workspaceFolders: [root], windowId: 'other', workspaceId: 'workspace-2', isTrusted: false });
    const state = (socket, value) => socket('executeCommand', { command: 'fixture.state', args: [value] });
    const expected = [{trusted:true, value:'first'}, {trusted:false, value:'second'}];
    expect(await Promise.all([state(first, 'first'), state(second, 'second')])).toEqual(expected);
    expect(await Promise.all([state(first), state(second)])).toEqual(expected);
  }), 20000);

test('the socket server forwards named workspaces, configuration URIs and mixed-root edit guards per window', () =>
  withWorker(async (first, second, root, closeFirst) => {
    await first('initialize', { windowId: 'one', workspaceFolders: [root], workspaceFolderNames: ['Local'],
      workspaceName: 'Docs', workspaceFile: 'file:///docs.code-workspace' });
    await second('initialize', { windowId: 'two', workspaceFolders: [root], workspaceFolderNames: ['Shared'],
      workspaceName: 'Mixed', workspaceFile: 'file:///mixed.code-workspace', workspaceFoldersEditable: false });
    const snapshot = (socket, args) => socket('executeCommand', { command: 'fixture.workspace', args });
    const mixed = { name: 'Mixed', folders: ['Shared'], file: 'file:///mixed.code-workspace', edit: false };
    expect(await Promise.all([snapshot(first, []), snapshot(second, [true])])).toEqual([
      { name: 'Docs', folders: ['Local'], file: 'file:///docs.code-workspace' }, mixed
    ]);
    await closeFirst();
    expect(await snapshot(second, [true])).toEqual(mixed);
  }), 20000);

test('one worker keeps settings and global state separate for concurrent profiles', () =>
  withWorker(async (first, second, root, closeFirst) => {
    const setup = async (socket, id) => {
      const folder = path.join(root, id);
      await socket('setConfiguration', { windowId:id, settings: { 'oxc.fmt.configPath': id } });
      await socket('initialize', {workspaceFolders:[folder], windowId:id, workspaceId:id, profileId:id, isDefaultProfile:false});
      return [folder, id, id];
    };
    const expected = await Promise.all([setup(first,'one'), setup(second,'two')]);
    const state = (socket, value) => socket('executeCommand', { command:'fixture.profile', args:[value] });
    expect(await Promise.all([state(first,'one'), state(second,'two')])).toEqual(expected);
    await closeFirst();
    expect(await state(second)).toEqual(expected[1]);
  }), 20000);

test('a restored file watch delivers once and survives the original window closing', () =>
  withWorker(async (first, second, root, closeFirst) => {
    const changed = { watcherId: 1, events: [{ path: path.join(root, 'a.ts'), kind: 'modified' }] };
    await first('fileWatchEvent', changed);
    await second('fileWatchEvent', changed);
    const count = () => second('executeCommand', { command: 'fixture.changes' });
    expect(await count()).toBe(1);
    await closeFirst();
    await second('fileWatchEvent', changed);
    expect(await count()).toBe(2);
  }), 20000);

async function stateBridge() {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private _syncExtensionState('), source.indexOf('private _queryAndRegisterProviders('));
  const { code } = await transform(`class Bridge { ${methods} }`, { loader: 'ts' });
  return new Function('startupSpan', code + ';return Bridge;')(() => ({ ready() {}, failed() {} }));
}

test('workbench restores missing registrations once and reconciles disposals after a disconnect', async () => {
  const Bridge = await stateBridge();
  const item = { id: 'ui', text: 'ready' };
  const watch = { watcherId: 4, paths: ['/repo'], pattern: '**/*.ts', recursive: true };
  const state = { commands: [], webviewViewProviders: [], statusBarItems: [item], fileWatches: [watch],
    languageConfigurations: [{ language: 'js', configuration: { comments: { lineComment: '//' } } }],
    decorationTypes: [{ key: 'deco-1', options: {} }] };
  const calls = [];
  const bridge = Object.assign(new Bridge(), {
    _ws: {}, _pendingInstalledExtensions: new Map(), logService: { info() {}, warn() {} },
    _statusBarItems: new Map(), _activeWatches: new Map(), _langConfigDisposables: new Map(), _decorationTypes: new Map(),
    _request: async () => state,
    _onStatusBarItemShow(msg) { this._statusBarItems.set(msg.id, msg.text); },
    _onStatusBarItemHide(id) { this._statusBarItems.delete(id); },
    _onStartFileWatch(id, ...args) { this._activeWatches.set(id, {}); calls.push([id, ...args]); },
    _onStopFileWatch(id) { this._activeWatches.delete(id); },
    _onLanguageConfigurationChanged(id, config) { if (config) this._langConfigDisposables.set(id, config); else this._langConfigDisposables.delete(id); },
    _onRegisterDecorationType(key) { this._decorationTypes.set(key, true); },
    _onRemoveDecorationType(key) { this._decorationTypes.delete(key); }
  });
  expect(await bridge._syncExtensionState()).toBe(true);
  item.text = 'updated';
  expect(await bridge._syncExtensionState()).toBe(true);
  expect(bridge._statusBarItems.get('ui')).toBe('updated');
  expect(calls).toEqual([[4, ['/repo'], '**/*.ts', true]]);
  expect(bridge._langConfigDisposables.has('js')).toBe(true);
  expect(bridge._decorationTypes.has('deco-1')).toBe(true);
  for (const key of ['statusBarItems', 'fileWatches', 'languageConfigurations', 'decorationTypes']) state[key] = [];
  const stale = bridge._syncExtensionState();
  bridge._ws = {};
  expect(await stale).toBe(false);
  expect(bridge._statusBarItems.has('ui')).toBe(true);
  expect(await bridge._syncExtensionState()).toBe(true);
  for (const map of [bridge._statusBarItems, bridge._activeWatches, bridge._langConfigDisposables, bridge._decorationTypes]) {
    expect(map.size).toBe(0);
  }
});

async function startupBridge() {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private _restartDesktopHost():'), source.indexOf('private _replaceHostConnection('))
    + source.slice(source.indexOf('private _connect('), source.indexOf('override dispose(): void'))
    + source.slice(source.indexOf('private _onHandshake('), source.indexOf('private _syncExtensionState('));
  const { code } = await transform(`class Bridge { ${methods} }`, { loader: 'ts' });
  const { DeferredPromise } = await import('../../src/vs/base/common/async.ts');
  const timers = new Map();
  const restarting = Promise.withResolvers();
  const sockets = [], calls = [];
  const bindings = {
    DeferredPromise, raceTimeout: promise => promise, restartExtensionPlatform: () => restarting.promise,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); },
    WebSocket: class {
      constructor(url) { this.url = url; sockets.push(this); }
      close(code) { this.onclose({ code }); }
    },
    runtimeErrors: { record() {} }
  };
  const Bridge = new Function(...Object.keys(bindings), code + ';return Bridge;')(...Object.values(bindings));
  const bridge = Object.assign(new Bridge(), {
    _store: { isDisposed: false }, _reconnectAttempts: 0, _extensionMessageRequests: new Map(),
    logService: { info() {}, warn() {} }, _sendWorkspaceFolders() {}, _rejectPending() {},
    _request: async () => true, _syncExtensionState: async () => true, _nextId: () => 1,
    _syncOpenDocuments() { calls.push('documents'); }, _syncActiveEditor() {}, _startEditorTracking() {},
    _send: msg => calls.push(msg.type),
    _replaceHostConnection(port) { this._workerReady = false; this._connect('ws://127.0.0.1:' + port); }
  });
  bridge._connect('ws://127.0.0.1:32101');
  const handshake = () => bridge._onHandshake({ extensionCount: 1, extensions: [{ id: 'fixture.startup' }] });
  const tick = async () => {
    expect(timers.size).toBeGreaterThan(0);
    const [fn] = timers.keys();
    timers.delete(fn);
    fn();
    await Promise.resolve();
  };
  return { bridge, sockets, calls, restarting, handshake, tick };
}

test('a stalled handshake reconnects locally and a busy worker can finish after readiness retries expire', async () => {
  const { bridge, sockets, handshake, tick, calls } = await startupBridge();
  sockets[0].onopen();
  await tick(); // handshake deadline
  await tick(); // reconnect
  expect(sockets).toHaveLength(2);
  sockets[1].onopen();
  bridge._syncExtensionState = async () => false;
  await handshake();
  for (let i = 0; i < 5; i++) await tick();
  expect(calls).toEqual([]);
  await tick();
  expect(sockets).toHaveLength(3);
  expect(sockets[2].url).toBe(sockets[0].url);
  sockets[2].onopen();
  bridge._syncExtensionState = async () => true;
  await handshake();
  expect(calls).toEqual(['documents', 'activateExtension']);
});

test('late readiness from the original bootstrap cannot acknowledge an in-flight restart', async () => {
  const { bridge, restarting, handshake, sockets } = await startupBridge();
  sockets[0].onopen();
  let finished = false;
  const restart = bridge._restartDesktopHost().then(() => { finished = true; });
  await handshake();
  restarting.resolve({ running: true, sessionId: 'replacement', port: 32102 });
  await Bun.sleep(0);
  expect(sockets).toHaveLength(2);
  expect(finished).toBe(false);
  sockets[1].onopen();
  await handshake();
  await restart;
  expect(finished).toBe(true);
});

test('restored windows reuse loaded bundled components before expensive compilation, without caching failed loads', () => {
  const source = readFileSync('src-tauri/src/commands/extension_wasm.rs', 'utf8');
  const load = source.slice(source.indexOf('pub fn load_extension(&self'), source.indexOf('pub fn configure_typescript'));
  expect(load.slice(0, load.indexOf('Component::from_file'))).toMatch(/manifest\.builtin[\s\S]*?extensions\.get\(&manifest\.id\)[\s\S]*?wasm_path[\s\S]*?return Ok\(\(\)\)/);
  expect(load.indexOf('guard.extensions.insert(')).toBeGreaterThan(load.indexOf('.call_activate('));
});

test('a faulty view cannot strand the rest of a late window’s extensions', async () => {
  const Bridge = await stateBridge();
  const views = [];
  const bridge = Object.assign(new Bridge(), {
    _ws: {}, _pendingInstalledExtensions: new Map(), logService: { info() {}, warn() {} },
    _request: async () => ({ commands: [], webviewViewProviders: ['conflict', 'working'] }),
    _onRegisterWebviewViewProvider(id) {
      if (id === 'conflict') throw new Error('resolver already exists');
      views.push(id);
    }
  });
  expect(await bridge._syncExtensionState()).toBe(true);
  expect(views).toEqual(['working']);
  expect(bridge._workerReady).toBe(true);
});

test('a pending native watch from the previous connection cannot suppress its replacement', async () => {
  const Bridge = await stateBridge();
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private _activeWatches ='), source.indexOf('private _toWorkbenchAlignment('));
  const { code } = await transform(`class Watches extends Bridge { ${methods} }`
    .replaceAll("import('@tauri-apps/api/core')", 'Promise.resolve(tauri)'), { loader: 'ts' });
  const pending = Promise.withResolvers();
  const starts = [], stops = [];
  const Watches = new Function('Bridge', 'workspaceStartup', 'tauri', code + ';return Watches;')(Bridge, workspaceStartup, {
    invoke(cmd, params) {
      if (cmd === 'watch_stop') return stops.push(params.id);
      starts.push(params.paths);
      return starts.length === 1 ? pending.promise : 42;
    }
  });
  const watch = { watcherId: 1, paths: ['/repo'], pattern: '**', recursive: true };
  const bridge = Object.assign(new Watches(), {
    _ws: {}, logService: { info() {}, warn() {} }, _setupTauriWatchListener: async () => {},
    _pendingInstalledExtensions: new Map(),
    _request: async () => ({ commands: [], webviewViewProviders: [], fileWatches: [watch] })
  });
  await bridge._syncExtensionState();
  bridge._ws = {};
  await bridge._syncExtensionState();
  pending.resolve(41);
  await Bun.sleep(0);
  expect(bridge._activeWatches.get(1)?.nativeId).toBe(42);
  expect(stops).toEqual([41]);
  await bridge._syncExtensionState();
  expect(starts).toEqual([['/repo'], ['/repo']]);
});
