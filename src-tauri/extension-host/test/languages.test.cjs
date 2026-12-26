'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');

// Run the actual editor registries and the Node host in isolation, copying the
// latter so its generated vscode shim cannot affect another test or dev server.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-language-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
for (const file of fs.readdirSync(path.join(__dirname, '..')).filter(name => name.endsWith('.cjs'))) {
  fs.copyFileSync(path.join(__dirname, '..', file), path.join(dir, file));
}
const workbench = path.join(dir, 'workbench.cjs');
buildSync({
  stdin: {
    resolveDir: path.resolve(__dirname, '../../../src/vs'),
    contents: `
      export { registerLanguageProviders } from './workbench/contrib/extensions/browser/tauriLanguageProviders.ts';
      export { LanguageFeaturesService } from './editor/common/services/languageFeaturesService.ts';
      export { CommandsRegistry } from './platform/commands/common/commands.ts';
      export { VSDataTransfer, createStringDataTransferItem } from './base/common/dataTransfer.ts';
      export { CancellationToken, CancellationTokenSource } from './base/common/cancellation.ts';
      export { URI } from './base/common/uri.ts';
    `,
  },
  bundle: true, outfile: workbench, platform: 'node', format: 'cjs',
});
const wb = require(workbench);
const host = require(path.join(dir, 'host.cjs'));
const api = require('vscode');
const languageId = 'plaintext';
const uri = wb.URI.file(path.join(dir, 'demo.txt'));
const model = { uri, getLanguageId: () => languageId, getVersionId: () => 1, isTooLargeForSyncing: () => false };
const range = new api.Range(0, 1, 0, 2);
const editorRange = { startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 3 };
const position = { lineNumber: 1, column: 2 };
const token = wb.CancellationToken.None;
let id = 0;
const wire = value => JSON.parse(JSON.stringify(value));
function send(type, params) {
  return host.handleMessage(wire({ id: ++id, type, params }));
}
function connect(t, ...disposables) {
  const caps = wire(send('getProviderCapabilities', {}).result);
  const features = new wb.LanguageFeaturesService();
  const registration = wb.registerLanguageProviders(caps, features, { getModel: () => model }, async (type, params) => {
    const reply = await send(type, params);
    assert.ok(!reply.error, reply.error);
    return wire(reply.result);
  }, send);
  t.after(() => {
    registration.dispose();
    for (const disposable of disposables) disposable.dispose();
  });
  return name => features[name].ordered(model)[0];
}
send('documentOpened', { languageId, uri: uri.toString(), text: 'abc', version: 1 });

test('selector scoring respects schemes, relative roots, patterns and wildcards', () => {
  const doc = api.workspace.textDocuments[0];
  const score = selector => api.languages.match(selector, doc);
  assert.equal(score('*'), 5);
  assert.equal(score([{ language: languageId, scheme: 'file' }, '*']), 10);
  assert.equal(score({ language: 'javascript', scheme: 'file' }), 0);
  assert.equal(score({ language: languageId, pattern: '**/*.json' }), 0);
  assert.equal(score({ pattern: new api.RelativePattern(dir, '*.txt') }), 10);
  assert.equal(score({ pattern: new api.RelativePattern(path.join(dir, 'nested'), '*.txt') }), 0);
});

test('inline completion preserves context, selectors, snippet and cancellation', async t => {
  const get = connect(t, api.languages.registerInlineCompletionItemProvider(
    { language: languageId, scheme: 'file', pattern: '**/*.txt' }, {
      provideInlineCompletionItems(doc, pos, context, cancellation) {
        assert.equal(doc.getText(), 'abc');
        assert.equal(pos.character, 1);
        assert.equal(context.triggerKind, api.InlineCompletionTriggerKind.Automatic);
        if (context.selectedCompletionInfo) {
          assert.ok(context.selectedCompletionInfo.range.isEqual(range));
          return [new api.InlineCompletionItem(new api.SnippetString('abc$0'), range)];
        }
        return new Promise(resolve => cancellation.onCancellationRequested(() => resolve([])));
      },
    }));
  const provider = get('inlineCompletionsProvider');
  const items = await provider.provideInlineCompletions(model, position,
    { triggerKind: 0, selectedSuggestionInfo: { range: editorRange, text: 'b' } }, token);
  assert.deepEqual(items.items[0].insertText, { snippet: 'abc$0' });
  assert.equal(items.items[0].range.endColumn, 3);
  const source = new wb.CancellationTokenSource();
  const pending = provider.provideInlineCompletions(model, position, { triggerKind: 0 }, source.token);
  source.cancel();
  assert.equal(await pending, null);
  source.dispose();
});

