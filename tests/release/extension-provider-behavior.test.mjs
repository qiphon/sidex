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

apiCase(['CodeActionKind.Empty','CodeActionKind.Refactor','CodeActionKind.RefactorExtract','CodeActionKind.RefactorInline',
  'CodeActionKind.RefactorMove','CodeActionKind.RefactorRewrite','CodeActionKind.SourceOrganizeImports',
  'CodeAction.edit','CodeAction.diagnostics','CodeActionProviderMetadata.documentation'],
'Code action kinds, edit payload, diagnostics and provider documentation reach the workbench',()=>worker(async({assert,vs,uri,range,copy,send,lang})=>{
  const kinds=vs.CodeActionKind;
  assert.equal(kinds.Empty.value,'');
  assert(kinds.Empty.contains(kinds.Empty));
  assert(kinds.Empty.intersects(kinds.Empty));
  assert.equal(kinds.SourceOrganizeImports.value,'source.organizeImports');
  for(const suffix of ['Extract','Inline','Move','Rewrite']) {
    const child=kinds['Refactor'+suffix];
    assert(kinds.Refactor.contains(child));
    assert.equal(child.value,'refactor.'+suffix.toLowerCase());
    assert(!child.contains(kinds.Refactor));
  }
  const fix = new vs.CodeAction('Extract',kinds.RefactorExtract);
  fix.edit=new vs.WorkspaceEdit();
  fix.edit.replace(uri,range,'fixed');
  fix.diagnostics=[new vs.Diagnostic(range,'fix',vs.DiagnosticSeverity.Warning)];
  const command={title:'Docs',command:'fixture.help',arguments:['extract']};
  lang.registerCodeActionsProvider('python',{provideCodeActions:()=>[fix]},{
    providedCodeActionKinds:[kinds.RefactorExtract],documentation:[{kind:kinds.RefactorExtract,command}]
  });
  const [result]=await send('provideCodeActions',{range});
  assert.deepEqual(result.edit.edits,[{uri:uri.toString(),range:copy(range),newText:'fixed'}]);
  assert.equal(result.diagnostics[0].message,'fix');
  assert.equal(result.diagnostics[0].severity,vs.DiagnosticSeverity.Warning);
  const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
  const start = source.indexOf('private _registerProviderKind(');
  const method = source.slice(start,source.indexOf('\n\t}',start)+3);
  const bridge = new Function(new Bun.Transpiler({loader:'ts'}).transformSync('class Bridge { '+method+' }')+'return new Bridge;')();
  let registered;
  bridge.languageFeatures={codeActionProvider:{register(_selector,value){ registered=value; }}};
  bridge._registerProviderKind({codeAction:(await send('getProviderCapabilities')).codeAction},[]);
  assert.deepEqual(registered.documentation,[{kind:'refactor.extract',command:{id:'fixture.help',title:'Docs',arguments:['extract']}}]);
}));

apiCase(['CodeLens.range','CodeLens.command','CodeLens.isResolved','DocumentLink.tooltip','InlayHint.position','InlayHint.label',
  'InlayHint.tooltip','InlayHint.kind','InlayHint.textEdits','InlayHint.paddingLeft','InlayHint.paddingRight'],
'Lazy lens resolution follows command changes, link tooltips and complete hint values cross IPC',()=>worker(async({assert,vs,uri,range,copy,send,lang})=>{
  const lens=new vs.CodeLens(range);
  assert.equal(lens.isResolved,false);
  lens.command={title:'Run',command:'run'};
  assert.equal(lens.isResolved,true);
  lang.registerCodeLensProvider('python',{provideCodeLenses:()=>[lens]});
  const [item]=await send('provideCodeLenses');
  assert.deepEqual(item.range,copy(range));
  assert.deepEqual(item.command,lens.command);
  lens.command=undefined;
  assert.equal(lens.isResolved,false);
  const link=new vs.DocumentLink(range,uri);
  link.tooltip='Go';
  lang.registerDocumentLinkProvider('python',{provideDocumentLinks:()=>[link]});
  assert.equal((await send('provideDocumentLinks'))[0].tooltip,'Go');
  const hint=new vs.InlayHint(range.end,'arg',vs.InlayHintKind.Parameter);
  Object.assign(hint,{tooltip:'Parameter',textEdits:[vs.TextEdit.replace(range,'x')],paddingLeft:true,paddingRight:false});
  lang.registerInlayHintsProvider('python',{provideInlayHints:()=>[hint]});
  const [out]=await send('provideInlayHints',{range});
  assert.deepEqual(out.position,copy(range.end));
  assert.deepEqual([out.label,out.tooltip,out.kind,out.paddingLeft,out.paddingRight],['arg','Parameter',vs.InlayHintKind.Parameter,true,false]);
  assert.deepEqual(out.textEdits,[{range:copy(range),newText:'x'}]);
}));

