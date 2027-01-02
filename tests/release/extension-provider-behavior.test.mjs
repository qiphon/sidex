import { expect } from 'bun:test';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Exercise the real extension API and the responses which cross the worker IPC boundary.
async function exercise(run) {
  const host = require('./src-tauri/extension-host/host.cjs');
  const vs = globalThis.__sidex_vscode_shim__;
  const assert = require('node:assert/strict');
  const uri = vs.Uri.file('/workspace/test.py'), languageId = 'python';
  const range = new vs.Range(0, 0, 0, 3);
  const base = { uri: uri.toString(), languageId, version: 1, position: { line: 0, character: 1 } };
  const copy = value => JSON.parse(JSON.stringify(value));
  let seq = 0;
  const send = (type, args = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    const receive = msg => {
      if (msg.id !== id) return;
      host.off('event', receive);
      if (msg.error) reject(new Error(msg.error));
      else resolve(copy(msg).result);
    };
    host.on('event', receive);
    const response = host.handleMessage({ id, type, params: copy({ ...base, ...args }) });
    if (response) Promise.resolve(response).then(receive, reject);
  });
  await send('documentOpened', { text: 'foo()\nfoo()' });
  await run({ assert, vs, uri, range, copy, send, lang: vs.languages });
  console.log('verified');
}

