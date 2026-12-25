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
