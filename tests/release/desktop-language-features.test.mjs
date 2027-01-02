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
  'CallHierarchyProvider.prepareCallHierarchy', 'CallHierarchyProvider.provideCallHierarchyIncomingCalls',
  'CallHierarchyProvider.provideCallHierarchyOutgoingCalls', 'CallHierarchyIncomingCall.from',
  'CallHierarchyOutgoingCall.to', 'CallHierarchyOutgoingCall.fromRanges', 'CallHierarchyItem.name',
  'CallHierarchyItem.uri', 'TypeHierarchyProvider.prepareTypeHierarchy',
  'TypeHierarchyProvider.provideTypeHierarchySupertypes', 'TypeHierarchyProvider.provideTypeHierarchySubtypes',
  'TypeHierarchyItem.name', 'InlineCompletionItemProvider.provideInlineCompletionItems',
  'InlineCompletionContext.triggerKind', 'InlineCompletionContext.selectedCompletionInfo',
  'InlineCompletionTriggerKind.Automatic', 'SelectedCompletionInfo.text', 'SelectedCompletionInfo.range',
  'InlineCompletionItem.insertText', 'InlineCompletionItem.range', 'InlineCompletionItem.command',
  'InlineCompletionList.items', 'CancellationToken.onCancellationRequested'
], 'desktop extensions provide inline snippets and traversable call and type trees through Monaco', () => isolated(async () => {
  const host = require('./src-tauri/extension-host/host.cjs');
  process.removeAllListeners('uncaughtException');
  const vs = require('vscode');
  const model = {
    uri: URI.file('/project/test.py'), getLanguageId: () => 'python', getVersionId: () => 3,
    isTooLargeForSyncing: () => false, isDisposed: () => false
  };
  await host.handleMessage({ id: 1, type: 'documentOpened', params: {
    uri: model.uri.toString(), languageId: 'python', version: 3, text: 'def f():\n    g()'
  } });
  const range = new vs.Range(1, 4, 1, 5);
  const root = new vs.CallHierarchyItem(vs.SymbolKind.Function, 'f', 'fn', vs.Uri.file('/project/test.py'), range, range);
  // A real provider can associate data with an item outside the public DTO.
  root.data = root;
  const child = new vs.CallHierarchyItem(vs.SymbolKind.Function, 'g', '', vs.Uri.file('/project/lib.py'), range, range);
  const parent = new vs.TypeHierarchyItem(vs.SymbolKind.Class, 'Base', '', root.uri, range, range);
  const subclass = new vs.TypeHierarchyItem(vs.SymbolKind.Class, 'Derived', '', child.uri, range, range);
  const calls = vs.languages.registerCallHierarchyProvider('python', {
    prepareCallHierarchy(doc, pos) {
      assert.equal(doc.getText(), 'def f():\n    g()');
      assert.equal(pos.line, 1);
      assert.equal(pos.character, 4);
      return root;
    },
    provideCallHierarchyIncomingCalls(item) {
      return item === child ? [new vs.CallHierarchyIncomingCall(root, [range])] : [];
    },
    provideCallHierarchyOutgoingCalls(item) {
      return item === root ? [new vs.CallHierarchyOutgoingCall(child, [range])] : [];
    }
  });
  vs.languages.registerTypeHierarchyProvider('python', {
    prepareTypeHierarchy: () => [parent],
    provideTypeHierarchySupertypes: item => item === subclass ? [parent] : [],
    provideTypeHierarchySubtypes: item => item === parent ? [subclass] : []
  });
  let sawCancel = false;
  let count = 0;
  vs.languages.registerInlineCompletionItemProvider('python', {
    provideInlineCompletionItems(doc, pos, context, token) {
      if (++count > 1) {
        return new Promise(resolve => token.onCancellationRequested(() => { sawCancel = true; resolve([]); }));
      }
      assert.equal(context.triggerKind, vs.InlineCompletionTriggerKind.Automatic);
      assert(context.selectedCompletionInfo.range instanceof vs.Range);
      assert.equal(context.selectedCompletionInfo.text, 'g');
      assert.equal(pos.character, 4);
      return new vs.InlineCompletionList([
        new vs.InlineCompletionItem(new vs.SnippetString('go($1)'), range, { title: 'Go', command: 'example.go', arguments: [1] }),
      ]);
    }
  });
  const { result: caps } = await host.handleMessage({ id: 2, type: 'getProviderCapabilities' });
  assert.deepEqual(Object.keys(caps).sort(), ['callHierarchy', 'inlineCompletion', 'typeHierarchy']);
  const { LanguageFeatureRegistry } = await import('./src/vs/editor/common/languageFeatureRegistry.ts');
  const { CancellationToken, CancellationTokenSource } = await import('./src/vs/base/common/cancellation.ts');
  const { CallHierarchyModel, CallHierarchyProviderRegistry } = await import('./src/vs/workbench/contrib/callHierarchy/common/callHierarchy.ts');
  const { TypeHierarchyModel } = await import('./src/vs/workbench/contrib/typeHierarchy/common/typeHierarchy.ts');
  const { registerDesktopLanguageProvider } = await import('./src/vs/workbench/contrib/extensions/browser/desktopLanguageProviders.ts');
  const features = { inlineCompletionsProvider: new LanguageFeatureRegistry() };
  let seq = 2;
  const request = async (type, params) => {
    const response = await host.handleMessage({ id: ++seq, type, params: JSON.parse(JSON.stringify(params)) });
    if (response.error) throw Error(response.error);
    return JSON.parse(JSON.stringify(response)).result;
  };
  const registrations = Object.entries(caps).map(([kind, [entry]]) => registerDesktopLanguageProvider(kind, entry, features, request));
  const position = { lineNumber: 2, column: 5 };
  const token = CancellationToken.None;
  const tree = await CallHierarchyModel.create(model, position, token);
  const [out] = await tree.resolveOutgoingCalls(tree.root, token);
  assert(URI.isUri(out.to.uri));
  assert.equal(out.to.uri.path, '/project/lib.py');
  assert.equal(out.fromRanges[0].startColumn, 5);
  const [incoming] = await tree.resolveIncomingCalls(out.to, token);
  assert.equal(incoming.from.name, 'f');
  const fork = tree.fork(out.to);
  tree.dispose();
  assert.equal((await fork.resolveIncomingCalls(out.to, token)).length, 1);
  fork.dispose();
  assert.deepEqual(await tree.resolveIncomingCalls(out.to, token), []);
  const types = await TypeHierarchyModel.create(model, position, token);
  const [sub] = await types.provideSubtypes(types.root, token);
  assert.equal(sub.name, 'Derived');
  assert.equal((await types.provideSupertypes(sub, token))[0].name, 'Base');
  types.dispose();
  const [inline] = features.inlineCompletionsProvider.ordered(model);
  const context = { triggerKind: 0, selectedSuggestionInfo: { text: 'g', range: out.fromRanges[0] } };
  const items = await inline.provideInlineCompletions(model, position, context, token);
  assert.deepEqual(items.items[0].insertText, { snippet: 'go($1)' });
  assert.equal(items.items[0].range.startColumn, 5);
  assert.equal(items.items[0].command.id, 'example.go');
  const cts = new CancellationTokenSource();
  const pending = inline.provideInlineCompletions(model, position, context, cts.token);
  cts.cancel();
  await pending;
  assert(sawCancel);
  calls.dispose();
  assert.equal((await host.handleMessage({ id: ++seq, type: 'getProviderCapabilities' })).result.callHierarchy, undefined);
  registrations.forEach(r => r.dispose());
  assert.equal(CallHierarchyProviderRegistry.has(model), false);
  assert.equal(features.inlineCompletionsProvider.has(model), false);
}));

