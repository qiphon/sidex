'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-notebooks-'));
  const source = path.join(__dirname, '..');
  for (const file of fs.readdirSync(source).filter(file => file.endsWith('.cjs'))) {
    fs.copyFileSync(path.join(source, file), path.join(root, file));
  }
  const host = require(path.join(root, 'host.cjs'));
  const api = require('vscode');
  host.initialize();
  t.after(async () => {
    await host.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const { workspace, window } = api;
  const events = [];
  host.on('event', e => events.push(e));
  const probe = path.join(root, 'test');
  fs.mkdirSync(probe);
  fs.writeFileSync(path.join(probe, 'package.json'), JSON.stringify({
    publisher: 'test', name: 'notebook', main: './extension.cjs', version: '1.0.0',
    contributes: { notebooks: [{ type: 'sample', selector: [{ filenamePattern: '*.sample' }] }] },
  }));
  fs.writeFileSync(path.join(probe, 'extension.cjs'), `
    const api = require('vscode');
    exports.activate = () => {
      api.workspace.registerNotebookSerializer('sample', {
        deserializeNotebook(bytes) {
          const cell = new api.NotebookCellData(api.NotebookCellKind.Code, new TextDecoder().decode(bytes), 'javascript');
          cell.metadata = { persistent: true, transient: true };
          return new api.NotebookData([cell]);
        },
        serializeNotebook(data) { return new TextEncoder().encode(JSON.stringify(data.cells)); }
      }, { transientCellMetadata: { transient: true } });
    };
  `);
  await host.handleMessage({ id: 1, type: 'initialize', params: { isTrusted: true } });
  await host.handleMessage({ id: 2, type: 'loadExtension', params: { extensionPath: probe } });
  return { root, host, api, events, workspace, window };
}

test('opening a notebook activates its serializer, synchronizes cells, saves and closes', async t => {
  const { root, host, api, events, workspace, window } = await fixture(t);
  const log = [];
  workspace.onDidOpenNotebookDocument(() => log.push('open'));
  workspace.onDidChangeNotebookDocument(e => log.push(e.cellChanges[0].document.getText()));
  workspace.onWillSaveNotebookDocument(() => log.push('willSave'));
  workspace.onDidSaveNotebookDocument(() => log.push('saved'));
  workspace.onDidCloseNotebookDocument(() => log.push('closed'));
  const uri = api.Uri.file(path.join(root, 'a.sample'));
  fs.writeFileSync(uri.fsPath, '<script>untrusted()</script>');
  const [doc, second] = await Promise.all([workspace.openNotebookDocument(uri), workspace.openNotebookDocument(uri)]);
  assert.equal(doc, second);
  assert.equal(doc.notebookType, 'sample');
  assert.equal(doc.cellCount, 1);
  assert.equal(workspace.notebookDocuments[0], doc);
  assert.equal(doc.cellAt(0).document.uri.scheme, 'vscode-notebook-cell');
  const editor = await window.showNotebookDocument(doc);
  assert.equal(window.activeNotebookEditor, editor);
  assert.deepEqual(window.visibleNotebookEditors, [editor]);
  const panel = events.find(e => e.type === 'createWebviewPanel');
  assert.equal(panel.options.enableScripts, true);
  assert.equal(panel.options.enableForms, false);
  assert.equal(panel.options.enableCommandUris, false);
  assert.deepEqual(panel.options.localResourceRoots, []);
  assert.match(events.find(e => e.type === 'webviewHtmlUpdate').html, /&lt;script&gt;/);
  await host.handleMessage({ id: 3, type: 'documentChanged', params: {
    uri: doc.cellAt(0).document.uri.toString(), version: 2, text: 'updated'
  }});
  assert.equal(doc.isDirty, true);
  assert.equal(doc.version, 2);
  assert.equal(await doc.save(), true);
  assert.equal(doc.isDirty, false);
  const [data] = JSON.parse(fs.readFileSync(uri.fsPath, 'utf8'));
  assert.equal(data.value, 'updated');
  assert.deepEqual(data.metadata, { persistent: true });
  await host.handleMessage({ id: 4, type: 'webviewPanelClosed', params: { panelId: panel.panelId } });
  assert.equal(doc.isClosed, true);
  assert.equal(window.activeNotebookEditor, undefined);
  assert.equal(workspace.notebookDocuments.length, 0);
  assert.equal(workspace.textDocuments.length, 0);
  assert.deepEqual(log, ['open', 'updated', 'willSave', 'saved', 'closed']);
  const untitled = await workspace.openNotebookDocument('sample', new api.NotebookData([]));
  assert.equal(untitled.isUntitled, true);
  assert.deepEqual(untitled.getCells(), []);
  await assert.rejects(workspace.openNotebookDocument('missing'), /No notebook serializer/);
});

test('workspace edits preserve cell identity, order, lifecycle and metadata across a save', async t => {
  const { api, workspace, root, events } = await fixture(t);
  const { NotebookEdit, NotebookRange, WorkspaceEdit } = api;
  const cell = value => new api.NotebookCellData(api.NotebookCellKind.Code, value, 'javascript');
  const uri = api.Uri.file(path.join(root, 'batch.sample'));
  fs.writeFileSync(uri.fsPath, 'abc');
  const doc = await workspace.openNotebookDocument(uri);
  const original = doc.cellAt(0);
  const edits = new WorkspaceEdit();
  edits.set(uri, [NotebookEdit.insertCells(0, [cell('head')])]);
  edits.set(uri, [
    [NotebookEdit.insertCells(1, [cell('tail')]), { label: 'Add cell' }],
    NotebookEdit.updateCellMetadata(0, { tag: 'original' }),
    NotebookEdit.updateNotebookMetadata({ name: 'test' }),
  ]);
  edits.replace(original.document.uri, new api.Range(0, 0, 0, 1), 'hello');
  edits.replace(original.document.uri, new api.Range(0, 2, 0, 3), '!');
  const changes = [];
  workspace.onDidChangeNotebookDocument(event => changes.push(event));
  assert.equal(await workspace.applyEdit(edits), true);
  assert.deepEqual(doc.getCells().map(item => item.document.getText()), ['head', 'hellob!', 'tail']);
  assert.equal(doc.cellAt(1), original);
  assert.equal(original.index, 1);
  assert.equal(original.document.version, 2);
  assert.equal(doc.version, 2);
  assert.equal(doc.isDirty, true);
  assert.deepEqual(doc.metadata, { name: 'test' });
  assert.deepEqual(original.metadata, { tag: 'original' });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].notebook, doc);
  assert.equal(changes[0].contentChanges.length, 2);
  assert.equal(changes[0].cellChanges.length, 1);
  assert.equal(changes[0].cellChanges[0].document, original.document);
  assert.equal(changes[0].cellChanges[0].metadata, original.metadata);
  assert.equal(changes[0].metadata, doc.metadata);
  assert.equal(events.some(e => e.type === 'applyEdit'), false);

  const removed = doc.cellAt(2);
  const next = new WorkspaceEdit();
  next.set(uri, [
    NotebookEdit.replaceCells(new NotebookRange(0, 1), [cell('replacement')]),
    NotebookEdit.deleteCells(new NotebookRange(2, 3)),
  ]);
  assert.equal(await workspace.applyEdit(next), true);
  assert.equal(removed.index, -1);
  assert.equal(removed.document.isClosed, true);
  assert.equal(workspace.textDocuments.length, 2);
  assert.equal(changes[1].contentChanges[0].removedCells[0], removed);
  workspace.onWillSaveNotebookDocument(event => {
    const edit = new WorkspaceEdit();
    edit.set(uri, [NotebookEdit.insertCells(2, [cell('willSave')])]);
    event.waitUntil(Promise.resolve(edit));
  });
  assert.equal(await doc.save(), true);
  const persisted = JSON.parse(fs.readFileSync(uri.fsPath, 'utf8'));
  assert.deepEqual(persisted.map(item => item.value), ['replacement', 'hellob!', 'willSave']);
  assert.deepEqual(persisted[1].metadata, { tag: 'original' });
});

