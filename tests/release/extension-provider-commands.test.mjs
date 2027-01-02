import { apiCase } from '../vscode-api/case.mjs';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
const method = source.slice(source.indexOf('private _onExecuteWorkbenchCommand('), source.indexOf('private _getActiveEditorState('));
const convert = source.slice(source.indexOf('private _tryConvertCompletionItem('), source.indexOf('private _convertLocation('));
const range = source.slice(source.indexOf('function toVscRange('), source.indexOf('function isSyncedModelScheme('));
const bridge = transformSync(`${range}\nclass Client { ${method} ${convert} }`, { loader: 'ts' }).code;

// Exercise both RPC endpoints with a JSON round trip. Focused conversion
// tests supply raw results, then the integration test runs real commands.
function check(script) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import { URI } from './src/vs/base/common/uri.ts';
      import { CompletionItemKind, CompletionItemInsertTextRule } from './src/vs/editor/common/languages.ts';
      import { CommandsRegistry } from './src/vs/platform/commands/common/commands.ts';
      const host = require('./src-tauri/extension-host/host.cjs');
      const vs = require('vscode');
      const assert = require('node:assert/strict');
      ${bridge}
      const copy = data => JSON.parse(JSON.stringify(data));
      const calls = [];
      let response;
      const client = Object.assign(new Client(), {
        _nextId: () => 1, _getActiveEditorState: () => null,
        _send: msg => host.handleMessage(copy(msg)),
        commandService: { executeCommand: async (...args) => {
          calls.push(args);
          if (response instanceof Error) throw response;
          return response;
        } },
      });
      host.on('event', event => {
        if (event.type === 'executeWorkbenchCommand') {
          const {reqId, command, args} = copy(event);
          client._onExecuteWorkbenchCommand(reqId, command, args);
        }
      });
      const uri = vs.Uri.from({ scheme: 'memfs', authority: 'root', path: '/a b/文.ts', query: 'id=2', fragment: 'x' });
      const pos = new vs.Position(1, 4);
      const range = { startLineNumber: 2, startColumn: 5, endLineNumber: 3, endColumn: 6 };
      const execute = (name, ...rest) => vs.commands.executeCommand('vscode.execute' + name, uri, pos, ...rest);
      try {
        ${script}
        console.log('ok');
        process.exit(0);
      } catch (e) { console.error(e); process.exit(1); }
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 4500 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString(), child.stderr.toString()).toContain('ok');
  } finally { cleanupBunVscodeShim(shim.root); }
}

test('definition and reference commands use the workbench registry and return navigable locations', () => {
  check(`
    const target = URI.file('/src/a b.js');
    for (const name of ['Definition', 'TypeDefinition', 'Implementation', 'Declaration', 'Reference']) {
      response = [{ uri: target, range }];
      if (name !== 'Reference') response.push({ uri: target, range, targetSelectionRange: range, originSelectionRange: range });
      const [location, link] = await execute(name + 'Provider');
      const [id, resource, position] = calls.at(-1);
      assert.equal(id, '_execute' + name + 'Provider');
      assert.ok(resource instanceof URI);
      assert.deepEqual([resource.scheme, resource.authority, resource.path, resource.query, resource.fragment], ['memfs','root','/a b/文.ts','id=2','x']);
      assert.deepEqual(position, { lineNumber: 2, column: 5 });
      assert.ok(location instanceof vs.Location && location.uri instanceof vs.Uri);
      assert.equal(location.uri.fsPath, target.fsPath);
      assert.ok(location.range.start.isEqual(pos));
      assert.ok(location.range.end.isEqual(new vs.Position(2, 5)));
      if (name !== 'Reference') {
        assert.equal(link.targetUri.fsPath, target.fsPath);
        assert.ok(link.targetRange.isEqual(location.range) && link.targetSelectionRange.isEqual(location.range));
        assert.ok(link.originSelectionRange.start.isEqual(pos));
      }
    }
  `);
});

test('hover preserves Markdown and ranges while unrelated commands retain their own payload', () => {
  check(`
    response = [{ contents: [{ value: '**ok**', supportThemeIcons: true, baseUri: URI.file('/docs'), isTrusted: false }], range }];
    const [hover] = await execute('HoverProvider');
    assert.equal(calls[0][0], '_executeHoverProvider');
    assert.ok(hover instanceof vs.Hover && hover.contents[0] instanceof vs.MarkdownString);
    assert.equal(hover.contents[0].value, '**ok**');
    assert.ok(hover.contents[0].supportThemeIcons && hover.contents[0].baseUri instanceof vs.Uri);
    assert.equal(hover.contents[0].isTrusted, false);
    assert.ok(hover.range.start.isEqual(pos));
    response = { range, kind: 17 };
    assert.deepEqual(await vs.commands.executeCommand('custom.lookup', {line: 4}), response);
    assert.deepEqual(calls.at(-1), ['custom.lookup', {line: 4}]);
  `);
});

