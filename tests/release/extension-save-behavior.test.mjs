import assert from 'node:assert/strict';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Isolate the process-wide vscode shim and cross the same JSON boundary as
// desktop. No real files, extension credentials, or editor sessions are needed.
function probe(run, verb) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      const host = require('./src-tauri/extension-host/host.cjs');
      const v = require('vscode');
      const wire = value => JSON.parse(JSON.stringify(value));
      const send = async (type, params) => {
        const response = await host.handleMessage(wire({ type, id: 1, params, sidexWindowId: 'save-test' }));
        if (response.error) throw Error(response.error);
        return wire(response).result;
      };
      try {
        await (${run})({ assert, host, v, send, wire, verb: ${JSON.stringify(verb)} });
        process.exit(0);
      } catch (error) { console.error(error.stack); process.exit(1); }
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root }, timeout: 4500 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}

apiCase([
  'workspace.onWillSaveTextDocument', 'workspace.onDidSaveTextDocument', 'TextDocumentWillSaveEvent',
  'TextDocumentWillSaveEvent.document', 'TextDocumentWillSaveEvent.reason',
  'TextDocumentWillSaveEvent.waitUntil', 'TextDocumentWillSaveEvent.waitUntil#2'
], 'document save waits for arbitrary work and ordered text edits, then publishes the saved document', () =>
  probe(async ({ assert, host, v, send, wire }) => {
    const uri = 'file:///project/example.ts', saveId = 'save-1';
    await send('documentOpened', { uri, version: 1, text: 'before', languageId: 'typescript', isDirty: true });
    const delayed = Promise.withResolvers(), flow = [], edits = [], subscriptions = [];
    host.on('event', event => {
      if (event.type !== 'applyEdit') return;
      edits.push(wire(event));
      flow.push('applied');
      void send('messageResponse', { requestId: event.requestId, value: true });
    });
    let before;
    v.workspace.onWillSaveTextDocument(event => {
      before = event;
      flow.push('will');
      event.waitUntil(Promise.resolve([v.TextEdit.insert(new v.Position(0, 0), 'first')]));
      event.waitUntil(delayed.promise);
      event.waitUntil(Promise.resolve([v.TextEdit.insert(new v.Position(0, 6), 'second')]));
    }, undefined, subscriptions);
    v.workspace.onWillSaveTextDocument(() => flow.push('next'), undefined, subscriptions);
    v.workspace.onDidSaveTextDocument(doc => flow.push([doc.uri.toString(), doc.getText(), doc.isDirty]), undefined, subscriptions);
    const save = send('documentWillSave', { uri, reason: 4, saveId, version: 1 });
    await Bun.sleep(0);
    assert.equal(before.document.uri.toString(), uri);
    assert.equal(before.document.getText(), 'before');
    assert.equal(before.reason, v.TextDocumentSaveReason.FocusOut);
    assert.throws(() => before.waitUntil(Promise.resolve()), /synchronously/);
    assert.deepEqual(flow, ['will']);
    delayed.resolve({ arbitrary: true });
    await save;
    assert.deepEqual(flow, ['will', 'applied', 'next']);
    assert.equal(edits.length, 1);
    assert.equal(edits[0].saveId, saveId);
    assert.deepEqual(edits[0].edits.map(e => [e.uri, e.versionId, e.newText]), [[uri, 1, 'first'], [uri, 1, 'second']]);
    await send('documentChanged', { uri, text: 'firstbeforesecond', version: 2 });
    await send('documentSaved', { uri });
    assert.deepEqual(flow.at(-1), [uri, 'firstbeforesecond', false]);
    subscriptions.forEach(d => d.dispose());
    await send('documentWillSave', { uri, reason: 1, saveId, version: 2 });
    await send('documentSaved', { uri });
    assert.equal(flow.length, 4);
  }));

for (const verb of ['Create', 'Delete', 'Rename']) {
  const before = 'FileWill' + verb + 'Event', after = 'File' + verb + 'Event';
  apiCase([
    'workspace.onWill' + verb + 'Files', 'workspace.onDid' + verb + 'Files',
    before, before + '.token', before + '.files', before + '.waitUntil', before + '.waitUntil#2', after, after + '.files'
  ], verb + ' files waits for arbitrary work, collects workspace edits and handles cancellation and disposal', () =>
    probe(async ({ assert, v, send, verb }) => {
      const kind = verb.toLowerCase(), rename = kind === 'rename';
      const files = ['a', 'b'].map(name => ({
        source: rename ? 'file:///old/' + name : undefined, target: 'file:///project/' + name
      }));
      const paths = event => event.files.map(file => rename ? [file.oldUri.toString(), file.newUri.toString()] : file.toString());
      const expected = files.map(f => rename ? [f.source, f.target] : f.target);
      const params = { files, kind, operationId: 'files-1', timeout: 2000 };
      const other = v.Uri.parse('file:///project/index.ts');
      const flow = [], subscriptions = [];
      let delayed = Promise.withResolvers(), before;
      v.workspace['onWill' + verb + 'Files'](event => {
        before = event;
        flow.push('will');
        const edit = new v.WorkspaceEdit();
        if (kind === 'create') edit.insert(event.files[0], new v.Position(0, 0), 'ignored');
        edit.insert(other, new v.Position(0, 0), kind);
        event.waitUntil(Promise.resolve(edit));
        event.waitUntil(delayed.promise);
      }, undefined, subscriptions);
      v.workspace['onWill' + verb + 'Files'](() => flow.push('next'), undefined, subscriptions);
      v.workspace['onDid' + verb + 'Files'](event => flow.push(['did', paths(event)]), undefined, subscriptions);
      const operation = send('fileOperationWillRun', params);
      await Bun.sleep(0);
      assert.deepEqual(flow, ['will']);
      assert.equal(before.token.isCancellationRequested, false);
      assert.deepEqual(paths(before), expected);
      assert.throws(() => before.waitUntil(Promise.resolve()), /synchronously/);
      delayed.resolve({ arbitrary: true });
      const edits = await operation;
      assert.deepEqual(edits.map(e => [e.uri, e.newText]), [[other.toString(), kind]]);
      assert.deepEqual(flow, ['will', 'next']);
      await send('fileOperationDidRun', params);
      assert.deepEqual(flow.pop(), ['did', expected]);

      delayed = Promise.withResolvers();
      const cancelled = send('fileOperationWillRun', params);
      await send('cancelFileOperation', { operationId: params.operationId });
      assert.deepEqual(await cancelled, []);
      assert.equal(before.token.isCancellationRequested, true);
      delayed.resolve();
      subscriptions.forEach(d => d.dispose());
      assert.deepEqual(await send('fileOperationWillRun', params), []);
      await send('fileOperationDidRun', params);
      assert.deepEqual(flow, ['will', 'next', 'will']);
    }, verb));
}