apiCase(['ParameterInformation.documentation','SignatureInformation.label','SignatureInformation.documentation',
  'SignatureInformation.parameters','SignatureInformation.activeParameter','SignatureHelp.signatures',
  'SignatureHelp.activeSignature','SignatureHelp.activeParameter'],
'Signature help preserves active parameter per overload as well as global active parameter',()=>worker(async({assert,vs,send,lang})=>{
  const help = new vs.SignatureHelp();
  help.signatures.push(new vs.SignatureInformation('f()'));
  const selected=new vs.SignatureInformation('f(x, y)','two arguments');
  selected.parameters.push(new vs.ParameterInformation('x','one'),new vs.ParameterInformation([5,6],'two'));
  selected.activeParameter=1;
  help.signatures.push(selected);
  help.activeSignature=1;
  help.activeParameter=0;
  lang.registerSignatureHelpProvider('python',{provideSignatureHelp:()=>help},'(');
  const result=await send('provideSignatureHelp');
  assert.equal(result.activeSignature,1);
  assert.equal(result.activeParameter,0);
  assert.equal(result.signatures.length,2);
  assert.deepEqual(result.signatures[1],{label:'f(x, y)',documentation:'two arguments',
    parameters:[{label:'x',documentation:'one'},{label:[5,6],documentation:'two'}],activeParameter:1});
}));

apiCase(['EvaluatableExpression.range','InlineValueText.range','InlineValueText.text','InlineValueVariableLookup.range',
  'InlineValueVariableLookup.variableName','InlineValueVariableLookup.caseSensitiveLookup','InlineValueEvaluatableExpression.range',
  'InlineValueEvaluatableExpression.expression','InlineValueContext.frameId','InlineCompletionItem.filterText'],
'Debug evaluation and inline completions preserve frame, text, expression and filter semantics',()=>worker(async({assert,vs,range,copy,send,lang})=>{
  const inline=new vs.InlineCompletionItem('function()',range);
  inline.filterText='func';
  lang.registerInlineCompletionItemProvider('python',{provideInlineCompletionItems:()=>[inline]});
  lang.registerEvaluatableExpressionProvider('python',{provideEvaluatableExpression:()=>new vs.EvaluatableExpression(range,'x')});
  lang.registerInlineValuesProvider('python',{provideInlineValues(_doc,_where,ctx){
    assert.equal(ctx.frameId,42);
    return [new vs.InlineValueText(range,'x = 10'),new vs.InlineValueVariableLookup(range,'answer',false),
      new vs.InlineValueEvaluatableExpression(range,'x + 1')];
  }});
  const caps=await send('getProviderCapabilities');
  const ask=kind=>send('desktopLanguageFeature',{kind,providerId:caps[kind][0].providerId,action:'provide',
    requestId:kind,range,stoppedLocation:range,frameId:42});
  assert.equal((await ask('inlineCompletion'))[0].filterText,'func');
  assert.deepEqual((await ask('evaluatableExpression')).range,copy(range));
  assert.deepEqual(await ask('inlineValues'),copy([{type:'text',range,text:'x = 10'},
    {type:'variable',range,variableName:'answer',caseSensitiveLookup:false},{type:'expression',range,expression:'x + 1'}]));
}));

apiCase(['CallHierarchyItem.kind','CallHierarchyItem.tags','CallHierarchyItem.detail','CallHierarchyItem.range','CallHierarchyItem.selectionRange',
  'TypeHierarchyItem.kind','TypeHierarchyItem.tags','TypeHierarchyItem.detail','TypeHierarchyItem.uri','TypeHierarchyItem.range',
  'TypeHierarchyItem.selectionRange','SymbolInformation.kind','SymbolInformation.tags','DocumentSymbol.tags'],
'Symbol tags, kind and distinct selection survive workspace, hierarchy and outline provider conversion',()=>worker(async({assert,vs,uri,range,copy,send,lang})=>{
  const kind=vs.SymbolKind.Class;
  const tags=[vs.SymbolTag.Deprecated];
  const selection=new vs.Range(0,0,0,1);
  for(const stem of ['Call','Type']) {
    const instance=new vs[stem+'HierarchyItem'](kind,'Foo','test',uri,range,selection);
    instance.tags=tags;
    lang['register'+stem+'HierarchyProvider']('python',{['prepare'+stem+'Hierarchy']:()=>instance});
  }
  const symbol=new vs.SymbolInformation('Foo',kind,range,uri);
  symbol.tags=tags;
  lang.registerWorkspaceSymbolProvider({provideWorkspaceSymbols:()=>[symbol]});
  const outline=new vs.DocumentSymbol('Foo','test',kind,range,selection);
  outline.tags=tags;
  lang.registerDocumentSymbolProvider('python',{provideDocumentSymbols:()=>[outline]});
  const caps=await send('getProviderCapabilities');
  const ask=name=>send('desktopLanguageFeature',{kind:name,providerId:caps[name][0].providerId,action:'provide',requestId:name});
  for(const feature of ['callHierarchy','typeHierarchy']) {
    const [row]=await ask(feature);
    assert.deepEqual([row.kind,row.tags,row.detail,row.uri,row.range,row.selectionRange],[kind,tags,'test',uri.toString(),copy(range),copy(selection)]);
  }
  const [workspace]=await ask('workspaceSymbol');
  assert.deepEqual([workspace.kind,workspace.tags],[kind,tags]);
  const [dto]=await send('provideDocumentSymbols');
  assert.deepEqual(dto.tags,tags);
  const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
  const start = source.indexOf('private _convertDocumentSymbol(');
  const method = source.slice(start,source.indexOf('\n\t}',start)+3);
  const bridge = new Function('toVscRange',new Bun.Transpiler({loader:'ts'}).transformSync('class Bridge { '+method+' }')+'return new Bridge;')(r=>r);
  assert.deepEqual(bridge._convertDocumentSymbol(dto).tags,tags);
}));