test('linked editing, semantic tokens, debugger values and on-type formatting round trip', async t => {
  const legend = new api.SemanticTokensLegend(['variable']);
  const get = connect(t,
    api.languages.registerLinkedEditingRangeProvider('*', {
      provideLinkedEditingRanges: () => new api.LinkedEditingRanges([range], /abc/i),
    }),
    api.languages.registerDocumentRangeSemanticTokensProvider('*', {
      provideDocumentRangeSemanticTokens: (_doc, r) => {
        assert.ok(r.isEqual(range));
        return new api.SemanticTokens(Uint32Array.from([0, 1, 1, 0, 0]));
      },
    }, legend),
    api.languages.registerEvaluatableExpressionProvider('*', {
      provideEvaluatableExpression: () => new api.EvaluatableExpression(range, 'b'),
    }),
    api.languages.registerInlineValuesProvider('*', {
      provideInlineValues: (_doc, _r, ctx) => [new api.InlineValueText(ctx.stoppedLocation, '42')],
    }),
    api.languages.registerOnTypeFormattingEditProvider('*', {
      provideOnTypeFormattingEdits: () => [new api.TextEdit(range, 'done')],
    }, ';'));
  const linked = await get('linkedEditingRangeProvider').provideLinkedEditingRanges(model, position, token);
  assert.ok(linked.wordPattern.test('ABC'));
  assert.equal(linked.ranges[0].startColumn, 2);
  const semantic = get('documentRangeSemanticTokensProvider');
  assert.deepEqual(semantic.getLegend().tokenTypes, ['variable']);
  assert.deepEqual((await semantic.provideDocumentRangeSemanticTokens(model, editorRange, token)).data, Uint32Array.from([0, 1, 1, 0, 0]));
  const expression = await get('evaluatableExpressionProvider').provideEvaluatableExpression(model, position, token);
  assert.equal(expression.expression, 'b');
  const values = await get('inlineValuesProvider').provideInlineValues(model, editorRange, { frameId: 1, stoppedLocation: editorRange }, token);
  assert.equal(values[0].type, 'text');
  assert.equal(values[0].text, '42');
  const formatter = get('onTypeFormattingEditProvider');
  assert.deepEqual(formatter.autoFormatTriggerCharacters, [';']);
  assert.equal((await formatter.provideOnTypeFormattingEdits(model, position, ';', {}, token))[0].text, 'done');
});

