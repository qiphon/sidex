import { apiCase } from '../vscode-api/case.mjs';
import { expect, test } from 'bun:test';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function exerciseHost(main) {
  const shim = prepareBunVscodeShim();
  try {
    const proc = Bun.spawnSync([process.execPath, '--no-install', '-e', `
      const assert = require('node:assert/strict');
      const host = require('./src-tauri/extension-host/host.cjs');
      const vs = require('vscode');
      const send = (type, params, id = 1) => host.handleMessage({ id, type, params });
      send('initialize', { workspaceFolders: ['/a', '/b'] });
      const scope = { uri: vs.Uri.file('/a/b.ts'), languageId: 'typescript' };
      await (${main.toString()})().catch(error => { console.error(error); process.exit(1); });
      process.exit(0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 5000 });
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
  } finally { cleanupBunVscodeShim(shim.root); }
}

apiCase([
  'workspace.getConfiguration', 'WorkspaceConfiguration.get', 'WorkspaceConfiguration.inspect',
  'WorkspaceConfiguration.update', 'workspace.onDidChangeConfiguration', 'ConfigurationChangeEvent.affectsConfiguration'
], 'configuration respects resource/language overrides and reports only affected scopes', () => {
  exerciseHost(async () => {
    const key = 'oxc.fmt.configPath';
    const config = vs.workspace.getConfiguration('oxc', scope);
    host._registerConfigurationDefaults({ contributes: { configuration: { properties: { [key]: { default: '' } } } } });
    assert.equal(config.inspect('fmt.configPath').defaultValue, '');
    const settings = { [key]: { globalValue: 'user', value: 'user' } };
    const push = path => send('setConfiguration', { scopes: [{ settings }, { folder: '/a', settings,
      languages: { typescript: { [key]: { value: path, workspaceFolderLanguageValue: path } } } }] });
    push('a');
    assert.equal(config.get('fmt.configPath'), 'a');
    assert.deepEqual(Object.keys(config), ['fmt']);
    const object = config.fmt;
    object.configPath = 'stale';
    assert.equal(config.get('fmt').configPath, 'a');
    assert.equal(config.inspect('missing'), undefined);
    const meta = config.inspect('fmt.configPath');
    assert.equal(meta.globalValue, 'user');
    assert.equal(meta.workspaceFolderLanguageValue, 'a');
    assert.deepEqual(meta.languageIds, ['typescript']);
    const changed = [];
    vs.workspace.onDidChangeConfiguration(e => changed.push([
      e.affectsConfiguration('oxc'), e.affectsConfiguration('oxc.fmt', scope),
      e.affectsConfiguration(key, scope.uri), e.affectsConfiguration(key, { ...scope, uri: vs.Uri.file('/b/b.ts') }),
    ]));
    push('b');
    push('b');
    assert.deepEqual(changed, [[true, true, false, false]]);
    await config.update('fmt.configPath', undefined, vs.ConfigurationTarget.WorkspaceFolder, true);
    assert.equal(config.get('fmt.configPath'), 'user');
    await config.update('fmt.configPath', null, true);
    assert.equal(config.get('fmt.configPath', 'fallback'), null);
  });
});

test('workspace.update awaits workbench persistence and propagates rejected writes', () => {
  exerciseHost(async () => {
    send('setConfiguration', { scopes: [{ settings: {} }], supportsConfigurationUpdate: true });
    const config = vs.workspace.getConfiguration('oxc.fmt', scope);
    const calls = [];
    host._requestWorkbench = async (kind, value) => { calls.push({kind, ...value}); return {error: 'read-only'}; };
    await assert.rejects(config.update('configPath', 'bad', true, true), /read-only/);
    assert.equal(config.get('configPath'), undefined);
    assert.deepEqual(calls, [{kind: 'updateConfiguration', key: 'oxc.fmt.configPath', value: 'bad', target: 1,
      resource: scope.uri.toString(), windowId: host._activeWindowId, languageId: 'typescript', overrideInLanguage: true}]);
  });
});

test('formatting receives the request buffer, isolated settings across awaits, and cancellation', () => {
  exerciseHost(async () => {
    const uri = scope.uri.toString();
    const params = { languageId: 'typescript', uri, version: 3, text: 'cache' };
    send('documentOpened', params);
    const config = vs.workspace.getConfiguration('oxc', vs.workspace.workspaceFolders[0]);
    const logs = [];
    vs.languages.registerDocumentFormattingEditProvider('typescript', {
      async provideDocumentFormattingEdits(doc, opts, token) {
        if (doc.getText() === 'cancel') {
          await new Promise(resolve => token.onCancellationRequested(resolve));
          logs.push(token.isCancellationRequested);
        } else {
          await Bun.sleep(doc.version === 1 ? 30 : 5);
          logs.push([doc.version, doc.getText(), config.get('fmt.configPath')]);
        }
        return [];
      }
    });
    const run = (id, text) => new Promise(resolve => {
      host.on('event', event => { if (event.id === id) resolve(event); });
      send('provideFormatting', { ...params, requestId: String(id), version: id, text, scopedSettings: { 'oxc.fmt.configPath': text } }, id);
    });
    const done = Promise.all([run(1, 'one'), run(2, 'two'), run(3, 'cancel')]);
    await Bun.sleep(1);
    send('cancelFormatting', { requestId: '3' });
    await done;
    assert.deepEqual(logs, [true, [2,'two','two'], [1,'one','one']]);
    assert.equal(config.get('fmt.configPath'), undefined);
    assert.equal(vs.workspace.textDocuments[0].getText(), 'cache');
  });
});

apiCase([
  'workspace.registerWorkspaceTimelineProvider', 'WorkspaceTimelineProvider.provideWorkspaceTimeline', 'workspace.registerTimelineProvider',
  'TimelineProvider.onDidChangeTimeline', 'TimelineItem.command', 'TimelineItem.resourceUri',
  'TimelineItem.constructor#2', 'Timeline.items', 'Timeline.cursor',
  'TimelineOptions.triggerKind'
], 'file and workspace timelines retain command arguments locally and clean up on unload', () => {
  exerciseHost(async () => {
    const changes = new vs.EventEmitter();
    const item = new vs.TimelineItem('revision', 100);
    item.command = { command: 'demo.history', arguments: [{ secret: 1 }] };
    let args;
    vs.commands.registerCommand('demo.history', value => { args = value; });
    const rpc = host._workbench;
    const timeline = vs.workspace.registerTimelineProvider('demo', 'Demo', ['file'], {
      onDidChangeTimeline: changes.event,
      provideTimeline(uri, opts, token) {
        assert.equal(uri.fsPath, scope.uri.fsPath);
        assert.equal(opts.triggerKind, vs.TimelineTriggerKind.Invoke);
        assert.equal(token.isCancellationRequested, false);
        return { items: [item], cursor: 'next' };
      }
    });
    const ws = vs.workspace.registerWorkspaceTimelineProvider('global', 'Global', {
      provideWorkspaceTimeline: () => ({ items: [new vs.TimelineItem(scope.uri, 101)] })
    });
    const [file, global] = rpc.snapshot();
    const result = await rpc.handle({ op: 'timeline', key: file.key, uri: scope.uri.toString() });
    assert.equal(result.cursor, 'next');
    assert.equal(JSON.stringify(result).includes('secret'), false);
    await rpc.handle({ op: 'timelineOpen', key: file.key, handle: result.items[0].handle });
    assert.deepEqual(args, { secret: 1 });
    const other = await rpc.handle({ op: 'timeline', key: global.key });
    assert.equal(other.items[0].resourceUri, scope.uri.toString());
    timeline.dispose();
    ws.dispose();
    assert.deepEqual(rpc.snapshot(), []);
  });
});

apiCase([
  'lm.registerMcpServerDefinitionProvider', 'McpServerDefinitionProvider.provideMcpServerDefinitions', 'McpServerDefinitionProvider.resolveMcpServerDefinition',
  'McpHttpServerDefinition.constructor', 'McpStdioServerDefinition.constructor', 'McpHttpServerDefinition.label'
], 'MCP providers expose discovery and explicit resolution without publishing secrets', () => {
  exerciseHost(async () => {
    const rpc = host._workbench;
    const server = new vs.McpHttpServerDefinition('demo', vs.Uri.parse('https://example.org/?token=secret'), { Authorization: 'secret' });
    const proc = new vs.McpStdioServerDefinition('local', 'demo', ['secret'], { key: 'secret' });
    let resolved = 0;
    const registration = vs.lm.registerMcpServerDefinitionProvider('test', {
      provideMcpServerDefinitions: () => [server, proc],
      resolveMcpServerDefinition(s) { resolved++; assert.equal(s, server); return s; }
    });
    const [{key}] = rpc.snapshot();
    const list = await rpc.handle({ op: 'mcp', key });
    assert.equal(resolved, 0);
    assert.equal(list.length, 2);
    const info = await rpc.handle({ op: 'mcpResolve', key, handle: list[0].handle });
    assert.equal(info.label, 'demo');
    assert.equal(resolved, 1);
    assert.equal(JSON.stringify([rpc.snapshot(), list, info]).includes('secret'), false);
    registration.dispose();
    await assert.rejects(rpc.handle({ op: 'mcp', key }), /disconnected/);
  });
});

apiCase([
  'lm.registerTool', 'lm.tools', 'lm.invokeTool',
  'lm.selectChatModels', 'lm.registerLanguageModelChatProvider', 'LanguageModelChatProvider.provideLanguageModelChatInformation',
  'LanguageModelChatProvider.provideTokenCount', 'LanguageModelChatProvider.provideLanguageModelChatResponse', 'LanguageModelChat.countTokens',
  'LanguageModelChat.sendRequest', 'LanguageModelChatResponse.text', 'LanguageModelChatResponse.stream',
  'LanguageModelTool.invoke', 'LanguageModelTool.prepareInvocation', 'LanguageModelToolResult.content',
  'LanguageModelDataPart.json', 'LanguageModelDataPart.text', 'LanguageModelDataPart.data',
  'LanguageModelChatToolMode.Auto'
], 'extension models stream results, count tokens and honor tool consent and disposal', () => {
  exerciseHost(async () => {
    let allow = false;
    host.on('event', e => {
      if (e.kind === 'modelRequest' || e.kind === 'toolRequest') {
        host._workbench.handle({ op: 'modelResponse', id: e.id, value: e.kind === 'modelRequest' ? [] : allow });
      }
    });
    const info = { id: 'model', name: 'demo', family: 'test', version: '1', maxInputTokens: 100 };
    const [modelRegistration, tool] = host._activationContext.run({ id: 'demo.owner' }, () => [
      vs.lm.registerLanguageModelChatProvider('demo', {
        provideLanguageModelChatInformation: () => [info],
        provideTokenCount: async (_, text) => text.length,
        async provideLanguageModelChatResponse(model, messages, options, progress, token) {
          assert.equal(model, info);
          assert.equal(options.toolMode, vs.LanguageModelChatToolMode.Auto);
          assert.equal(token.isCancellationRequested, false);
          progress.report(new vs.LanguageModelTextPart('first'));
          await Bun.sleep(2);
          progress.report(vs.LanguageModelDataPart.json({ n: 1 }));
          progress.report(new vs.LanguageModelTextPart('last'));
        }
      }),
      vs.lm.registerTool('echo', {
        prepareInvocation() { return { confirmationMessages: { title: 'test', message: 'approve' } }; },
        invoke({input}) { return new vs.LanguageModelToolResult([vs.LanguageModelDataPart.text(input)]); }
      }),
    ]);
    const [model] = await vs.lm.selectChatModels({ vendor: 'demo' });
    allow = true;
    assert.equal(await model.countTokens('xyz'), 3);
    const response = await model.sendRequest([]);
    assert.deepEqual(await Array.fromAsync(response.text), ['first','last']);
    const parts = await Array.fromAsync(response.stream);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(parts[1].data)), { n: 1 });
    assert.equal(vs.lm.tools[0].name, 'echo');
    allow = false;
    await assert.rejects(vs.lm.invokeTool('echo', {input:'a'}));
    allow = true;
    const result = await vs.lm.invokeTool('echo', {input:'b'});
    assert.equal(new TextDecoder().decode(result.content[0].data), 'b');
    tool.dispose();
    modelRegistration.dispose();
    assert.equal(vs.lm.tools.length, 0);
    await assert.rejects(model.sendRequest([]));
  });
});

test('base defaults reach all scopes, including null, and never override telemetry policy', () => {
  exerciseHost(async () => {
    send('setConfiguration', { defaults: { 'example.nested.value': null, 'telemetry.enableTelemetry': true },
      scopes: [{ folder: '/a', settings: {} }] });
    const config = vs.workspace.getConfiguration('example', scope);
    assert.equal(config.get('nested.value', false), null);
    assert.deepEqual(config.get('nested'), { value: null });
    assert.equal(config.inspect('nested.value').defaultValue, null);
    assert.equal(vs.workspace.getConfiguration('telemetry').enableTelemetry, false);
  });
});

apiCase([
  'SymbolInformation.constructor', 'SymbolInformation.constructor#2', 'SymbolInformation.containerName',
  'SymbolInformation.location', 'languages.registerDocumentPasteEditProvider', 'languages.registerDocumentDropEditProvider'
], 'symbol constructors and drop/paste provider capabilities preserve metadata', () => {
  exerciseHost(async () => {
    const range = new vs.Range(0, 0, 0, 1);
    const loc = new vs.Location(scope.uri, range);
    const sym = new vs.SymbolInformation('main', vs.SymbolKind.Function, 'Module', loc);
    assert.equal(sym.location, loc);
    assert.equal(sym.containerName, 'Module');
    assert.deepEqual(sym, new vs.SymbolInformation('main', vs.SymbolKind.Function, range, scope.uri, 'Module'));
    const match = new vs.MultiDocumentHighlight(scope.uri, [new vs.DocumentHighlight(range)]);
    assert.equal(match.uri, scope.uri);
    assert.equal(match.highlights[0].range, range);
    const metadata = { pasteMimeTypes: ['text/plain'] };
    vs.languages.registerDocumentPasteEditProvider('*', { prepareDocumentPaste() {} }, metadata);
    vs.languages.registerDocumentDropEditProvider('*', { resolveDocumentDropEdit() {} }, {});
    const caps = send('getProviderCapabilities').result;
    assert.equal(caps.documentPaste[0].supportsPrepare, true);
    assert.equal(caps.documentPaste[0].supportsResolve, false);
    assert.deepEqual(caps.documentPaste[0].metadata, metadata);
    assert.equal(caps.documentDrop[0].supportsResolve, true);
  });
});

test('multiple clipboard files, workspace edit serialization, and semantic token legends survive the bridge', () => {
  exerciseHost(async () => {
    const first = new vs.DataTransferItem('first');
    const second = new vs.DataTransferItem('second');
    const dt = new vs.DataTransfer([['Files', first], ['files', second]]);
    assert.equal(dt.get('files'), first);
    assert.deepEqual([...dt], [['files', first], ['files', second]]);
    dt.set('FILES', second);
    assert.deepEqual([...dt], [['files', second]]);
    const edits = new vs.WorkspaceEdit();
    edits.insert(scope.uri, new vs.Position(0,0), 'x');
    assert.equal(host._serializeWorkspaceEdit(edits)[0].newText, 'x');
    const legend = new vs.SemanticTokensLegend(['abc'], []);
    vs.languages.registerDocumentSemanticTokensProvider('*', {}, legend);
    assert.deepEqual(send('getProviderCapabilities').result.semanticTokens[0].metadata, legend);
  });
});

apiCase([
  'window.onDidChangeActiveColorTheme', 'window.activeColorTheme', 'ColorTheme.kind',
  'window.onDidChangeTextEditorViewColumn', 'TextEditorViewColumnChangeEvent.textEditor', 'TextEditorViewColumnChangeEvent.viewColumn'
], 'theme and editor movement report real changes with the correct editor instance', () => {
  exerciseHost(async () => {
    const themes = [];
    const moves = [];
    vs.window.onDidChangeActiveColorTheme(theme => themes.push(theme.kind));
    vs.window.onDidChangeTextEditorViewColumn(e => moves.push(e));
    send('setConfiguration', { scopes: [], colorThemeKind: 1 });
    send('colorThemeChanged', { kind: 1 });
    send('colorThemeChanged', { kind: 4 });
    assert.deepEqual(themes, [1, 4]);
    assert.equal(vs.window.activeColorTheme.kind, 4);
    send('editorsDelta', { addedEditors: [{ id: 'one', documentUri: scope.uri.toString(), viewColumn: 1 }], newActiveEditor: 'one' });
    const editor = vs.window.activeTextEditor;
    send('editorPropertiesChanged', { editorId: 'one', viewColumn: 2 });
    send('editorPropertiesChanged', { editorId: 'one', viewColumn: 2 });
    assert.equal(editor.viewColumn, 2);
    assert.deepEqual(moves, [{ textEditor: editor, viewColumn: 2 }]);
  });
});

apiCase([
  'notebooks.registerNotebookCellStatusBarItemProvider', 'NotebookCellStatusBarItemProvider.provideCellStatusBarItems', 'NotebookCellStatusBarItem.constructor',
  'NotebookCellStatusBarItem.text', 'NotebookCellStatusBarItem.command', 'NotebookCellStatusBarAlignment.Left'
], 'notebook status providers receive real visible cells and do not broadcast command arguments', () => {
  exerciseHost(async () => {
    const rpc = host._workbench;
    const changed = new vs.EventEmitter();
    const results = [];
    vs.commands.registerCommand('demo.cell', value => results.push(value));
    const registration = vs.notebooks.registerNotebookCellStatusBarItemProvider('jupyter-notebook', {
      onDidChangeCellStatusBarItems: changed.event,
      provideCellStatusBarItems(cell, token) {
        assert.equal(token.isCancellationRequested, false);
        const item = new vs.NotebookCellStatusBarItem(cell.document.getText(), vs.NotebookCellStatusBarAlignment.Left);
        item.command = { command: 'demo.cell', arguments: ['private'] };
        return item;
      }
    });
    const uri = vs.Uri.file('/a/test.ipynb').toString();
    const cells = ['hidden', 'visible'].map(value => ({ kind: 2, languageId: 'python', value }));
    const items = await rpc.handle({ op: 'cellStatus', uri, cells, indices: [1] });
    assert.equal(items.length, 1);
    assert.equal(items[0].text, 'visible');
    assert.equal(JSON.stringify(items).includes('private'), false);
    await rpc.handle({ op: 'cellStatusOpen', uri, handle: items[0].handle });
    assert.deepEqual(results, ['private']);
    registration.dispose();
    await assert.rejects(rpc.handle({ op: 'cellStatusOpen', uri, handle: items[0].handle }));
    await rpc.handle({ op: 'cellStatusClose', uri });
    assert.equal(vs.workspace.notebookDocuments.length, 0);
  });
});

test('extension models do not shadow configured models and authorization stays in the originating window', () => {
  exerciseHost(async () => {
    const theme = id => host._contextStorage.run(id, () => vs.window.activeColorTheme.kind);
    send('colorThemeChanged', { windowId: 'first', kind: 1 });
    send('colorThemeChanged', { windowId: 'second', kind: 4 });
    assert.equal(theme('first'), 1);
    assert.equal(theme('second'), 4);
    host._workbenchCommands = true;
    host._activeWindowId = 'second';
    const windows = [];
    host.on('event', e => {
      if (e.kind !== 'modelRequest' && e.kind !== 'toolRequest') return;
      windows.push(e.windowId);
      const value = e.kind === 'toolRequest' ? true : [{provider: 'demo', id: 'native'}];
      host._workbench.handle({ op: 'modelResponse', id: e.id, value });
    });
    const old = vs.lm.registerLanguageModelChatProvider('demo', {});
    old.dispose();
    vs.lm.registerLanguageModelChatProvider('demo', {
      provideLanguageModelChatInformation: () => [{id:'extension', name:'Extra'}],
      provideTokenCount: async () => 1
    });
    old.dispose();
    await host._contextStorage.run('first', async () => {
      const models = await vs.lm.selectChatModels({vendor: 'demo'});
      assert.deepEqual(models.map(model => model.id), ['native', 'extension']);
      assert.equal(await models[1].countTokens('x'), 1);
    });
    assert.deepEqual(windows, ['first', 'first']);
  });
});

apiCase([
  'window.activeNotebookEditor', 'window.visibleNotebookEditors', 'workspace.notebookDocuments',
  'NotebookEditor.notebook', 'NotebookEditor.selection', 'NotebookEditor.revealRange',
  'NotebookEditor.visibleRanges', 'workspace.onDidOpenNotebookDocument', 'workspace.onDidChangeNotebookDocument',
  'workspace.onDidCloseNotebookDocument', 'window.onDidChangeActiveNotebookEditor', 'window.onDidChangeVisibleNotebookEditors',
  'window.onDidChangeNotebookEditorSelection', 'window.onDidChangeNotebookEditorVisibleRanges'
], 'desktop notebook lifecycle drives workspace, focus, visible range, selection and close events', () => {
  exerciseHost(async () => {
    const uri = vs.Uri.file('/a/events.ipynb').toString();
    const cells = ['first', 'second'].map(value => ({ kind: 2, languageId: 'python', value }));
    const events = [];
    const subscriptions = [
      vs.workspace.onDidOpenNotebookDocument(doc => events.push('open:' + doc.cellCount)),
      vs.workspace.onDidCloseNotebookDocument(doc => events.push('closed:' + doc.isClosed)),
      vs.workspace.onDidChangeNotebookDocument(e => events.push('changed:' + e.cellChanges.length)),
      vs.window.onDidChangeVisibleNotebookEditors(editors => events.push('visible:' + editors.length)),
      vs.window.onDidChangeActiveNotebookEditor(editor => events.push('focused:' + !!editor)),
      vs.window.onDidChangeNotebookEditorSelection(e => events.push('select:' + e.selections[0].start)),
      vs.window.onDidChangeNotebookEditorVisibleRanges(e => events.push('range:' + e.visibleRanges[0].end)),
    ];
    const doc = await host._openWorkbenchNotebook(uri, 'jupyter-notebook', { cells });
    const editor = vs.window.activeNotebookEditor;
    assert.equal(editor.document, doc);
    assert.equal(editor.notebook, doc);
    assert.equal(await host._openWorkbenchNotebook(uri, 'jupyter-notebook', { cells }), doc);
    editor.selection = new vs.NotebookRange(1, 2);
    editor.revealRange(new vs.NotebookRange(0, 1));
    host._notebookOutputsChanged(doc.cellAt(1));
    host._closeWorkbenchNotebook(uri);
    for (const subscription of subscriptions) subscription.dispose();
    assert.deepEqual(events, ['open:2', 'visible:1', 'focused:true', 'select:1', 'range:1', 'changed:1',
      'visible:0', 'focused:false', 'closed:true']);
    assert.equal(vs.workspace.notebookDocuments.length, 0);
    assert.equal(vs.window.visibleNotebookEditors.length, 0);
  });
});