test('the manual language detector reads dirty buffers, caps the sample and respects language filters', () => isolated(async () => {
  const { LanguageDetectionService } = await import('./src/vs/workbench/services/languageDetection/browser/languageDetectionWorkerServiceImpl.ts');
  const service = new LanguageDetectionService({ readFile() { throw Error('unsaved document'); } }, {
    getModel: () => ({
      isDisposed: () => false, getValueInRange: () => '#!/usr/bin/python3\n' + 'x'.repeat(8000),
      getPositionAt: offset => ({ lineNumber: 2, column: offset })
    })
  });
  let size;
  service._invoke = Promise.resolve(async (_cmd, options) => {
    size = options.content?.length;
    return options.content?.startsWith('#!') ? 'python' : undefined;
  });
  const resource = URI.parse('untitled:Untitled-1');
  assert.equal(await service.detectLanguage(resource), 'python');
  assert(size <= 4096);
  assert.equal(await service.detectLanguage(resource, ['java']), undefined);
}));

test('hierarchy actions, editor outline and language detection register in the desktop workbench', () => isolated(async () => {
  class Element extends EventTarget {
    style = {};
    classList = { add() {}, toggle() {} };
    appendChild(child) { return child; }
    append() {}
    setAttribute() {}
    remove() {}
  }
  globalThis.HTMLElement = globalThis.Element = Element;
  Object.assign(document, { createElement: () => new Element(), body: new Element(), documentElement: new Element() });
  const { CommandsRegistry } = await import('./src/vs/platform/commands/common/commands.ts');
  const { Registry } = await import('./src/vs/platform/registry/common/platform.ts');
  const { Extensions } = await import('./src/vs/workbench/common/views.ts');
  await import('./src/vs/workbench/contrib/callHierarchy/browser/callHierarchy.contribution.ts');
  await import('./src/vs/workbench/contrib/typeHierarchy/browser/typeHierarchy.contribution.ts');
  await import('./src/vs/workbench/contrib/codeEditor/browser/outline/documentSymbolsOutline.ts');
  await import('./src/vs/workbench/contrib/outline/browser/outline.contribution.ts');
  await import('./src/vs/workbench/contrib/languageDetection/browser/languageDetection.contribution.ts');
  for (const id of ['editor.showCallHierarchy', 'editor.showTypeHierarchy', 'editor.detectLanguage']) {
    assert(CommandsRegistry.getCommand(id), id);
  }
  assert(Registry.as(Extensions.ViewsRegistry).getView('outline'));
}));

