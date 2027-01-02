import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { DeferredPromise, raceTimeout } from '../../src/vs/base/common/async.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { getCodeEditor } from '../../src/vs/editor/browser/editorBrowser.ts';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
function compile(body, bindings) {
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js + '; return Fixture;')(...Object.values(bindings));
}

test('restarting with a diff open and focus outside the editor publishes the modified document and finishes activation', async () => {
  const source = read('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const methods = source.slice(source.indexOf('private _onHandshake('), source.indexOf('private _syncExtensionState('))
    + source.slice(source.indexOf('private _sendActiveEditor('), source.indexOf('private static readonly _DIAG_OWNER'));
  const Fixture = compile('class Fixture { ' + methods + ' }', { getCodeEditor, setTimeout() {}, editorGroupToColumn: (_, group) => group.index });
  const host = new Fixture();
  const messages = [];
  const listen = () => ({ dispose() {} });
  let focus, moved;
  const editor = id => {
    const model = { id, uri: URI.parse('file:///repo/' + id + '.ts'), getLanguageId: () => 'typescript', getOptions: () => ({}) };
    return {
      getEditorType: () => 'vs.editor.ICodeEditor', getId: () => id, getModel: () => model,
      hasTextFocus: () => focus === id, getSelections: () => [], getVisibleRanges: () => [],
      getOptions: () => ({ get() {} }), onDidChangeModel: listen, onDidFocusEditorText: listen,
      onDidChangeCursorSelection: listen, onDidChangeConfiguration: listen, onDidScrollChange: listen, onKeyDown: listen,
    };
  };
  const original = editor('original');
  const modified = editor('modified');
  const diff = {
    getEditorType: () => 'vs.editor.IDiffEditor', getId: () => 'diff',
    getModel: () => ({ original: original.getModel(), modified: modified.getModel() }),
    getModifiedEditor: () => modified, getOriginalEditor: () => original,
  };
  Object.assign(host, {
    _connected: true, _trackedEditors: new Map(), _restartWorkerReady: new DeferredPromise(),
    _restartedSessionId: 'fresh', _syncExtensionState: async () => true, _syncOpenDocuments() {}, _syncActiveEditor() {},
    _nextId: () => messages.length, _send: msg => messages.push(msg), _register() {}, logService: { info() {} },
    _canSyncExtHostDocument: scheme => scheme === 'file',
    editorService: { activeTextEditorControl: diff, visibleEditorPanes: [], onDidActiveEditorChange: listen, onDidVisibleEditorsChange: listen },
    editorGroupsService: { onDidMoveGroup(fn) { moved = fn; return listen(); } },
    codeEditorService: { listCodeEditors: () => [original, modified], onCodeEditorAdd: listen, onCodeEditorRemove: listen },
  });
  await host._onHandshake({ extensionCount: 1, extensions: [{ id: 'test.diff' }] });
  expect(host._restartWorkerReady.isResolved).toBe(true);
  expect(messages.map(m => m.type)).toEqual(['editorsDelta', 'activateExtension']);
  expect(messages[0].params.newActiveEditor).toBe('modified,modified');
  host._sendActiveEditor();
  expect(messages.at(-1).params.uri).toBe('file:///repo/modified.ts');

  focus = 'original';
  host._updateTrackedEditors();
  expect(messages.at(-1).params.newActiveEditor).toBe('original,original');
  focus = undefined;
  host.editorService.activeTextEditorControl = { ...diff, getModifiedEditor: () => null };
  host._updateTrackedEditors();
  expect(messages.at(-1).params.newActiveEditor).toBeNull();
  host.editorService.activeTextEditorControl = modified;
  host._updateTrackedEditors();
  expect(messages.at(-1).params.newActiveEditor).toBe('modified,modified');
  host.editorService.visibleEditorPanes = [{ getControl: () => modified, group: { index: 2 } }];
  moved();
  expect(messages.at(-1)).toMatchObject({ type: 'editorPropertiesChanged', params: { editorId: 'modified,modified', viewColumn: 3 } });
});

test('Restart Extension Host respects cancellation and awaits the desktop restart', async () => {
  const source = read('src/vs/workbench/browser/actions/developerActions.ts');
  const action = source.slice(source.indexOf('class RestartExtensionHostAction'), source.indexOf('class PolicyDiagnosticsAction'));
  const calls = [];
  let allowStop = false;
  let finishNative;
  const globals = {
    globalThis: { __SIDEX_TAURI__: true },
    Action2: class {},
    Categories: {},
    localize: (_id, text) => text,
    localize2: (_id, text) => text,
    IExtensionService: 'extensions',
    ICommandService: 'commands',
  };
  const Fixture = compile(action.replace('class RestartExtensionHostAction', 'class Fixture'), globals);
  const services = {
    extensions: {
      async stopExtensionHosts(reason) { calls.push(['stop', reason]); return allowStop; },
      async startExtensionHosts() { calls.push(['start']); },
    },
    commands: {
      executeCommand(id) { calls.push([id]); return new Promise(resolve => { finishNative = resolve; }); },
    },
  };
  const run = () => {
    let valid = true;
    try {
      return new Fixture().run({ get(id) {
        if (!valid) { throw new Error('Service accessor expired after invocation'); }
        return services[id];
      } });
    } finally {
      valid = false;
    }
  };
  await run();
  expect(calls).toEqual([['stop', 'Restart Extension Host']]);
  calls.length = 0;
  allowStop = true;
  let finished = false;
  const restart = run().then(() => { finished = true; });
  await Promise.resolve();
  expect(calls).toContainEqual(['_sidex.extHost.restart']);
  expect(finished).toBe(false);
  finishNative();
  await restart;
  expect(calls).toContainEqual(['start']);
});

test('desktop restart replaces the endpoint and waits for the new worker state', async () => {
  const source = read('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const methods = source.slice(source.indexOf('private _restartDesktopHost():'), source.indexOf('private _connect('));
  const calls = [];
  const Fixture = compile('class Fixture { ' + methods + ' }', {
    DeferredPromise,
    raceTimeout,
    restartExtensionPlatform: async () => { calls.push('native restart'); return { running: true, port: 32100, sessionId: 'new-session' }; },
  });
  const fixture = new Fixture();
  fixture._replaceHostConnection = port => calls.push(port);
  fixture.logService = { info() {} };
  let finished = false;
  const restart = fixture._restartDesktopHost().then(() => { finished = true; });
  expect(fixture._restartDesktopHost()).toBe(fixture._desktopRestart);
  await Promise.resolve();
  fixture._acceptRestartedHost({ running: true, port: 32100, sessionId: 'new-session' });
  expect(calls).toEqual(['native restart', 32100]);
  expect(finished).toBe(false);
  await fixture._restartWorkerReady.complete(true);
  await restart;
  expect(finished).toBe(true);
  expect(fixture._desktopRestart).toBeUndefined();
});

test('a restarted process that never responds fails the command and permits another restart', async () => {
  const source = read('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const methods = source.slice(source.indexOf('private _restartDesktopHost():'), source.indexOf('private _connect('));
  let processCount = 0;
  const Fixture = compile('class Fixture { ' + methods + ' }', {
    DeferredPromise,
    raceTimeout: async () => undefined,
    restartExtensionPlatform: async () => ({
      running: true, port: 32100, sessionId: String(++processCount),
    }),
  });
  const fixture = new Fixture();
  fixture._replaceHostConnection = () => {};
  await expect(fixture._restartDesktopHost()).rejects.toThrow('did not respond');
  await expect(fixture._restartDesktopHost()).rejects.toThrow('did not respond');
  expect(processCount).toBe(2);
});

test('SideX allows the four js-debug proposals without enabling unrelated extensions', () => {
  const source = read('src/vs/platform/product/common/product.ts');
  const configuration = source.slice(source.indexOf('Object.assign(product, {', source.indexOf('// Running out of sources', source.indexOf('// Web environment'))));
  const product = {};
  new Function('product', configuration.slice(0, configuration.indexOf('});') + 3))(product);
  expect(product.extensionEnabledApiProposals?.['ms-vscode.js-debug']).toEqual(['portsAttributes', 'workspaceTrust', 'tunnels', 'browser']);
  expect(product.extensionEnabledApiProposals?.['other.extension']).toBeUndefined();
});

test('a missing Bun endpoint retries once and never replaces a newer session', async () => {
  const source = read('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const methods = source.slice(source.indexOf('private async _recoverMissingTransport('), source.indexOf('private async _hotLoadInstalledExtension'));
  let attempts = 0;
  const connected = [];
  const Fixture = compile('class Fixture { ' + methods + ' }', {
    bootstrapExtensionPlatform: async () => {
      attempts++;
      return { transport: { endpoint: attempts === 2 ? '' : 'ws://127.0.0.1:2345/' } };
    },
  });
  const host = new Fixture();
  host._store = { isDisposed: false };
  host._connect = url => connected.push(url);
  host.logService = { warn() {}, info() {} };
  host.notificationService = { status: message => connected.push(message) };
  await host._recoverMissingTransport();
  expect(connected).toEqual(['ws://127.0.0.1:2345/']);
  await host._recoverMissingTransport();
  expect(connected[1]).toContain('Restart Extension Host');
  const pending = host._recoverMissingTransport();
  host._restartedSessionId = 'newer';
  await pending;
  expect(attempts).toBe(3);
  expect(connected).toHaveLength(2);
});

test('extension server advertises its bound loopback port without releasing it first', () => {
  const server = read('src-tauri/extension-host/server.cjs');
  expect(server).toMatch(/server\.listen\(0, '127\.0\.0\.1',[\s\S]*?const port = server\.address\(\)\.port;[\s\S]*?process\.stdout\.write/);
  expect(server).not.toContain('findFreePort');
});

test('worker exit drops stale registrations, reconnects on the same port and bounds crash loops', async () => {
  const source = read('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const methods = source.slice(source.indexOf('private _replaceHostConnection('), source.indexOf('override dispose(): void'))
    + source.slice(source.indexOf('private _onUnregisterTreeDataProvider('), source.indexOf('private _onTreeViewUpdate('))
    + source.slice(source.indexOf('private _onHandshake('), source.indexOf('private _queryAndRegisterProviders('));
  const timers = new Map();
  const sockets = [];
  const warnings = [];
  const Fixture = compile('class Fixture { ' + methods + ' }', {
    WebSocket: class { constructor(url) { this.url = url; sockets.push(this); } },
    runtimeErrors: { record() {} },
    startupSpan: () => ({ ready() {}, failed() {} }),
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  const host = new Fixture();
  for (const key of ['_extensionMessageRequests', '_registeredCommands', '_decorationTypes', '_statusBarItems',
    '_langConfigDisposables', '_treeDataProviders', '_webviewPanels', '_webviewViewDisposables', '_activeProgressResolvers',
    '_activeWatches', '_hostDocumentVersions', '_modelContentListeners', '_trackedEditors', '_pendingInstalledExtensions']) {
    host[key] = new Map();
  }
  host._virtualDocuments = { clearAndDisposeAll() {} };
  host._providerRegistrations = [];
  host._webviewViewsToRestore = new Set();
  host._store = { isDisposed: false };
  host._reconnectAttempts = 0;
  host.logService = { info() {}, warn() {} };
  host.notificationService = { status: text => warnings.push(text) };
  const calls = [];
  host._sendWorkspaceFolders = () => calls.push('workspace');
  const uri = 'file:///repo/file.ts';
  host._modelContentListeners.set('wasm-change-' + uri, { dispose() { calls.push('stop-wasm'); } });
  host._rejectPending = () => calls.push('reject');
  host._request = async type => { calls.push(type); return { commands: [], webviewViewProviders: [] }; };
  host._syncOpenDocuments = () => calls.push('documents');
  host._syncActiveEditor = () => calls.push('editor');
  host._startEditorTracking = () => {};
  host._onCommandRegistered = id => host._registeredCommands.set(id, { dispose() { calls.push('dispose'); } });
  const id = 'office.gitHistory.view';
  const handshake = { extensionCount: 1, extensions: [{ id: 'fixture.history', commands: [id] }] };
  host._send = msg => calls.push(msg.type);
  host._nextId = () => 1;
  host._connect('ws://127.0.0.1:32100/');
  for (const delay of [1000, 1000, 2000, 4000, undefined]) {
    const socket = sockets.at(-1);
    expect(new URL(socket.url).port).toBe('32100');
    calls.length = 0;
    socket.onopen();
    await host._onHandshake(handshake);
    expect(host._registeredCommands.has(id)).toBe(true);
    if (sockets.length > 1) {
      expect(calls).toEqual(['workspace', 'getExtensionState', 'documents', 'editor', 'activateExtension']);
    }
    // The second worker stayed healthy before it exited. It should have
    // another full retry budget, unlike the rapid crashes that follow.
    if (sockets.length === 2) host._workerReadySince = Date.now() - 60000;
    host._hostDocumentVersions.set(uri, 1);
    host._modelContentListeners.set(uri, { dispose() { calls.push('untrack'); } });
    const tree = { dataProvider: {}, badge: { value: 1 } };
    host._treeDataProviders.set('history', { tree, listeners: [{ dispose() { calls.push('tree'); } }] });
    socket.onclose({ code: 4001 });
    expect(calls).toContain('tree');
    expect(tree.dataProvider).toBeUndefined();
    expect(tree.badge).toBeUndefined();
    expect(host._treeDataProviders.size).toBe(0);
    expect(host._workerReady).toBe(false);
    expect(host._registeredCommands.has(id)).toBe(false);
    expect(calls).toContain('reject');
    expect(calls).toContain('dispose');
    expect(calls).toContain('untrack');
    expect(calls).not.toContain('stop-wasm');
    expect([...host._modelContentListeners.keys()]).toEqual(['wasm-change-' + uri]);
    const retry = host._reconnectTimer;
    expect(timers.get(retry)).toBe(delay);
    if (retry) { timers.delete(retry); retry(); }
  }
  expect(sockets).toHaveLength(5);
  expect(warnings.at(-1)).toContain('Restart Extension Host');
});
