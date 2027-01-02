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

test('language registrations preserve method, metadata, identity and disposal across IPC', () => isolated(async () => {
  const host = require('./src-tauri/extension-host/host.cjs');
  const vs = require('vscode');
  const legend = { tokenTypes: ['class'], tokenModifiers: [] };
  for (const [name, kind, ...args] of [
    ['LinkedEditingRange', 'linkedEditing'], ['MultiDocumentHighlight', 'multiDocumentHighlight'],
    ['OnTypeFormattingEdit', 'onTypeFormatting', ';', '}'],
    ['DocumentRangeSemanticTokens', 'semanticTokensRange', legend],
    ['EvaluatableExpression', 'evaluatableExpression'], ['InlineValues', 'inlineValues'],
    ['DocumentDropEdit', 'documentDrop', { dropMimeTypes: ['text/plain'] }],
    ['DocumentPasteEdit', 'documentPaste', { pasteMimeTypes: ['text/plain'] }]
  ]) {
    const registration = vs.languages['register' + name + 'Provider']('python', {}, ...args);
    const cap = host._providerCapabilities()[kind]?.[0];
    assert.ok(cap, kind);
    assert.equal(typeof cap.providerId, 'number');
    if (kind === 'onTypeFormatting') assert.deepEqual(cap.triggerCharacters, args);
    else if (args.length) assert.deepEqual(cap.metadata, args[0]);
    registration.dispose();
    assert.equal(host._providerCapabilities()[kind], undefined);
  }
}));