test('native TypeScript hierarchy follows tsserver caller and callee spans and cancels stale sessions', () => isolated(async () => {
  const { registerTypescriptCallHierarchy } = await import('./src/vs/workbench/contrib/extensions/browser/typescriptCallHierarchy.ts');
  const { CallHierarchyModel } = await import('./src/vs/workbench/contrib/callHierarchy/common/callHierarchy.ts');
  const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
  const file = '/project/space here/test.ts';
  const model = {
    uri: URI.file(file), getLanguageId: () => 'typescript', getVersionId: () => 2,
    isTooLargeForSyncing: () => false, isDisposed: () => false
  };
  const span = line => ({ start: { line, offset: 10 }, end: { line, offset: 13 } });
  const item = (name, line) => ({ file, name, kind: 'function', span: span(line), selectionSpan: span(line) });
  const registry = registerTypescriptCallHierarchy(['typescript'], async (m, token, params) => {
    assert.equal(m, model);
    assert.equal(params.targetUri, model.uri.toString());
    assert.equal(params.offset, 10);
    if (params.direction === 'prepare') { return item('foo', 1); }
    if (params.direction === 'incoming') {
      assert.equal(params.line, 1);
      return [{ from: item('bar', 2), fromSpans: [span(2)] }];
    }
    assert.equal(params.direction, 'outgoing');
    assert.equal(params.line, 2);
    return [{ to: item('foo', 1), fromSpans: [span(2)] }];
  });
  const token = CancellationToken.None;
  const tree = await CallHierarchyModel.create(model, { lineNumber: 1, column: 10 }, token);
  assert.equal(tree.root.name, 'foo');
  const [caller] = await tree.resolveIncomingCalls(tree.root, token);
  assert.equal(caller.from.name, 'bar');
  assert.equal(caller.fromRanges[0].startLineNumber, 2);
  const [callee] = await tree.resolveOutgoingCalls(caller.from, token);
  assert.equal(callee.to.name, 'foo');
  assert.equal(callee.to.selectionRange.startColumn, 10);
  tree.dispose();
  assert.deepEqual(await tree.resolveIncomingCalls(tree.root, token), []);
  registry.dispose();
}));

test('hierarchy commands reject malformed references and tolerate valid expired sessions', () => isolated(async () => {
  const { CommandsRegistry } = await import('./src/vs/platform/commands/common/commands.ts');
  await import('./src/vs/workbench/contrib/callHierarchy/common/callHierarchy.ts');
  await import('./src/vs/workbench/contrib/typeHierarchy/common/typeHierarchy.ts');
  const r = { startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 3 };
  const item = { name: 'f', kind: 11, _sessionId: 'stale', _itemId: 'one', uri: URI.file('/repo/a.ts'), range: r, selectionRange: r };
  for (const command of ['IncomingCalls', 'OutgoingCalls', 'Supertypes', 'Subtypes']) {
    const { handler } = CommandsRegistry.getCommand('_executeProvide' + command);
    assert.deepEqual(await handler({}, item), []);
    for (const bad of [{}, null, { ...item, uri: '/file' }, { ...item, selectionRange: {} }, { ...item, _itemId: null }]) {
      await assert.rejects(handler({}, bad), /Unexpected type/);
    }
  }
}));
