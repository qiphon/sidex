'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-host-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
process.env.SIDEX_GLOBAL_STORAGE_DIR = path.join(root, 'globalStorage');
for (const file of fs.readdirSync(path.join(__dirname, '..')).filter(f => f.endsWith('.cjs'))) {
  fs.copyFileSync(path.join(__dirname, '..', file), path.join(root, file));
}
const { createStorage } = require(path.join(root, 'storage.cjs'));
const host = require(path.join(root, 'host.cjs'));
const api = require('vscode');

test('storage survives recreation and separates workspace and extension identities', async () => {
  const key = crypto.randomBytes(32);
  const open = (workspace, id = 'sample.test') => createStorage(id, workspace, [], async () => key);
  const a = open('a');
  await a.globalState.update('setting', null);
  await a.workspaceState.update('count', 1);
  assert.equal(open('a').workspaceState.get('count'), 1);
  assert.equal(open('b').workspaceState.get('count'), undefined);
  assert.equal(open('b').globalState.get('setting', 2), null);
  assert.equal(open('a', 'sample.other').globalState.get('setting', 3), 3);
  await a.workspaceState.update('count', undefined);
  assert.deepEqual(open('a').workspaceState.keys(), []);
  assert.throws(() => open('a', '../outside'));
  await a.globalState.update('__proto__', 1);
  assert.equal(open('a').globalState.get('__proto__'), 1);
  const changes = [];
  const listener = a.secrets.onDidChange(e => changes.push(e.key));
  await a.secrets.store('login', 'fake-secret-value');
  assert.equal(await open('b').secrets.get('login'), 'fake-secret-value');
  assert.equal(await open('a', 'sample.other').secrets.get('login'), undefined);
  const contents = fs.readFileSync(path.join(root, 'globalStorage', '.secrets', 'sample.test.json'), 'utf8');
  assert.ok(!contents.includes('fake-secret-value'));
  await assert.rejects(createStorage('sample.test', 'a', [], () => crypto.randomBytes(32)).secrets.get('login'));
  assert.deepEqual(await a.secrets.keys(), ['login']);
  await a.secrets.delete('login');
  listener.dispose();
  assert.equal(await open('a').secrets.get('login'), undefined);
  assert.deepEqual(changes, ['login', 'login']);
});

test('webview honors default and explicit roots, opt-in scripts and the original CSP', () => {
  host._workspaceFolders = ['/project'];
  const events = [];
  const capture = e => events.push(e);
  host.on('event', capture);
  const panel = host._activationContext.run({ extensionPath: '/installed' },
    () => api.window.createWebviewPanel('demo', 'Demo', 1));
  assert.equal(panel.webview.options.enableScripts, false);
  assert.deepEqual(panel.webview.options.localResourceRoots.map(uri => uri.path), ['/project', '/installed']);
  panel.webview.options = { enableScripts: true, localResourceRoots: [] };
  const html = '<meta http-equiv="Content-Security-Policy" content="default-src none">';
  panel.webview.html = html;
  assert.equal(events.at(-1).html, html);
  assert.equal(events.at(-2).options.enableScripts, true);
  assert.deepEqual(events.at(-2).options.localResourceRoots, []);
  const resource = panel.webview.asWebviewUri(api.Uri.file('/installed/logo.png'));
  assert.equal(resource.authority, 'file+.vscode-resource.vscode-cdn.net');
  panel.dispose();
  host.off('event', capture);
});

test('webview providers clean up resolved views, propagate async errors and can be registered again', async () => {
  const events = [];
  const capture = e => events.push(e);
  host.on('event', capture);
  const owner = { extensionPath: '/installed', registrations: new Set() };
  const params = { viewId: 'sample.view', webviewHandle: 'handle', state: { count: 1 } };
  let closed = 0;
  const registration = host._activationContext.run(owner, () => api.window.registerWebviewViewProvider(params.viewId, {
    async resolveWebviewView(view, context) {
      assert.deepEqual(context.state, params.state);
      assert.equal(view.webview.options.enableScripts, false);
      assert.equal(view.webview.options.localResourceRoots.at(-1).path, '/installed');
      await Promise.resolve();
      view.title = 'Active';
      view.onDidDispose(() => closed++);
      view.show(true);
    },
  }));
  const resolve = () => host.handleMessage({ type: 'resolveWebviewView', params });
  assert.equal((await resolve()).result.resolved, true);
  assert.equal(events.at(-2).title, 'Active');
  assert.equal(events.at(-1).preserveFocus, true);
  registration.dispose();
  assert.equal(closed, 1);
  assert.equal(owner.registrations.size, 0);
  assert.equal(events.at(-1).type, 'unregisterWebviewViewProvider');
  const second = api.window.registerWebviewViewProvider(params.viewId, {
    async resolveWebviewView() { throw new Error('Provider failed'); },
  });
  assert.equal((await resolve()).error, 'Provider failed');
  assert.equal(host._webviewViews.size, 0);
  second.dispose();
  host.off('event', capture);
});