test('edits returned by a save listener never overwrite newer input', async t => {
  const { api, workspace, root } = await fixture(t);
  const uri = api.Uri.file(path.join(root, 'concurrent.sample'));
  fs.writeFileSync(uri.fsPath, 'initial');
  const doc = await workspace.openNotebookDocument(uri);
  const replace = value => {
    const edit = new api.WorkspaceEdit();
    const cell = new api.NotebookCellData(api.NotebookCellKind.Code, value, 'javascript');
    edit.set(uri, [api.NotebookEdit.replaceCells(new api.NotebookRange(0, 1), [cell])]);
    return edit;
  };
  await workspace.applyEdit(replace('changed'));
  let event, resume;
  workspace.onWillSaveNotebookDocument(e => {
    event = e;
    e.waitUntil(new Promise(resolve => resume = resolve));
  });
  const saved = doc.save();
  assert.equal(event.token.isCancellationRequested, false);
  assert.throws(() => event.waitUntil(Promise.resolve()), /during event dispatch/);
  await workspace.applyEdit(replace('newer'));
  resume(replace('stale'));
  assert.equal(await saved, true);
  assert.equal(doc.cellAt(0).document.getText(), 'newer');
  assert.equal(JSON.parse(fs.readFileSync(uri.fsPath, 'utf8'))[0].value, 'newer');
});