test('paste and drop edits transfer data, kinds and additional text edits', async t => {
  const kind = api.DocumentDropOrPasteEditKind.Text;
  const get = connect(t,
    api.languages.registerDocumentPasteEditProvider('*', {
      prepareDocumentPaste: (_doc, _ranges, transfer) => transfer.set('x/test', new api.DataTransferItem('custom')),
      provideDocumentPasteEdits: (_doc, _ranges, transfer, context) => [
        new api.DocumentPasteEdit(transfer.get('x/test').value, 'paste', context.only),
      ],
    }, { providedPasteEditKinds: [kind], pasteMimeTypes: ['x/test'], copyMimeTypes: ['x/test'] }),
    api.languages.registerDocumentDropEditProvider('*', {
      provideDocumentDropEdits(doc, _pos, transfer) {
        const edit = new api.DocumentDropEdit(transfer.get('text/plain').value, 'drop');
        edit.additionalEdit = new api.WorkspaceEdit();
        edit.additionalEdit.replace(doc.uri, range, 'extra');
        return edit;
      },
    }, { dropMimeTypes: ['text/plain'] }));
  const transfer = new wb.VSDataTransfer();
  transfer.replace('text/plain', wb.createStringDataTransferItem('plain'));
  const paste = get('documentPasteEditProvider');
  const changes = await paste.prepareDocumentPaste(model, [editorRange], transfer, token);
  const session = await paste.provideDocumentPasteEdits(model, [editorRange], changes, { only: kind, triggerKind: 0 }, token);
  assert.equal(session.edits[0].insertText, 'custom');
  assert.equal(session.edits[0].kind.value, 'text');
  const drop = await get('documentDropEditProvider').provideDocumentDropEdits(model, position, transfer, token);
  assert.equal(drop.edits[0].insertText, 'plain');
  assert.equal(drop.edits[0].additionalEdit.edits[0].textEdit.text, 'extra');
});

test('hierarchy commands preserve the original root objects across the wire', async t => {
  const root = new api.CallHierarchyItem(5, 'root', '', api.Uri.file(uri.fsPath), range, range);
  const type = new api.TypeHierarchyItem(5, 'type', '', root.uri, range, range);
  connect(t,
    api.languages.registerCallHierarchyProvider('*', {
      prepareCallHierarchy: () => root,
      provideCallHierarchyOutgoingCalls(item) {
        assert.equal(item, root);
        return [new api.CallHierarchyOutgoingCall(item, [range])];
      },
    }),
    api.languages.registerTypeHierarchyProvider('*', {
      prepareTypeHierarchy: () => [type],
      provideTypeHierarchySupertypes(item) {
        assert.equal(item, type);
        return [item];
      },
    }));
  const onCommand = async message => {
    if (message.type !== 'executeWorkbenchCommand') return;
    const command = wb.CommandsRegistry.getCommand(message.command);
    const result = await command.handler(null, ...wire(message.args));
    send('workbenchCommandResult', { reqId: message.reqId, result });
  };
  host.on('event', onCommand);
  t.after(() => host.off('event', onCommand));
  const execute = api.commands.executeCommand;
  const [callItem] = await execute('vscode.prepareCallHierarchy', root.uri, range.start);
  const [call] = await execute('vscode.provideOutgoingCalls', callItem);
  assert.equal(call.to.uri.toString(), uri.toString());
  assert.ok(call.fromRanges[0].isEqual(range));
  const [typeItem] = await execute('vscode.prepareTypeHierarchy', root.uri, range.start);
  const [parent] = await execute('vscode.provideSupertypes', typeItem);
  assert.equal(parent.name, 'type');
});

test('setTextDocumentLanguage resolves after close/open and propagates workbench errors', async t => {
  const events = [];
  const open = api.workspace.onDidOpenTextDocument(doc => events.push('open:' + doc.languageId));
  const close = api.workspace.onDidCloseTextDocument(doc => events.push('close:' + doc.languageId));
  const onRequest = message => {
    if (message.type !== 'setTextDocumentLanguage') return;
    const { uri, languageId, requestId } = message;
    const ok = languageId === 'json';
    if (ok) {
      send('documentClosed', { uri });
      send('documentOpened', { uri, languageId, text: 'abc', version: 1 });
    }
    send('messageResponse', { requestId, value: ok ? { result: true } : { error: 'Unknown language' } });
  };
  host.on('event', onRequest);
  t.after(() => { host.off('event', onRequest); open.dispose(); close.dispose(); });
  const changed = await api.languages.setTextDocumentLanguage(api.workspace.textDocuments[0], 'json');
  assert.equal(changed.languageId, 'json');
  assert.deepEqual(events, ['close:plaintext', 'open:json']);
  await assert.rejects(api.languages.setTextDocumentLanguage(changed, 'bad'), /Unknown language/);
});