test('completion commands preserve snippet, replace and insert ranges, edits, kind and command', () => {
  check(`
    response = { incomplete: true, suggestions: [
      { label: 'snippet', kind: CompletionItemKind.Snippet, insertTextRules: 5, insertText: 'fn($1)',
        range: { insert: range, replace: range }, documentation: {value:'help'},
        command: { id: 'test.pick', title: 'Pick', arguments: [1] }, additionalTextEdits: [{range, text:'import'}] },
      { label: 'method', kind: CompletionItemKind.Method, range, insertText: 'call' },
    ] };
    const list = await execute('CompletionItemProvider', '.', 4);
    assert.equal(calls[0][0], '_executeCompletionItemProvider');
    assert.deepEqual(calls[0].slice(3), ['.',4]);
    assert.ok(list instanceof vs.CompletionList && list.isIncomplete);
    const [snippet, method] = list.items;
    assert.ok(snippet instanceof vs.CompletionItem && snippet.insertText instanceof vs.SnippetString);
    assert.equal(snippet.kind, vs.CompletionItemKind.Snippet);
    assert.equal(snippet.insertText.value, 'fn($1)');
    assert.ok(snippet.keepWhitespace && snippet.documentation instanceof vs.MarkdownString);
    assert.ok(snippet.range.inserting.start.isEqual(pos) && snippet.range.replacing.start.isEqual(pos));
    assert.ok(snippet.additionalTextEdits[0] instanceof vs.TextEdit);
    assert.equal(snippet.additionalTextEdits[0].newText, 'import');
    assert.deepEqual(snippet.command, { command: 'test.pick', title: 'Pick', arguments: [1] });
    assert.equal(method.kind, vs.CompletionItemKind.Method);
    assert.ok(method.textEdit instanceof vs.TextEdit && method.textEdit.range.start.isEqual(pos));
    response = null;
    assert.deepEqual((await execute('CompletionItemProvider')).items, []);
  `);
});

test('invalid provider arguments reject locally, service errors propagate and lazy commands stay discoverable', () => {
  check(`
    const before = host.listenerCount('inbound');
    await assert.rejects(vs.commands.executeCommand('vscode.executeHoverProvider', 'bad', pos), /uri/i);
    await assert.rejects(vs.commands.executeCommand('vscode.executeDefinitionProvider', uri, { line: -1, character: 0 }), /position/i);
    await assert.rejects(execute('CompletionItemProvider', 123), /trigger/i);
    await assert.rejects(execute('CompletionItemProvider', undefined, '4'), /resolve/i);
    assert.equal(calls.length, 0);
    response = new Error('service unavailable');
    await assert.rejects(execute('ReferenceProvider'), /service unavailable/);
    assert.equal(host.listenerCount('inbound'), before);
    const extensionPath = process.env.SIDEX_BUN_SHIM_DIR;
    require('node:fs').writeFileSync(extensionPath + '/package.json', JSON.stringify({
      publisher:'test', name:'lazy', main:'test.cjs', contributes:{commands:[{command:'test.lazy'},{command:'_private'}]} }));
    host.handleMessage({id:1,type:'loadExtension',params:{extensionPath}});
    host.handleMessage({id:2,type:'getExtensionState',params:{workbenchCommands:true}});
    CommandsRegistry.registerCommand('editor.action.rename', () => {});
    CommandsRegistry.registerCommand('_executeHoverProvider', () => {});
    const commands = await vs.commands.getCommands(true);
    assert.ok(commands.includes('vscode.executeCompletionItemProvider') && commands.includes('test.lazy'));
    assert.ok(commands.includes('editor.action.rename'));
    assert.ok(!commands.includes('_private') && !commands.includes('_executeHoverProvider'));
    CommandsRegistry.registerCommand('editor.action.new', () => {});
    const allCommands = await vs.commands.getCommands();
    assert.ok(allCommands.includes('editor.action.new') && allCommands.includes('_executeHoverProvider'));
    assert.equal(vs.extensions.getExtension('test.lazy').isActive, false);
  `);
});

