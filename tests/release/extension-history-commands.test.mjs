import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function runHost(script) {
  const { root, modules } = prepareBunVscodeShim();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'sidex-history-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      publisher: 'fixture', name: 'history', main: './ext.cjs',
      contributes: { commands: [{ command: 'office.gitHistory.view' }] }
    }));
    writeFileSync(join(dir, 'ext.cjs'), `
      const vs = require('vscode');
      exports.activate = () => {
        // Office Viewer starts discovery without awaiting it in activate().
        setTimeout(() => vs.commands.registerCommand('office.gitHistory.view', () => 'opened'), 30);
      };
    `);
    mkdirSync(join(dir, '历史 #1', 'webview'), { recursive: true });
    const child = Bun.spawnSync([process.execPath, '-e', `
      import { URI } from './src/vs/base/common/uri.ts';
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const dir = process.env.FIXTURE;
      const host = require('./src-tauri/extension-host/host.cjs');
      host.initialize();
      const vs = globalThis.__sidex_vscode_shim__;
      const request = (type, params) => host.handleMessage(JSON.parse(JSON.stringify({ id: 1, type, params })));
      const execute = (command, ...args) => request('executeCommand', { command, args });
      try {
        ${script}
        console.log('verified');
        process.exit(0);
      } catch (error) {
        console.error(error);
        process.exit(1);
      }
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root, NODE_PATH: modules, FIXTURE: dir }, timeout: 6000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString(), child.stderr.toString()).toContain('verified');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    cleanupBunVscodeShim(root);
  }
}

test('a cold history command waits for asynchronous Git discovery after activation', () => {
  runHost(`
    await request('loadExtension', { extensionPath: dir });
    const before = host.listenerCount('event');
    const result = await execute('office.gitHistory.view');
    assert.deepEqual(result, { id: 1, result: 'opened' });
    assert.equal(host.listenerCount('event'), before);
    assert.match((await execute('unknown.command')).error, /unknown command/);
  `);
});

test('file history receives a usable Uri without relying on a cached fsPath', () => {
  runHost(`
    const file = path.join(dir, '历史 #1', '测试.ts');
    vs.commands.registerCommand('githd.viewFileHistory', uri => {
      assert.ok(uri instanceof vs.Uri);
      assert.ok(require('fs').statSync(uri.fsPath).isFile());
      return uri.with({ scheme: 'git', query: 'HEAD' }).path;
    });
    require('fs').writeFileSync(file, 'hello');
    const resource = URI.file(file);
    assert.equal(resource.toJSON().fsPath, undefined);
    assert.deepEqual(await execute('githd.viewFileHistory', resource), { id: 1, result: resource.path });
  `);
});

test('a GitHD hover command round-trips an extension URI through its Markdown link', () => {
  runHost(`
    const file = vs.Uri.file(path.join(dir, '历史 #1', '测试.ts'));
    const query = encodeURIComponent(JSON.stringify([file]));
    const link = URI.parse('command:githd.viewLineHistory?' + query);
    vs.commands.registerCommand(link.path, resource => {
      assert.ok(resource instanceof vs.Uri);
      assert.equal(resource.fsPath, file.fsPath);
      return resource.toString();
    });
    assert.deepEqual(await execute(link.path, ...JSON.parse(link.query)), { id: 1, result: file.toString() });
  `);
});

test('SCM history revives nested resource and root URIs without changing user objects', () => {
  runHost(`
    const file = path.join(dir, '历史 #1', '测试.ts');
    const plain = { scheme: 'file', path: 'label' };
    vs.commands.registerCommand('office.gitHistory.viewFileHistory', (item, selection) => {
      assert.equal(item.resourceUri.fsPath, file);
      assert.equal(selection[0].rootUri.fsPath, dir);
      assert.deepEqual(selection[0].data, [plain, null, 1]);
      return path.relative(selection[0].rootUri.fsPath, item.resourceUri.fsPath);
    });
    const args = [{ resourceUri: URI.file(file) }, [{ rootUri: URI.file(dir), data: [plain, null, 1] }]];
    assert.deepEqual(await execute('office.gitHistory.viewFileHistory', ...args),
      { id: 1, result: path.relative(dir, file) });
  `);
});

test('history webviews resolve relative scripts, chunks and styles from an allowed local base', () => {
  runHost(`
    const panel = vs.window.createWebviewPanel('office-git-history', 'History', 1,
      { enableScripts: true, localResourceRoots: [vs.Uri.file(dir)] });
    let html;
    host.on('event', e => { if (e.type === 'webviewHtmlUpdate') html = e.html; });
    const folder = path.join(dir, '历史 #1', 'webview');
    const base = panel.webview.asWebviewUri(vs.Uri.file(folder));
    panel.webview.html = '<base href="' + base + '/"><script type="module" src="./assets/main.js"></script>';
    const href = html.match(/<base href="([^"]+)"/)[1];
    const main = new URL('./assets/main.js', href);
    assert.equal(main.origin === 'https://sidex-asset.localhost' || main.protocol === 'sidex-asset:', true);
    assert.equal(main.hash, '');
    for (const asset of ['part.js', 'style.css']) {
      const url = new URL('./' + asset, main);
      assert.equal(path.normalize(decodeURIComponent(url.pathname.slice(1))), path.join(folder, 'assets', asset));
    }
    assert.equal(panel.webview.asWebviewUri(vs.Uri.file(path.dirname(dir))).scheme, 'https');
    assert.ok(!String(panel.webview.asWebviewUri(vs.Uri.file(path.dirname(dir)))).includes('sidex-asset'));
    const remote = vs.Uri.parse('https://example.org/webview/');
    assert.equal(panel.webview.asWebviewUri(remote), remote);
  `);
});

test('a second GitHD activation cannot disconnect the live line history command from its document and files', () => {
  runHost(`
    const fs = require('node:fs');
    const entry = path.join(dir, 'ext.cjs');
    // GitHD creates its stats view, history provider and tree before registering commands.
    fs.writeFileSync(entry, '(' + function (exports) {
      const vs = require('vscode');
      exports.activate = ({ subscriptions }) => {
        const uri = vs.Uri.parse('githd-logs://history//Git%20History');
        const changed = new vs.EventEmitter();
        let text = '';
        subscriptions.push(vs.window.registerWebviewViewProvider('githd.stats', {}));
        subscriptions.push(vs.workspace.registerTextDocumentContentProvider(uri.scheme, {
          onDidChange: changed.event, provideTextDocumentContent: () => text
        }));
        subscriptions.push(vs.window.createTreeView('githd.files', { treeDataProvider: {
          getChildren: () => text.trim() ? [{ label: 'Line diff' }] : [],
          getTreeItem: item => item
        } }));
        vs.workspace.onDidChangeTextDocument(event => {
          if (event.document.uri.scheme === uri.scheme && text === ' ') {
            text = 'history for line ' + (vs.window.activeTextEditor.selection.active.line + 1);
            changed.fire(uri);
          }
        }, null, subscriptions);
        subscriptions.push(vs.commands.registerCommand('githd.viewLineHistory', () => {
          text = ' ';
          changed.fire(uri);
        }));
      };
    }.toString() + ')(exports)');
    const second = path.join(dir, 'fork');
    fs.mkdirSync(second);
    fs.writeFileSync(path.join(second, 'package.json'), JSON.stringify({ publisher: 'fork', name: 'history', main: './ext.cjs' }));
    fs.copyFileSync(entry, path.join(second, 'ext.cjs'));
    for (const extensionPath of [dir, second]) await request('loadExtension', { extensionPath });
    await host._activateExtension('fixture.history');
    await assert.rejects(host._activateExtension('fork.history'), /already/);
    const pos = { line: 6, character: 2 };
    await request('editorsDelta', { addedEditors: [{ id: 'src', documentUri: 'file:///demo.ts',
      selections: [{ anchor: pos, active: pos }] }], newActiveEditor: 'src' });
    const uri = 'githd-logs://history//Git%20History';
    const changes = [];
    host.on('event', event => { if (event.type === 'virtualDocumentChanged') changes.push(event.uri); });
    await request('documentOpened', { uri, text: '', languageId: 'githd', version: 1 });
    const resolve = async () => (await request('resolveVirtualDocument', { uri })).result.text;
    await execute('githd.viewLineHistory');
    assert.equal(changes.shift(), uri);
    assert.equal(await resolve(), ' ');
    await request('documentChanged', { uri, text: ' ', version: 2 });
    assert.equal(changes.shift(), uri);
    assert.equal(await resolve(), 'history for line 7');
    const files = await request('getTreeChildren', { viewId: 'githd.files' });
    assert.equal(files.result[0].label, 'Line diff');
  `);
});

test('failed activation removes partial subscriptions without destroying an existing document provider', () => {
  runHost(`
    const uri = vs.Uri.parse('githd-logs://history//Git%20History');
    const original = vs.workspace.registerTextDocumentContentProvider(uri.scheme, { provideTextDocumentContent: () => 'history' });
    require('node:fs').writeFileSync(path.join(dir, 'ext.cjs'), '(' + function (exports) {
      const vs = require('vscode');
      exports.activate = ({ subscriptions }) => {
        subscriptions.push(vs.commands.registerCommand('fixture.temp', () => 1));
        subscriptions.push(vs.workspace.registerTextDocumentContentProvider('githd-logs', { provideTextDocumentContent: () => '' }));
        throw new Error('activation interrupted');
      };
    }.toString() + ')(exports)');
    await request('loadExtension', { extensionPath: dir });
    await assert.rejects(host._activateExtension('fixture.history'), /activation interrupted/);
    assert.equal((await vs.workspace.openTextDocument(uri)).getText(), 'history');
    assert.match((await execute('fixture.temp')).error, /unknown command/);
    original.dispose();
    assert.equal((await request('resolveVirtualDocument', { uri: uri.toString() })).result, null);
  `);
});

test('duplicate views keep the original registration and old disposables cannot remove replacements', () => {
  runHost(`
    const register = () => vs.window.registerWebviewViewProvider('githd.stats', {});
    const first = register();
    assert.throws(register, /githd.stats/);
    first.dispose();
    const replacement = register();
    first.dispose();
    assert.throws(register, /githd.stats/);
    replacement.dispose();
    const tree = vs.window.registerTreeDataProvider('githd.files', {});
    assert.throws(() => vs.window.createTreeView('githd.files', { treeDataProvider: {} }), /githd.files/);
    tree.dispose();
    vs.window.createTreeView('githd.files', { treeDataProvider: {} }).dispose();
  `);
});

test('overlapping activations release only their own trees even when an extension omits the tree disposable', () => {
  runHost(`
    const fs = require('node:fs');
    const other = path.join(dir, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'package.json'), JSON.stringify({ publisher: 'other', name: 'history', main: './ext.cjs' }));
    for (const extensionPath of [dir, other]) {
      fs.writeFileSync(path.join(extensionPath, 'ext.cjs'), '(' + function (exports) {
        const vs = require('vscode');
        exports.activate = async context => {
          await Bun.sleep(10);
          vs.window.createTreeView(context.extension.id, { treeDataProvider: {} });
        };
      }.toString() + ')(exports)');
      await request('loadExtension', { extensionPath });
    }
    await Promise.all(['fixture.history', 'other.history'].map(id => host._activateExtension(id)));
    await request('deactivateExtension', { extensionId: 'fixture.history' });
    const state = (await request('getExtensionState', {})).result;
    assert.deepEqual(state.treeDataProviders.map(provider => provider.viewId), ['other.history']);
    await host._activateExtension('fixture.history');
  `);
});

test('reloading an editor with the same ID publishes its new active instance to GitHD', () => {
  runHost(`
    const uri = URI.file(path.join(dir, '历史 #1', '测试.ts')).toString();
    const events = [];
    vs.window.onDidChangeActiveTextEditor(editor => events.push(editor));
    const add = line => {
      const pos = { line, character: 1 };
      request('documentOpened', { uri, text: 'a\\nb\\nc', languageId: 'typescript', version: 1 });
      request('editorsDelta', { addedEditors: [{ id: 'editor,1', documentUri: uri,
        selections: [{ anchor: pos, active: pos }] }], newActiveEditor: 'editor,1' });
    };
    add(0);
    add(2);
    request('editorsDelta', { newActiveEditor: 'editor,1' });
    assert.equal(events.length, 2);
    assert.notEqual(events[0], events[1]);
    assert.equal(events[1], vs.window.activeTextEditor);
    assert.equal(events[1].selection.active.line, 2);
    assert.equal(events[1].document.uri.toString(), uri);
  `);
});