apiCase([
  'SignatureHelpProvider.provideSignatureHelp', 'SignatureHelpProviderMetadata.triggerCharacters',
  'SignatureHelpProviderMetadata.retriggerCharacters', 'SignatureHelpContext.triggerCharacter',
  'SignatureHelpContext.isRetrigger', 'SignatureHelpContext.activeSignatureHelp',
  'SignatureHelpTriggerKind.TriggerCharacter', 'ParameterInformation.label',
  'LinkedEditingRangeProvider.provideLinkedEditingRanges', 'LinkedEditingRanges.ranges',
  'LinkedEditingRanges.wordPattern', 'OnTypeFormattingEditProvider.provideOnTypeFormattingEdits',
  'FormattingOptions.tabSize', 'DocumentRangeSemanticTokensProvider.provideDocumentRangeSemanticTokens',
  'SemanticTokens.data', 'SemanticTokensLegend.tokenTypes',
  'EvaluatableExpressionProvider.provideEvaluatableExpression', 'EvaluatableExpression.expression',
  'InlineValuesProvider.provideInlineValues', 'InlineValueContext.stoppedLocation',
  'WorkspaceSymbolProvider.provideWorkspaceSymbols', 'WorkspaceSymbolProvider.resolveWorkspaceSymbol',
  'SymbolInformation.containerName', 'SymbolInformation.location', 'SymbolInformation.name'
], 'language providers handle live Monaco requests across the serialized worker boundary', () => isolated(async () => {
  const host = require('./src-tauri/extension-host/host.cjs');
  const vs = require('vscode');
  const { LanguageFeatureRegistry } = await import('./src/vs/editor/common/languageFeatureRegistry.ts');
  const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
  const { Range } = await import('./src/vs/editor/common/core/range.ts');
  const { registerDesktopLanguageProvider } = await import('./src/vs/workbench/contrib/extensions/browser/desktopLanguageProviders.ts');
  const { WorkspaceSymbolProviderRegistry } = await import('./src/vs/workbench/contrib/search/common/search.ts');
  const token = CancellationToken.None;
  const model = name => ({ uri: URI.file('/workspace/' + name), getLanguageId: () => 'python', getVersionId: () => 2,
    isTooLargeForSyncing: () => false, isDisposed: () => false });
  const primary = model('a.py'), other = model('b.py');
  let id = 0;
  const request = async (type, params) => {
    const response = await host.handleMessage({ id: ++id, type, params: JSON.parse(JSON.stringify(params)) });
    return JSON.parse(JSON.stringify(response)).result;
  };
  for (const m of [primary, other]) {
    await request('documentOpened', { uri: m.uri.toString(), languageId: 'python', version: 2, text: 'a = a;' });
  }
  const range = new vs.Range(0, 0, 0, 1);
  const lang = vs.languages;
  const legend = new vs.SemanticTokensLegend(['class'], []);
  lang.registerSignatureHelpProvider('python', {
    provideSignatureHelp(doc, pos, requestToken, context) {
      assert.equal(context.triggerCharacter, ':');
      assert.equal(context.triggerKind, vs.SignatureHelpTriggerKind.TriggerCharacter);
      assert.equal(context.isRetrigger, true);
      assert.equal(context.activeSignatureHelp.activeParameter, 1);
      const signature = new vs.SignatureInformation('f(x)');
      signature.parameters.push(new vs.ParameterInformation([2, 3], 'x'));
      return { activeParameter: 0, activeSignature: 0, signatures: [signature] };
    }
  }, { triggerCharacters: ['!'], retriggerCharacters: [':'] });
  lang.registerLinkedEditingRangeProvider('python', { provideLinkedEditingRanges: () => new vs.LinkedEditingRanges([range], /abc/i) });
  lang.registerOnTypeFormattingEditProvider('python', {
    provideOnTypeFormattingEdits(doc, pos, ch, opts) {
      assert.equal(doc.getText(), 'a = a;');
      assert.equal(pos.character, 1);
      assert.equal(opts.tabSize, 3);
      return [vs.TextEdit.replace(range, ch)];
    }
  }, ';');
  lang.registerDocumentRangeSemanticTokensProvider('python', {
    provideDocumentRangeSemanticTokens(doc, r) {
      assert.ok(r instanceof vs.Range);
      return new vs.SemanticTokens(new Uint32Array([0, 0, 1, 0, 0]));
    }
  }, legend);
  lang.registerEvaluatableExpressionProvider('python', { provideEvaluatableExpression: () => new vs.EvaluatableExpression(range, 'a') });
  lang.registerInlineValuesProvider('python', {
    provideInlineValues(doc, r, context) {
      assert.equal(context.stoppedLocation.end.character, 1);
      return [new vs.InlineValueText(range, 'a=10'), new vs.InlineValueVariableLookup(range, 'a', true),
        new vs.InlineValueEvaluatableExpression(range, 'a')];
    }
  });
  lang.registerMultiDocumentHighlightProvider('python', {
    provideMultiDocumentHighlights(doc, pos, others) {
      return [{ uri: others[0].uri, highlights: [new vs.DocumentHighlight(range, vs.DocumentHighlightKind.Write)] }];
    }
  });
  const symbol = new vs.SymbolInformation('a', vs.SymbolKind.Variable, range, vs.Uri.file('/workspace/a.py'), 'scope');
  lang.registerWorkspaceSymbolProvider({
    provideWorkspaceSymbols: query => query === 'needle' ? [symbol] : [],
    resolveWorkspaceSymbol(item) { assert.equal(item, symbol); item.name = 'resolved'; return item; }
  });
  const features = {};
  for (const name of ['signatureHelp', 'linkedEditingRange', 'onTypeFormattingEdit', 'documentRangeSemanticTokens', 'evaluatableExpression', 'inlineValues', 'multiDocumentHighlight']) {
    features[name + 'Provider'] = new LanguageFeatureRegistry();
  }
  const providers = Object.entries(JSON.parse(JSON.stringify(host._providerCapabilities()))).map(
    ([kind, [entry]]) => registerDesktopLanguageProvider(kind, entry, features, request));
  const get = name => features[name + 'Provider'].ordered(primary)[0];
  const pos = { lineNumber: 1, column: 2 }, r = new Range(1, 1, 1, 2);
  const help = get('signatureHelp');
  assert.deepEqual(help.signatureHelpTriggerCharacters, ['!']);
  assert.deepEqual(help.signatureHelpRetriggerCharacters, [':']);
  const signature = await help.provideSignatureHelp(primary, pos, token, {
    triggerCharacter: ':', triggerKind: 2, isRetrigger: true, activeSignatureHelp: { activeParameter: 1, activeSignature: 0, signatures: [] }
  });
  assert.deepEqual(signature.value.signatures[0].parameters[0].label, [2, 3]);
  signature.dispose();
  const linked = await get('linkedEditingRange').provideLinkedEditingRanges(primary, pos, token);
  assert.deepEqual(linked.ranges, [r]);
  assert.equal(linked.wordPattern.flags, 'i');
  const onType = get('onTypeFormattingEdit');
  assert.deepEqual(onType.autoFormatTriggerCharacters, [';']);
  assert.deepEqual(await onType.provideOnTypeFormattingEdits(primary, pos, ';', { tabSize: 3 }, token), [{ text: ';', range: r }]);
  const semantic = get('documentRangeSemanticTokens');
  assert.deepEqual(semantic.getLegend().tokenTypes, ['class']);
  assert.deepEqual((await semantic.provideDocumentRangeSemanticTokens(primary, r, token)).data, new Uint32Array([0, 0, 1, 0, 0]));
  assert.equal((await get('evaluatableExpression').provideEvaluatableExpression(primary, pos, token)).expression, 'a');
  const values = await get('inlineValues').provideInlineValues(primary, r, { frameId: 1, stoppedLocation: r }, token);
  assert.deepEqual(values.map(v => v.type), ['text', 'variable', 'expression']);
  const highlights = await get('multiDocumentHighlight').provideMultiDocumentHighlights(primary, pos, [other], token);
  assert.deepEqual(highlights.get(other.uri), [{ range: r, kind: 2 }]);
  const workspace = WorkspaceSymbolProviderRegistry.all().at(-1);
  const [item] = await workspace.provideWorkspaceSymbols('needle', token);
  assert.equal(item.location.uri.fsPath, '/workspace/a.py');
  assert.equal(item.containerName, 'scope');
  assert.equal((await workspace.resolveWorkspaceSymbol(item, token)).name, 'resolved');
  providers.forEach(p => p.dispose());
  assert.equal(WorkspaceSymbolProviderRegistry.all().includes(workspace), false);
}));

test('desktop extension exports, class methods and enum values match the vendored stable API', () => {
  const check = Bun.spawnSync([process.execPath, 'scripts/check-vscode-api.mjs'], { timeout: 15000 });
  assert.equal(check.exitCode, 0, check.stderr.toString());
  assert.match(check.stdout.toString(), /Checked [1-9]\d+ runtime declarations and members.*0 differences/);
}, 18000);