function worker(run) {
  const shim = prepareBunVscodeShim();
  try {
    const script = 'process.removeAllListeners("uncaughtException"); await (' + exercise.toString() + ')(' + run.toString() + '); process.exit(0);';
    const result = Bun.spawnSync([process.execPath, '--no-install', '-e', script], {
      timeout: 6000, env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString(), result.stderr.toString()).toContain('verified');
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}

apiCase(['DefinitionProvider.provideDefinition', 'ImplementationProvider.provideImplementation', 'DeclarationProvider.provideDeclaration',
  'TypeDefinitionProvider.provideTypeDefinition', 'LocationLink.originSelectionRange', 'LocationLink.targetUri',
  'LocationLink.targetRange', 'LocationLink.targetSelectionRange'],
'definition services preserve both Locations and the source and target selections of links', () => worker(async ({ assert, vs, uri, range, copy, send, lang }) => {
  const target = vs.Uri.parse('mem://lib/function.py');
  for (const method of ['Definition', 'Implementation', 'Declaration', 'TypeDefinition']) {
    const callback = 'provide' + method;
    const registration = lang['register' + method + 'Provider']('python', {
      async [callback](doc, pos, token) {
        assert.equal(doc.uri.toString(), uri.toString());
        assert(pos instanceof vs.Position && pos.character === 1);
        assert.equal(token.isCancellationRequested, false);
        if (method === 'Definition') return new vs.Location(target, range);
        return [{ targetUri: target, targetRange: range, originSelectionRange: range, targetSelectionRange: range }];
      }
    });
    const [result] = await send(callback);
    assert.equal(result.uri, target.toString());
    assert.deepEqual(result.range, copy(range));
    if (method !== 'Definition') {
      assert.deepEqual(result.originSelectionRange, copy(range));
      assert.deepEqual(result.targetSelectionRange, copy(range));
    }
    registration.dispose();
    assert.equal(await send(callback), null);
  }
}));

apiCase(['DocumentHighlightProvider.provideDocumentHighlights', 'DocumentHighlight.kind', 'DocumentHighlight.range',
  'DocumentSymbolProvider.provideDocumentSymbols', 'DocumentSymbol.children', 'DocumentSymbol.selectionRange',
  'SelectionRangeProvider.provideSelectionRanges', 'SelectionRange.parent', 'SelectionRange.range',
  'FoldingRangeProvider.provideFoldingRanges', 'FoldingRange.start', 'FoldingRange.end', 'FoldingRange.kind'],
'outline, highlights, folding and selection preserve typed positions and nested ranges', () => worker(async ({ assert, vs, range, copy, send, lang }) => {
  const span = new vs.Range(0, 0, 1, 5);
  lang.registerDocumentHighlightProvider('python', {
    provideDocumentHighlights: () => [new vs.DocumentHighlight(range, vs.DocumentHighlightKind.Write)]
  });
  const [mark] = await send('provideDocumentHighlight');
  assert.equal(mark.kind, vs.DocumentHighlightKind.Write);
  assert.deepEqual(mark.range, copy(range));
  lang.registerDocumentSymbolProvider('python', {
    provideDocumentSymbols() {
      const group = new vs.DocumentSymbol('Group', '', vs.SymbolKind.Class, span, range);
      group.children.push(new vs.DocumentSymbol('foo', '()', vs.SymbolKind.Method, range, range));
      return [group];
    }
  });
  const [symbol] = await send('provideDocumentSymbols');
  assert.equal(symbol.children[0].name, 'foo');
  assert.deepEqual(symbol.selectionRange, copy(range));
  lang.registerFoldingRangeProvider('python', {
    provideFoldingRanges: () => [new vs.FoldingRange(0, 1, vs.FoldingRangeKind.Region)]
  });
  const [fold] = await send('provideFoldingRanges');
  assert.deepEqual(fold, { start: 0, end: 1, kind: vs.FoldingRangeKind.Region });
  lang.registerSelectionRangeProvider('python', {
    provideSelectionRanges(doc, positions) {
      assert(positions[0] instanceof vs.Position);
      return positions.map(() => new vs.SelectionRange(range, new vs.SelectionRange(span)));
    }
  });
  const results = await send('provideSelectionRanges', { positions: [range.start, range.end] });
  assert.equal(results.length, 2);
  assert.deepEqual(results[1], copy({ range, parent: { range: span } }));
}));

apiCase(['RenameProvider.prepareRename', 'RenameProvider.provideRenameEdits'],
'rename preparation and cross-file edits preserve the requested symbol and replacement', () => worker(async ({ assert, vs, uri, range, copy, send, lang }) => {
  const other = vs.Uri.file('/workspace/another.py');
  lang.registerRenameProvider('python', {
    prepareRename(doc, pos) { return { range, placeholder: doc.getText(doc.getWordRangeAtPosition(pos)) }; },
    provideRenameEdits(doc, pos, name, token) {
      assert.equal(token.isCancellationRequested, false);
      const edit = new vs.WorkspaceEdit();
      edit.replace(doc.uri, range, name);
      edit.replace(other, range, name);
      return edit;
    }
  });
  assert.deepEqual(await send('prepareRename'), copy({ range, placeholder: 'foo' }));
  const { edits } = await send('provideRename', { newName: 'bar' });
  assert.deepEqual(edits, [uri, other].map(target => ({ uri: target.toString(), range: copy(range), newText: 'bar' })));
}));

apiCase(['DocumentSemanticTokensProvider.provideDocumentSemanticTokens', 'DocumentSemanticTokensProvider.provideDocumentSemanticTokensEdits',
  'SemanticTokensEdits.edits', 'SemanticTokensEdits.resultId', 'SemanticTokensEdit.start', 'SemanticTokensEdit.deleteCount', 'SemanticTokensEdit.data'],
'semantic token deltas reference the exact previous result and can switch back to full arrays', () => worker(async ({ assert, vs, send, lang }) => {
  globalThis.window = globalThis;
  globalThis.location = new URL('tauri://localhost/');
  globalThis.document = Object.assign(new EventTarget(), {hasFocus:()=>true});
  globalThis.addEventListener = globalThis.removeEventListener = () => {};
  globalThis.MouseEvent = class extends Event {};
  const { URI } = await import('./src/vs/base/common/uri.ts');
  const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
  const { registerDesktopLanguageProvider } = await import('./src/vs/workbench/contrib/extensions/browser/desktopLanguageProviders.ts');
  const data = new Uint32Array([0,0,3,0,0]);
  lang.registerDocumentSemanticTokensProvider('python', {
    provideDocumentSemanticTokens() { return new vs.SemanticTokens(data, 'first'); },
    provideDocumentSemanticTokensEdits(doc, previous, token) {
      assert.equal(token.isCancellationRequested, false);
      if (previous === 'first') return new vs.SemanticTokensEdits([new vs.SemanticTokensEdit(2, 1, Uint32Array.of(2))], 'next');
      assert.equal(previous, 'next');
      return new vs.SemanticTokens(data, 'full');
    }
  }, new vs.SemanticTokensLegend(['class'], []));
  const [entry] = (await send('getProviderCapabilities')).semanticTokens;
  let provider;
  registerDesktopLanguageProvider('semanticTokens', entry, { documentSemanticTokensProvider: {
    register(selector, service) { provider = service; }
  } }, send);
  const model = { uri: URI.file('/workspace/test.py'), getLanguageId: () => 'python', getVersionId: () => 1, isDisposed: () => false };
  const provide = id => provider.provideDocumentSemanticTokens(model, id, CancellationToken.None);
  const first = await provide(null);
  assert.deepEqual(first, { data, resultId: 'first' });
  const next = await provide(first.resultId);
  assert.deepEqual(next, { resultId: 'next', edits: [{ start: 2, deleteCount: 1, data: Uint32Array.of(2) }] });
  assert.deepEqual(await provide(next.resultId), { data, resultId: 'full' });
}));

apiCase(['DocumentRangeFormattingEditProvider.provideDocumentRangesFormattingEdits'],
'multiple selections use the formatter batch callback once, preserving each distinct range', () => worker(async ({ assert, vs, range, send, lang }) => {
  let calls = 0;
  lang.registerDocumentRangeFormattingEditProvider('python', {
    provideDocumentRangeFormattingEdits() { throw new Error('unexpected single selection'); },
    provideDocumentRangesFormattingEdits(doc, spans, options) {
      calls++;
      assert(spans.every(r => r instanceof vs.Range));
      assert.equal(options.tabSize, 3);
      return spans.map(r => vs.TextEdit.replace(r, String(r.start.line)));
    }
  });
  const [entry] = (await send('getProviderCapabilities')).rangeFormatting;
  assert.equal(entry.supportsRanges, true);
  const edits = await send('provideRangeFormatting', { providerId: entry.providerId, ranges: [range, new vs.Range(1, 0, 1, 3)], options: { tabSize: 3 } });
  assert.equal(calls, 1);
  assert.deepEqual(edits.map(e => e.newText), ['0', '1']);
}));

apiCase(['CodeLensProvider.provideCodeLenses', 'CodeLensProvider.resolveCodeLens', 'CompletionItemProvider.resolveCompletionItem',
  'CodeActionProvider.resolveCodeAction', 'DocumentLinkProvider.provideDocumentLinks', 'DocumentLinkProvider.resolveDocumentLink',
  'InlayHintsProvider.provideInlayHints', 'InlayHintsProvider.resolveInlayHint'],
'only the selected lazy item is resolved, with original object identity, cancellation and release', () => worker(async ({ assert, vs, uri, range, send, lang }) => {
  for (const [kind, method, resolve, make, update, check] of [
    ['CodeLens', 'provideCodeLenses', 'resolveCodeLens', () => new vs.CodeLens(range),
      item => item.command = { command: 'test', title: 'Run' }, item => item.command.title === 'Run'],
    ['DocumentLink', 'provideDocumentLinks', 'resolveDocumentLink', () => new vs.DocumentLink(range),
      item => item.target = uri, item => item.target === uri.toString()],
    ['InlayHints', 'provideInlayHints', 'resolveInlayHint', () => new vs.InlayHint(range.end, 'foo'),
      item => item.tooltip = 'more', item => item.tooltip === 'more'],
    ['CodeActions', 'provideCodeActions', 'resolveCodeAction', () => new vs.CodeAction('Fix'),
      item => { item.edit = new vs.WorkspaceEdit(); item.edit.replace(uri, range, 'bar'); }, item => item.edit.edits[0].newText === 'bar'],
    ['CompletionItem', 'provideCompletionItems', 'resolveCompletionItem', () => new vs.CompletionItem('foo'),
      item => item.detail = 'doc', item => item.detail === 'doc'],
  ]) {
    const original = [make(), make()];
    original[1].secret = original;
    let calls = 0;
    const registration = lang['register' + kind + 'Provider']('python', {
      [method]() { return original; },
      [resolve](item, token) {
        assert.equal(item, original[1]);
        assert.equal(token.isCancellationRequested, false);
        calls++;
        update(item);
        return item;
      }
    });
    const result = await send(method, { range });
    const wire = (result.items ?? result)[1];
    assert.ok(wire, kind);
    assert.equal(calls, 0);
    assert.ok(wire.resolveHandle, kind);
    const request = () => send('desktopLanguageFeature', { action: 'resolveItem', ...wire.resolveHandle, requestId: 'resolve' });
    assert.ok(check(await request()), kind);
    assert.equal(calls, 1);
    await send('desktopLanguageFeature', { action: 'release', sessionId: wire.resolveHandle.sessionId });
    assert.equal(await request(), undefined);
    assert.equal(calls, 1);
    registration.dispose();
  }
}));

apiCase(['CodeLensProvider.provideCodeLenses', 'CodeLensProvider.resolveCodeLens', 'CancellationToken.onCancellationRequested',
  'DocumentRangeFormattingEditProvider.provideDocumentRangesFormattingEdits'],
'desktop registry routes cancellation and disposal back to the original lens list and exposes batch formatting only when supported',
() => worker(async ({ assert, vs, range, send, lang }) => {
  const { transform } = await import('esbuild');
  const { URI } = await import('./src/vs/base/common/uri.ts');
  const { raceCancellation } = await import('./src/vs/base/common/async.ts');
  const { CancellationTokenSource, CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
  const { generateUuid } = await import('./src/vs/base/common/uuid.ts');
  const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
  const methods = ['_registerProviderKind', '_languageListDisposer', 'async _resolveLanguageItem', 'async _provideCodeLenses'].map(name => {
    const start = source.indexOf('\tprivate ' + name + '(');
    assert(start >= 0);
    return source.slice(start, source.indexOf('\n\t}', start) + 3);
  });
  const { code } = await transform('class Host { ' + methods.join('\n') + ' }', { loader: 'ts' });
  const bridge = new Function('generateUuid', 'raceCancellation', 'toVscRange', code + ';return new Host();')(
    generateUuid, raceCancellation, r => r);
  let lensProvider, cancelled = false, count = 0;
  const formatters = [];
  bridge.languageFeatures = {
    codeLensProvider: { register(_selector, value) { lensProvider = value; } },
    documentRangeFormattingEditProvider: { register(_selector, value) { formatters.push(value); } }
  };
  bridge._request = send;
  bridge._send = msg => send(msg.type, msg.params);
  bridge._provideFormatting = (_entry, _model, _opts, _token, ranges) => ranges;
  const original = new vs.CodeLens(range);
  lang.registerCodeLensProvider('python', {
    provideCodeLenses: () => [original],
    async resolveCodeLens(lens, token) {
      assert.equal(lens, original);
      if (++count === 1) {
        return new Promise(resolve => token.onCancellationRequested(() => {
          cancelled = true;
          resolve(new vs.CodeLens(range, { title: 'Stale', command: 'stale' }));
        }));
      }
      return new vs.CodeLens(range, { title: 'Run', command: 'run', arguments: [5] });
    }
  });
  lang.registerDocumentRangeFormattingEditProvider('python', { provideDocumentRangeFormattingEdits() {} });
  lang.registerDocumentRangeFormattingEditProvider('python', { provideDocumentRangeFormattingEdits() {}, provideDocumentRangesFormattingEdits() {} });
  bridge._registerProviderKind(await send('getProviderCapabilities'), []);
  assert.equal(formatters[0].provideDocumentRangesFormattingEdits, undefined);
  assert.deepEqual(formatters[1].provideDocumentRangesFormattingEdits({}, [1, 2], {}, CancellationToken.None), [1, 2]);
  const model = { uri: URI.file('/workspace/test.py'), getVersionId: () => 1, getLanguageId: () => 'python' };
  const list = await lensProvider.provideCodeLenses(model, CancellationToken.None);
  const [item] = list.lenses;
  const sourceToken = new CancellationTokenSource();
  const pending = lensProvider.resolveCodeLens(model, item, sourceToken.token);
  sourceToken.cancel();
  assert.equal((await pending).command, undefined);
  assert(cancelled);
  const full = await lensProvider.resolveCodeLens(model, item, CancellationToken.None);
  assert.deepEqual(full.command, { title: 'Run', id: 'run', arguments: [5] });
  list.dispose();
  assert.equal((await lensProvider.resolveCodeLens(model, item, CancellationToken.None)).command, undefined);
  assert.equal(count, 2);
}));
