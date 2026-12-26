import { expect, test } from 'bun:test';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Compare the packaged extension API to the workbench URI implementation.
// Neither side should have to guess whether a component is already encoded.
function check(script) {
  const shim = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import { URI } from './src/vs/base/common/uri.ts';
      import assert from 'node:assert/strict';
      import path from 'node:path';
      import fs from 'node:fs';
      const host = require('./src-tauri/extension-host/host.cjs');
      const { Uri, workspace } = require('vscode');
      function same(actual, expected) {
        for (const key of ['scheme', 'authority', 'path', 'query', 'fragment', 'fsPath']) {
          assert.equal(actual[key], expected[key], key + ' of ' + expected.toString());
        }
        assert.equal(actual.toString(), expected.toString());
        assert.equal(actual.toString(true), expected.toString(true));
      }
      try {
        ${script}
        console.log('ok');
        process.exit(0);
      } catch (error) { console.error(error); process.exit(1); }
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 4500 });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain('ok');
  } finally { cleanupBunVscodeShim(shim.root); }
}

test('file paths and encoded URIs agree with the workbench on spaces, Unicode, literal escapes, drives and shares', () => {
  check(String.raw`
    for (const file of [
      '/projects/中文 目录/入口🚀 #1.ts', '/a%20b/100%?#.txt', '/a&b()!*/x+y.js',
      '/D:/space here/文.js', 'C:\\project\\folder name\\a.ts',
      '//Server/Shared Folder/文.js', '\\\\Server\\share\\file.txt', 'relative/path', ''
    ]) {
      const expected = URI.file(file);
      same(Uri.file(file), expected);
      same(Uri.parse(expected.toString()), URI.parse(expected.toString()));
      same(Uri.from(JSON.parse(JSON.stringify(expected))), expected);
      same(Uri.joinPath(Uri.file(file), '..', 'a #b'), URI.joinPath(expected, '..', 'a #b'));
    }
  `);
});

test('virtual, Git, remote and command URIs preserve decoded components without URL normalization', () => {
  check(`
    for (const raw of [
      'git:/repo/%E4%B8%AD%20a.ts?%7B%22ref%22%3A%22HEAD%7E%22%7D#L1',
      'githd-logs://history//Git%20History', 'untitled:Untitled-1', 'command:demo.pick?%5B1%5D',
      'vscode-remote://ssh-remote%2BHost/path/../folder%23a?x=a%2Bb#%E4%B8%AD',
      'https://User:P%23ss@[::1]:8080/a%3Fb?x=1&y=2#frag?1',
      'demo:/broken%zz%20path%FF%2Etxt', 'demo:/literal%2520name',
    ]) {
      const expected = URI.parse(raw);
      const actual = Uri.parse(raw);
      same(actual, expected);
      same(actual.with({query: null, fragment: null}), expected.with({query: null, fragment: null}));
      same(Uri.joinPath(actual, 'sub file'), URI.joinPath(expected, 'sub file'));
    }
    assert.throws(() => Uri.parse('/missing-scheme', true));
    assert.throws(() => Uri.from({scheme:'bad scheme', path:'/a'}));
    assert.throws(() => Uri.from({scheme:'demo', authority:'host', path:'relative'}));
    assert.throws(() => Uri.joinPath(Uri.parse('demo:'), 'file'));
  `);
});

test('a workbench document and a plugin opening its literal file path share the same unsaved buffer', () => {
  check(`
    const file = path.join(process.env.SIDEX_BUN_SHIM_DIR, '中文 %20 #file.ts');
    const workbench = URI.file(file).toString();
    fs.writeFileSync(file, 'disk');
    host.handleMessage({ id: 1, type: 'documentOpened', params: {
      uri: workbench, version: 3, languageId: 'typescript', text: 'unsaved', isDirty: true,
    }});
    const opened = await workspace.openTextDocument(Uri.file(file));
    assert.equal(opened.getText(), 'unsaved');
    assert.equal(opened, await workspace.openTextDocument(Uri.parse(workbench)));
    assert.equal(opened, await workspace.openTextDocument(file));
    assert.equal(workspace.textDocuments.length, 1);
    assert.equal(Buffer.from(await workspace.fs.readFile(opened.uri)).toString(), 'disk');
  `);
});

test('webview paths and external query parameters survive transport with one layer of escaping', () => {
  check(`
    const vs = require('vscode');
    const panel = vs.window.createWebviewPanel('fixture', 'Fixture', 1, {});
    const uri = Uri.file(path.join(process.env.SIDEX_BUN_SHIM_DIR, '中文 %20 #file.js'));
    const asset = new URL(panel.webview.asWebviewUri(uri).toString());
    assert.equal(asset.hash, '');
    assert.equal(decodeURIComponent(asset.pathname), uri.path);
    panel.dispose();
    let opened;
    host.on('event', event => {
      if (event.type === 'openExternal') opened = new URL(URI.parse(event.url).toString(true));
    });
    await vs.env.openExternal(Uri.parse('https://example.org/a%20b?q=1&lang=zh#x'));
    assert.equal(opened.searchParams.get('q'), '1');
    assert.equal(opened.searchParams.get('lang'), 'zh');
    assert.equal(opened.pathname, '/a%20b');
  `);
});