test('real workbench language services answer extension commands without bypassing native TypeScript priority', () => {
  check(`
    globalThis.window = globalThis;
    globalThis.location = new URL('tauri://localhost/');
    globalThis.document = Object.assign(new EventTarget(), { hasFocus: () => true });
    globalThis.addEventListener = globalThis.removeEventListener = () => {};
    await import('./src/vs/editor/contrib/gotoSymbol/browser/goToSymbol.ts');
    await import('./src/vs/editor/contrib/hover/browser/getHover.ts');
    await import('./src/vs/editor/contrib/suggest/browser/suggest.ts');
    const { CommandService } = await import('./src/vs/workbench/services/commands/common/commandService.ts');
    const { LanguageFeaturesService } = await import('./src/vs/editor/common/services/languageFeaturesService.ts');
    const { Position } = await import('./src/vs/editor/common/core/position.ts');
    const features = new LanguageFeaturesService();
    const resource = vs.Uri.file('/project/demo.ts');
    const model = {
      uri: URI.file(resource.fsPath), isTooLargeForSyncing: () => false, getLanguageId: () => 'typescript',
      validatePosition: p => Position.lift(p), getWordAtPosition: () => null
    };
    const services = Object.assign(features, {
      invokeFunction: (fn, ...args) => fn({get: () => services}, ...args),
      getModel: uri => uri.toString() === model.uri.toString() ? model : undefined,
      createModelReference: async () => ({object: {textEditorModel: model}, dispose() {}}),
    });
    client.commandService = new CommandService(services, {
      activationEventIsDone: () => true, whenInstalledExtensionsRegistered: async () => true,
    }, { trace() {} });
    for (const name of ['Definition', 'TypeDefinition', 'Implementation', 'Declaration', 'Reference', 'Hover', 'CompletionItem']) {
      assert.ok(CommandsRegistry.getCommand('_execute' + name + 'Provider'));
    }
    let fallback = 0;
    features.definitionProvider.register('typescript', {
      _sideXNativeDefinition: true, provideDefinition: () => [{ uri: model.uri, range }]
    });
    features.definitionProvider.register('typescript', { provideDefinition: () => { fallback++; return []; } });
    features.hoverProvider.register('typescript', {
      provideHover: (doc, position) => ({ contents: [{ value: position.toString() }], range })
    });
    features.completionProvider.register('typescript', {
      provideCompletionItems: (doc, position, context) => ({
        suggestions: [{ label: 'fn', insertText: 'fn' + context.triggerCharacter, kind: CompletionItemKind.Function }]
      }),
      resolveCompletionItem: () => ({ detail: 'resolved' })
    });
    const run = (name, ...args) => vs.commands.executeCommand('vscode.execute' + name + 'Provider', resource, pos, ...args);
    const [definition] = await run('Definition');
    assert.equal(definition.uri.fsPath, resource.fsPath);
    assert.equal(fallback, 0);
    const [hover] = await run('Hover');
    assert.equal(hover.contents[0].value, new Position(2, 5).toString());
    const [item] = (await run('CompletionItem', '.', 1)).items;
    assert.equal(item.detail, 'resolved');
    assert.equal(item.insertText, 'fn.');
    assert.equal(item.kind, vs.CompletionItemKind.Function);
    assert.ok(item.range.inserting.start.isEqual(pos));
    client.commandService.dispose();
  `);
});

apiCase([
  'CompletionItemProvider.provideCompletionItems', 'CompletionItem.kind', 'CompletionItemKind.Function',
  'CompletionItem.insertText', 'SnippetString.value', 'CompletionItem.range'
], 'extension suggestions survive the trip through the internal Monaco completion model', () => {
  check(`
    vs.languages.registerCompletionItemProvider('typescript', {
      provideCompletionItems() {
        const item = new vs.CompletionItem('invoke', vs.CompletionItemKind.Function);
        item.insertText = new vs.SnippetString('invoke($1)');
        item.range = new vs.Range(1,4,2,5);
        return [item];
      },
    });
    const wire = await new Promise(resolve => {
      host.on('event', e => { if (e.id === 91) resolve(copy(e.result)); });
      host.handleMessage({id:91,type:'provideCompletionItems',params:{uri:uri.toString(),languageId:'typescript',position:pos}});
    });
    const suggestion = client._tryConvertCompletionItem(wire.items[0]);
    assert.equal(suggestion.kind, CompletionItemKind.Function);
    response = { suggestions: [suggestion] };
    const [item] = (await execute('CompletionItemProvider')).items;
    assert.equal(item.kind, vs.CompletionItemKind.Function);
    assert.ok(item.insertText instanceof vs.SnippetString);
    assert.equal(item.insertText.value, 'invoke($1)');
    assert.ok(item.range.start.isEqual(pos));
  `);
});

