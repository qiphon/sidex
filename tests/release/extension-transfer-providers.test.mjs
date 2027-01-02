import { apiCase } from '../vscode-api/case.mjs';
import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Keep the extension loader's module hooks and fake browser globals out of the test runner.
function isolated(run) {
  const shim = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      globalThis.window = globalThis;
      globalThis.location = new URL('tauri://localhost/');
      globalThis.document = Object.assign(new EventTarget(), { hasFocus: () => true });
      globalThis.addEventListener = globalThis.removeEventListener = () => {};
      globalThis.MouseEvent = class extends Event {};
      const { URI } = await import('./src/vs/base/common/uri.ts');
      await (${run.toString()})().catch(error => { console.error(error); process.exit(1); });
      process.exit(0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 9000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}

apiCase([
  'DocumentDropEditProviderMetadata.providedDropEditKinds', 'DocumentDropEditProviderMetadata.dropMimeTypes',
  'DocumentPasteProviderMetadata.providedPasteEditKinds', 'DocumentPasteProviderMetadata.copyMimeTypes',
  'DocumentPasteProviderMetadata.pasteMimeTypes',
  'DocumentPasteEditProvider.prepareDocumentPaste', 'DocumentPasteEditProvider.provideDocumentPasteEdits',
  'DocumentPasteEditProvider.resolveDocumentPasteEdit', 'DocumentPasteEditContext.only',
  'DocumentPasteEditContext.triggerKind', 'DocumentPasteTriggerKind.PasteAs', 'DocumentPasteEdit.kind',
  'DocumentPasteEdit.yieldTo', 'DocumentPasteEdit.insertText', 'DocumentPasteEdit.additionalEdit',
  'DocumentDropOrPasteEditKind.contains', 'DocumentDropEditProvider.provideDocumentDropEdits',
  'DocumentDropEditProvider.resolveDocumentDropEdit', 'DocumentDropEdit.title', 'DocumentDropEdit.insertText',
  'DocumentDropEdit.additionalEdit', 'DataTransfer.get', 'DataTransfer.set', 'DataTransferItem.asString',
  'DataTransferItem.value', 'DataTransferItem.asFile', 'DataTransferFile.name', 'DataTransferFile.uri',
  'DataTransferFile.data'
], 'copy, paste and drop providers round-trip real VS Code values, file data, additional edits and resolution', () => isolated(async () => {
  const host = require('./src-tauri/extension-host/host.cjs');
  process.removeAllListeners('uncaughtException');
  const vs = require('vscode');
  const { LanguageFeatureRegistry } = await import('./src/vs/editor/common/languageFeatureRegistry.ts');
  const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
  const { VSDataTransfer, createFileDataTransferItem, createStringDataTransferItem } = await import('./src/vs/base/common/dataTransfer.ts');
  const { registerDesktopLanguageProvider } = await import('./src/vs/workbench/contrib/extensions/browser/desktopLanguageProviders.ts');
  const { resolveTransferFile } = await import('./src/vs/workbench/contrib/extensions/browser/desktopTransferProviders.ts');
  const token = CancellationToken.None;
  const model = {
    uri: URI.file('/project/test.py'), getLanguageId: () => 'python', getVersionId: () => 3,
    isTooLargeForSyncing: () => false, isDisposed: () => false
  };
  await host.handleMessage({ id: 1, type: 'documentOpened', params: {
    uri: model.uri.toString(), languageId: 'python', version: 3, text: 'copy'
  } });
  const kind = vs.DocumentDropOrPasteEditKind.Text.append('test');
  const mime = 'application/x-sidex-test';
  const original = { source: 'copy' };
  let provided;
  let reads = 0;
  let fileId;
  let resolved = 0;
  vs.languages.registerDocumentPasteEditProvider('python', {
    async prepareDocumentPaste(doc, ranges, data) {
      assert(ranges[0] instanceof vs.Range);
      assert.equal(ranges[0].end.character, 4);
      assert.equal(await data.get('TEXT/plain').asString(), 'copy');
      data.set(mime, new vs.DataTransferItem(original));
    },
    provideDocumentPasteEdits(doc, ranges, data, context) {
      assert.equal(data.get(mime).value, original);
      assert(context.only.contains(kind));
      assert.equal(context.triggerKind, vs.DocumentPasteTriggerKind.PasteAs);
      provided = new vs.DocumentPasteEdit('initial', 'Test paste', kind);
      provided.link = provided;
      provided.yieldTo = [vs.DocumentDropOrPasteEditKind.Text];
      return [provided];
    },
    resolveDocumentPasteEdit(edit) {
      assert.equal(edit, provided);
      resolved++;
      edit.insertText = new vs.SnippetString('paste($1)');
      edit.additionalEdit = new vs.WorkspaceEdit();
      edit.additionalEdit.insert(vs.Uri.file('/project/other.py'), new vs.Position(1, 3), 'import foo');
      return edit;
    }
  }, { copyMimeTypes: [mime], pasteMimeTypes: [mime], providedPasteEditKinds: [kind] });
  vs.languages.registerDocumentDropEditProvider('python', {
    async provideDocumentDropEdits(doc, position, data) {
      assert(position instanceof vs.Position);
      assert.equal(position.character, 4);
      assert.equal(reads, 0);
      assert.equal(await data.get('IMAGE/PNG').asString(), '');
      const files = Array.from(data, ([, item]) => item.asFile());
      assert.deepEqual(files.map(file => file.name), ['a.png', 'b.png']);
      assert.equal(files[0].uri.fsPath, '/project/a.png');
      assert.deepEqual(Array.from(await files[0].data()), [0, 127, 255]);
      assert.deepEqual(Array.from(await files[0].data()), [0, 127, 255]);
      assert.equal(reads, 1);
      const edit = new vs.DocumentDropEdit('image', 'Drop image', kind);
      edit.link = edit;
      edit.file = files[0];
      return edit;
    },
    resolveDocumentDropEdit(edit) {
      assert.equal(edit.link, edit);
      edit.additionalEdit = new vs.WorkspaceEdit();
      edit.additionalEdit.createFile(vs.Uri.file('/project/new.png'), { contents: edit.file });
      edit.insertText = 'resolution can only change additionalEdit';
      return edit;
    }
  }, { dropMimeTypes: ['image/*'], providedDropEditKinds: [kind] });

  const features = { documentPasteEditProvider: new LanguageFeatureRegistry(), documentDropEditProvider: new LanguageFeatureRegistry() };
  const request = async (type, params) => {
    const result = await host.handleMessage({ id: 2, sidexWindowId: 'origin', type, params: JSON.parse(JSON.stringify(params)) });
    if (result.error) throw Error(result.error);
    return JSON.parse(JSON.stringify(result)).result;
  };
  host._requestWorkbench = async (type, params) => {
    assert.equal(type, 'resolveTransferFile');
    assert.equal(params.windowId, 'origin');
    fileId = params.id;
    return resolveTransferFile(fileId);
  };
  const registrations = Object.entries(host._providerCapabilities()).map(([kind, [entry]]) =>
    registerDesktopLanguageProvider(kind, entry, features, request));
  const [paste] = features.documentPasteEditProvider.ordered(model);
  const [drop] = features.documentDropEditProvider.ordered(model);
  assert.deepEqual(drop.dropMimeTypes, ['image/*']);
  assert.deepEqual(paste.copyMimeTypes, [mime]);
  assert.deepEqual(paste.pasteMimeTypes, [mime]);
  assert.equal(drop.providedDropEditKinds[0].value, kind.value);
  assert.equal(paste.providedPasteEditKinds[0].value, kind.value);
  const ranges = [{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 5 }];
  const clipboard = new VSDataTransfer();
  clipboard.append('text/plain', createStringDataTransferItem('copy'));
  const prepared = await paste.prepareDocumentPaste(model, ranges, clipboard, token);
  assert.equal(prepared.size, 1);
  assert.equal(await prepared.get(mime).asString(), JSON.stringify(original));
  const context = { only: paste.providedPasteEditKinds[0], triggerKind: 1 };
  const session = await paste.provideDocumentPasteEdits(model, ranges, prepared, context, token);
  const edit = session.edits[0];
  assert(edit.kind.equals(context.only));
  assert(edit.yieldTo[0].kind.contains(edit.kind));
  const full = await paste.resolveDocumentPasteEdit({ ...edit }, token);
  assert.deepEqual(full.insertText, { snippet: 'paste($1)' });
  assert.equal(full.additionalEdit.edits[0].textEdit.range.startColumn, 4);
  assert.equal(full.additionalEdit.edits[0].resource.path, '/project/other.py');
  session.dispose();
  await paste.resolveDocumentPasteEdit(edit, token);
  assert.equal(resolved, 1);
  const files = new VSDataTransfer();
  files.append('image/png', createFileDataTransferItem('a.png', URI.file('/project/a.png'), async () => {
    reads++;
    return new Uint8Array([0, 127, 255]);
  }));
  files.append('image/png', createFileDataTransferItem('b.png', undefined, () => { throw Error('unused file read'); }));
  const position = { lineNumber: 1, column: 5 };
  assert.equal(await drop.provideDocumentDropEdits(model, position, files, CancellationToken.Cancelled), undefined);
  const drops = await drop.provideDocumentDropEdits(model, position, files, token);
  assert.equal(drops.edits[0].title, 'Drop image');
  const resolvedDrop = await drop.resolveDocumentDropEdit(drops.edits[0], token);
  assert.equal(resolvedDrop.insertText, 'image');
  const fileEdit = resolvedDrop.additionalEdit.edits[0];
  assert.equal(fileEdit.newResource.path, '/project/new.png');
  assert.deepEqual(Array.from((await fileEdit.options.contents).buffer), [0, 127, 255]);
  drops.dispose();
  assert.equal(reads, 1);
  assert.equal(await resolveTransferFile(fileId), undefined);
  registrations.forEach(reg => reg.dispose());
  assert.equal(features.documentDropEditProvider.has(model), false);
  assert.equal(features.documentPasteEditProvider.has(model), false);
}));

test('the editor resolves only the selected drop edit before disposing its session', () => isolated(async () => {
  const { DropIntoEditorController } = await import('./src/vs/editor/contrib/dropOrPasteInto/browser/dropIntoEditorController.ts');
  const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
  const actions = [];
  let finished;
  const editor = {
    hasModel: () => true, getModel: () => ({}), getOption: () => ({}), focus() {}, setPosition() {},
    invokeWithinContext: () => () => {}, onDidChangeModel: () => ({ dispose() {} }), onDidChangeModelContent: () => ({ dispose() {} })
  };
  const provider = {
    provideDocumentDropEdits() {
      return { edits: [{ insertText: 'first' }, { insertText: 'second' }], dispose() { actions.push('disposed'); } };
    },
    resolveDocumentDropEdit(edit, token) {
      assert.equal(token.isCancellationRequested, false);
      actions.push(edit.insertText);
      return { ...edit, additionalEdit: { edits: [] } };
    }
  };
  const controller = Object.assign(Object.create(DropIntoEditorController.prototype), {
    _languageFeaturesService: { documentDropEditProvider: { ordered: () => [provider] } },
    _dropProgressManager: { showWhile(_pos, _message, promise) { finished = promise; } },
    _postDropWidgetManager: {
      async applyEditAndShowIfNeeded(_ranges, edits, _widget, resolve) {
        const result = await resolve(edits.allEdits[1], CancellationToken.None);
        assert.deepEqual(result.additionalEdit, { edits: [] });
      }
    },
    extractDataTransferData: async () => ({ size: 1 }), getInitialActiveEditIndex: () => 1
  });
  await controller.onDropIntoEditor(editor, { lineNumber: 1, column: 1 }, { dataTransfer: {} });
  await finished;
  assert.deepEqual(actions, ['second', 'disposed']);
}));