test('tree data round trips retain provider elements, events and reveal paths', async () => {
  const parent = {}, child = {}, changed = new api.EventEmitter();
  const events = [];
  const onEvent = event => {
    events.push(event);
    if (event.requestId) host.handleMessage({ type: 'messageResponse', params: { requestId: event.requestId, value: {} } });
  };
  host.on('event', onEvent);
  const viewId = 'sample.tree';
  child.self = child;
  const command = api.commands.registerCommand('probe.tree', arg => arg === child);
  const view = api.window.createTreeView(viewId, { treeDataProvider: {
    getChildren: e => e === parent ? [child] : [parent],
    getTreeItem: e => ({ id: e === parent ? 'p' : 'c', label: 'Entry', collapsibleState: e === parent ? 1 : 0,
      command: { command: 'probe.tree', arguments: [e] } }),
    onDidChangeTreeData: changed.event,
  } });
  const read = async handle => (await host.handleMessage({ type: 'treeChildren', params: { viewId, handle } })).result;
  const p = (await read())[0];
  const c = (await read(p.handle))[0];
  assert.deepEqual(p.label, { label: 'Entry' });
  assert.equal(c.parentHandle, p.handle);
  const args = JSON.parse(JSON.stringify(c)).command.arguments;
  assert.equal((await host.handleMessage({ type: 'executeCommand', params: { command: 'probe.tree', args } })).result, true);
  command.dispose();
  view.title = 'New title';
  const state = (await host.handleMessage({ type: 'getExtensionState' })).result;
  assert.equal(state.treeViews[0].title, 'New title');
  host.handleMessage({ type: 'treeEvent', params: { viewId, event: 'selection', value: [c.handle] } });
  assert.equal(view.selection[0], child);
  await view.reveal(child, { focus: true });
  assert.deepEqual(events.filter(e => e.type === 'treeViewReveal').map(e => e.handle), [p.handle, c.handle]);
  changed.fire(parent);
  assert.equal(events.at(-1).handle, p.handle);
  view.dispose();
  assert.deepEqual(await read(), []);
  host.off('event', onEvent);
});

test('save, text encoding, folder picker, progress and status messages reach the workbench', async () => {
  const events = [];
  host._workspaceFolders = ['/a', '/b'];
  const capture = e => {
    events.push(e);
    if (e.type === 'saveDocument') host.handleMessage({ type: 'messageResponse', params: {
      requestId: e.requestId, value: { result: e.saveAs ? api.Uri.file('/copy') : e.uri }
    } });
    if (e.type === 'showQuickPick') host.handleMessage({ type: 'messageResponse', params: {
      requestId: e.id, value: e.items[1],
    } });
  };
  host.on('event', capture);
  assert.equal((await api.window.showWorkspaceFolderPick()).uri.path, '/b');
  assert.equal((await api.workspace.save(api.Uri.file('/test'))).path, '/test');
  assert.equal((await api.workspace.saveAs(api.Uri.file('/test'))).path, '/copy');
  const bytes = await api.workspace.encode('你好!', { encoding: 'utf8bom' });
  assert.deepEqual([...bytes.slice(0, 3)], [239, 187, 191]);
  assert.equal(await api.workspace.decode(bytes), '你好!');
  const first = api.window.setStatusBarMessage('a');
  const second = api.window.setStatusBarMessage('b');
  second.dispose();
  assert.equal(events.at(-1).text, 'a');
  first.dispose();
  assert.equal(await api.window.withScmProgress(async () => 42), 42);
  assert.equal(events.at(-1).type, 'progressEnd');
  host.off('event', capture);
});

test('public namespace functions in vscode.d.ts have host entry points', () => {
  const ts = require('typescript');
  const file = path.resolve(__dirname, '../../../src/vscode-dts/vscode.d.ts');
  const declarations = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const vscode = declarations.statements.find(item => ts.isModuleDeclaration(item) && item.name.text === 'vscode');
  const expected = new Map();
  for (const ns of vscode.body.statements.filter(ts.isModuleDeclaration)) {
    for (const fn of ns.body.statements.filter(ts.isFunctionDeclaration)) {
      expected.set(ns.name.text + '.' + fn.name.text, api[ns.name.text]?.[fn.name.text]);
    }
  }
  // These are part of 1.110 but SideX's local declaration file is trimmed.
  for (const [ns, name] of [
    ['lm', 'invokeTool'], ['lm', 'registerMcpServerDefinitionProvider'], ['lm', 'registerLanguageModelChatProvider'],
    ['lm', 'registerTool'], ['lm', 'selectChatModels'], ['chat', 'createChatParticipant'],
  ]) expected.set(ns + '.' + name, api[ns]?.[name]);
  for (const [name, method] of expected) {
    assert.equal(typeof method, 'function', name);
    assert.doesNotMatch(String(method), /\{\s*return noopDisposable;\s*\}$|=> noopDisposable$/, name);
  }
});