test('invalid and overlapping notebook edits fail without partial changes', async t => {
  const { api, workspace } = await fixture(t);
  const cell = new api.NotebookCellData(api.NotebookCellKind.Code, 'safe', 'javascript');
  const doc = await workspace.openNotebookDocument('sample', new api.NotebookData([cell, cell]));
  const { NotebookEdit, NotebookRange } = api;
  for (const invalid of [
    NotebookEdit.insertCells(3, [cell]),
    NotebookEdit.insertCells(0, [{}]),
    NotebookEdit.updateCellMetadata(2, {}),
    NotebookEdit.deleteCells(new NotebookRange(0, 1)),
  ]) {
    const edit = new api.WorkspaceEdit();
    edit.set(doc.uri, [
      NotebookEdit.updateNotebookMetadata({ changed: true }),
      NotebookEdit.replaceCells(new NotebookRange(0, 2), [cell]),
      invalid,
    ]);
    assert.equal(await workspace.applyEdit(edit), false);
    assert.deepEqual(doc.metadata, {});
    assert.equal(doc.version, 1);
    assert.equal(doc.cellCount, 2);
    assert.equal(workspace.textDocuments.length, 2);
  }
});

test('the editor treats notebook input as text, ignores stale messages and saves edits, insertions and deletions', async t => {
  const { api, workspace, window, host, events, root } = await fixture(t);
  const payload = '</textarea><script>malicious()</script>';
  const item = new api.NotebookCellData(api.NotebookCellKind.Code, payload, 'javascript');
  item.outputs = [new api.NotebookCellOutput([
    api.NotebookCellOutputItem.text(payload),
    api.NotebookCellOutputItem.text('<img src=x onerror=malicious()>', 'text/html'),
  ])];
  const doc = await workspace.openNotebookDocument('sample', new api.NotebookData([item]));
  const uri = api.Uri.file(path.join(root, 'saved.sample'));
  window.showSaveDialog = async () => uri;
  const editor = await window.showNotebookDocument(doc);
  const { panelId } = events.find(e => e.type === 'createWebviewPanel');
  const html = () => events.findLast(e => e.type === 'webviewHtmlUpdate').html;
  const nonce = () => html().match(/<script nonce="([0-9a-f]+)">/)[1];
  const send = (type, index, value, id = nonce()) => host.handleMessage({
    id: 20, type: 'webviewMessage', params: { panelId, message: { type, index, value, nonce: id } },
  });
  const first = nonce();
  assert.match(html(), /default-src 'none'/);
  assert.ok(html().includes("script-src 'nonce-" + first + "'"));
  assert.ok(html().includes("style-src 'nonce-" + first + "'"));
  assert.doesNotMatch(html(), /unsafe-inline|unsafe-eval|<img |<script>/);
  assert.match(html(), /&lt;\/textarea&gt;&lt;script&gt;/);
  await send('edit', 0, 'updated');
  assert.equal(doc.cellAt(0).document.getText(), 'updated');
  assert.equal(nonce(), first, 'typing must not replace the page');
  await send('markup');
  assert.notEqual(nonce(), first);
  assert.equal(doc.cellAt(1).kind, api.NotebookCellKind.Markup);
  assert.equal(editor.selection.start, 1);
  await send('edit', 1, '# title');
  await send('delete', 0, undefined, first);
  await send('delete', -1);
  await send('edit', 0, { script: 'malicious()' });
  assert.equal(doc.cellCount, 2);
  assert.equal(doc.cellAt(0).document.getText(), 'updated');
  await send('code');
  assert.equal(doc.cellAt(2).document.languageId, 'javascript');
  await send('edit', 2, 'x = 1');
  await send('delete', 0);
  const saved = new Promise(resolve => workspace.onDidSaveNotebookDocument(resolve));
  await send('save');
  assert.equal(await saved, doc);
  assert.equal(doc.isDirty, false);
  assert.equal(doc.isUntitled, false);
  assert.equal(doc.uri.toString(), uri.toString());
  const data = JSON.parse(fs.readFileSync(uri.fsPath, 'utf8'));
  assert.deepEqual(data.map(item => item.value), ['# title', 'x = 1']);
  await send('edit', 0, 'Keep this');
  window.showWarningMessage = async () => 'Reopen';
  await host.handleMessage({ id: 21, type: 'webviewPanelClosed', params: { panelId } });
  assert.equal(doc.isClosed, false);
  assert.equal(window.activeNotebookEditor.notebook, doc);
  assert.equal(doc.cellAt(0).document.getText(), 'Keep this');
});
