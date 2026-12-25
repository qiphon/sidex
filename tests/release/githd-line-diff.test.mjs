import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import { URI } from '../../src/vs/base/common/uri.ts';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

const patch = '@@ -4 +4 @@\n-old\n+新内容\n';

function openLineDiff() {
  const { root } = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      const host = require('./src-tauri/extension-host/host.cjs');
      const vs = globalThis.__sidex_vscode_shim__;
      const send = (type, params) => host.handleMessage({ id: 1, type, params });
      const events = [];
      host.on('event', event => { if (event.type === 'showTextDocument') events.push(event); });
      const userUri = 'untitled:Untitled-1';
      send('documentOpened', { uri: userUri, languageId: 'plaintext', version: 1, text: 'unsaved' });

      vs.commands.registerCommand('githd.openLineDiff', async content => {
        const doc = await vs.workspace.openTextDocument({ content, language: 'diff' });
        await vs.window.showTextDocument(doc, { preview: true, preserveFocus: true });
        return doc;
      });
      const doc = await vs.commands.executeCommand('githd.openLineDiff', process.env.PATCH_TEXT);
      const other = await vs.commands.executeCommand('githd.openLineDiff', 'second');
      const uri = doc.uri.toString();
      const initial = { uri, text: doc.getText(), language: doc.languageId, untitled: doc.isUntitled };
      send('documentOpened', { uri, languageId: 'diff', version: 1, text: initial.text });
      send('documentChanged', { uri, version: 2, text: 'user edits', isDirty: true });
      const reopened = await vs.workspace.openTextDocument(doc.uri);
      await vs.window.showTextDocument(reopened);
      const user = await vs.workspace.openTextDocument(vs.Uri.parse(userUri));
      console.log(JSON.stringify({
        initial, other: other.uri.toString(), user: user.getText(), edited: reopened.getText(),
        sameDocument: reopened === doc, path: vs.Uri.parse('untitled:/dir/file').toString(), events,
      }));
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root, PATCH_TEXT: patch }, timeout: 5000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return JSON.parse(child.stdout.toString());
  } finally {
    cleanupBunVscodeShim(root);
  }
}

test('GitHD Line diff creates distinct untitled documents and preserves unsaved edits', () => {
  const { initial, other, user, edited, sameDocument, path } = openLineDiff();
  expect(initial).toMatchObject({ text: patch, language: 'diff', untitled: true });
  expect(URI.parse(initial.uri).scheme).toBe('untitled');
  expect(URI.parse(initial.uri).toString()).toBe(initial.uri);
  expect(new Set([initial.uri, other, 'untitled:Untitled-1']).size).toBe(3);
  expect(user).toBe('unsaved');
  expect(sameDocument).toBe(true);
  expect(edited).toBe('user edits');
  expect(path).toBe('untitled:/dir/file');
});

test('the workbench supplies the patch only when creating an untitled editor', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = [
    source.slice(source.indexOf('\tprivate _handleMessage('), source.indexOf('\tprivate _onRegisterVirtualDocument(')),
    source.slice(source.indexOf('\tprivate _canSyncExtHostDocument('), source.indexOf('\tprivate _syncOpenDocuments(')),
    source.slice(source.indexOf('\tprivate async _onShowTextDocument('), source.indexOf('\tprivate async _onShowQuickPick(')),
  ].join('\n');
  const { code } = await transform(`class Host { ${methods} }`, { loader: 'ts' });
  const Host = new Function('URI', 'isSyncedModelScheme', `${code}\nreturn Host;`)(URI, scheme => scheme === 'file');
  const host = new Host();
  const opened = [];
  const models = new Set();
  host._virtualDocuments = new Map();
  host.modelService = { getModel: resource => models.has(resource.toString()) };
  host.editorService = { async openEditor(input) { opened.push(input); models.add(input.resource.toString()); } };
  const { initial, events } = openLineDiff();
  for (const event of events) host._handleMessage(event);
  host._handleMessage(events[0]); // A delayed first-show event must not overwrite edits.
  host._handleMessage({ ...events[0], uri: 'file:///repo/file.ts' });

  expect(opened[0].resource.toString()).toBe(initial.uri);
  expect(opened[0]).toMatchObject({ contents: patch, languageId: 'diff', options: { pinned: false, preserveFocus: true } });
  expect(opened[1].contents).toBe('second');
  expect(opened[2].contents).toBeUndefined();
  expect(opened[3].contents).toBeUndefined();
  expect(opened[4].contents).toBeUndefined();
  expect(host._canSyncExtHostDocument('untitled')).toBe(true);
});