test('formatting commands validate VS Code arguments and preserve text edits, EOL and missing results', () => {
  check(`
    const opts = {tabSize: 2, insertSpaces: true, trimTrailingWhitespace: true};
    const selection = new vs.Range(1, 4, 2, 5);
    const run = (name, ...args) => vs.commands.executeCommand('vscode.executeFormat' + name + 'Provider', uri, ...args);
    const formats = [
      ['Document', [opts], [opts]],
      ['Range', [selection, opts], [range, opts]],
      ['OnType', [pos, ';', opts], [{lineNumber: 2, column: 5}, ';', opts]]
    ];
    response = [{range, text:'formatted', eol:1}, {range, text:'', eol:0}];
    for (const [name, args, expected] of formats) {
      const [edit, remove] = await run(name, ...args);
      const [id, resource, ...actual] = calls.at(-1);
      assert.equal(id, '_executeFormat' + name + 'Provider');
      assert.ok(URI.isUri(resource));
      assert.equal(resource.path, uri.path);
      assert.deepEqual(actual, expected);
      assert.ok(edit instanceof vs.TextEdit && edit.range.isEqual(selection));
      assert.equal(edit.newText, 'formatted');
      assert.equal(edit.newEol, vs.EndOfLine.CRLF);
      assert.equal(remove.newText, '');
      assert.equal(remove.newEol, vs.EndOfLine.LF);
    }
    await assert.rejects(run('Range', pos), /range/i);
    await assert.rejects(run('OnType', pos, 42), /trigger/i);
    await assert.rejects(run('OnType', undefined, ';'), /position/i);
    assert.equal(calls.length, 3);
    response = null;
    assert.equal(await run('Document'), undefined);
    response = [];
    assert.deepEqual(await run('Document'), []);
    response = new Error('formatter failed');
    await assert.rejects(run('Document'), /formatter failed/);
    const names = await vs.commands.getCommands();
    for (const [name] of formats) assert.ok(names.includes('vscode.executeFormat' + name + 'Provider'));
  `);
});

test('extension formatting commands invoke the registered document, range and on-type services', () => {
  check(`
    globalThis.window = globalThis;
    globalThis.location = new URL('tauri://localhost/');
    globalThis.document = Object.assign(new EventTarget(), { hasFocus: () => true });
    globalThis.addEventListener = globalThis.removeEventListener = () => {};
    globalThis.MouseEvent ??= class extends Event {};
    await import('./src/vs/editor/contrib/format/browser/format.ts');
    const { LanguageFeaturesService } = await import('./src/vs/editor/common/services/languageFeaturesService.ts');
    const features = new LanguageFeaturesService();
    const model = {
      uri: URI.file('/repo/a.ts'), isTooLargeForSyncing: () => false, getLanguageId: () => 'typescript',
      getOptions: () => ({tabSize: 4, insertSpaces:true}),
    };
    const services = Object.assign(features, {
      createModelReference: async () => ({object:{textEditorModel:model}, dispose() {}}),
      computeMoreMinimalEdits: async (uri, edits) => edits
    });
    client.commandService.executeCommand = async (id, ...args) =>
      CommandsRegistry.getCommand(id).handler({get: () => services}, ...args);
    features.documentFormattingEditProvider.register('typescript', {
      provideDocumentFormattingEdits: (_, opts) => [{range, text:'document-' + opts.tabSize}]
    });
    features.documentRangeFormattingEditProvider.register('typescript', {
      provideDocumentRangeFormattingEdits: (_, selection) => [{range:selection, text:'selection-' + selection.endColumn}]
    });
    features.onTypeFormattingEditProvider.register('typescript', {
      autoFormatTriggerCharacters: [';'],
      provideOnTypeFormattingEdits: (_, position, ch) => [{range, text:ch + position.column}]
    });
    const run = async (name, ...args) =>
      (await vs.commands.executeCommand('vscode.executeFormat' + name + 'Provider', vs.Uri.file(model.uri.fsPath), ...args))?.[0]?.newText;
    assert.equal(await run('Document'), 'document-4');
    assert.equal(await run('Range', new vs.Range(1,4,2,5)), 'selection-6');
    assert.equal(await run('OnType', pos, ';'), ';5');
    assert.equal(await run('OnType', pos, 'x'), undefined);
  `);
});
