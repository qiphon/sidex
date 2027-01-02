import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { catalog, reference } from '../vscode-api/inventory.mjs';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Import vscode through the same Bun loader as an extension, in a fresh host
// per scenario so registrations, document stores and module hooks stay local.
function probe(run, fixture) {
  const shim = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      const host = require('./src-tauri/extension-host/host.cjs');
      const vscode = require('vscode');
      try { await (${run})(vscode, assert, host, ${JSON.stringify(fixture)}); process.exit(0); }
      catch (err) { console.error(err.stack); process.exit(1); }
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root }, timeout: 5000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}

apiCase([
  'FileSystemError.constructor', 'FileSystemError.code', 'FileSystemError.FileNotFound',
  'FileSystemError.FileExists', 'FileSystemError.FileNotADirectory', 'FileSystemError.FileIsADirectory',
  'FileSystemError.NoPermissions', 'FileSystemError.Unavailable'
], 'filesystem errors expose stable codes and unescaped URI messages', () => probe((v, a) => {
  const uri = v.Uri.parse('memory:/hello%20world/中文');
  const E = v.FileSystemError;
  a.equal(new E().code, 'Unknown');
  a.equal(new E().message, '');
  a.equal(new E('message').message, 'message');
  for (const code of ['FileNotFound', 'FileExists', 'FileNotADirectory', 'FileIsADirectory', 'NoPermissions', 'Unavailable']) {
    const error = E[code](uri);
    a(error instanceof Error && error instanceof E);
    a.equal(error.code, code);
    a.equal(error.name, code.replace(/^File/, 'Entry') + ' (FileSystemError)');
    a.equal(error.message, uri.toString(true));
    a.equal(E[code]().message, '');
    a.equal(E[code]('custom').message, 'custom');
  }
}));

apiCase([
  'NotebookRange.constructor', 'NotebookRange.start', 'NotebookRange.end', 'NotebookRange.isEmpty',
  'NotebookRange.with', 'NotebookEdit.constructor', 'NotebookEdit.replaceCells', 'NotebookEdit.deleteCells',
  'NotebookEdit.insertCells', 'NotebookEdit.updateCellMetadata', 'NotebookEdit.updateNotebookMetadata',
  'NotebookEdit.range', 'NotebookEdit.newCells', 'NotebookEdit.newCellMetadata', 'NotebookEdit.newNotebookMetadata'
], 'notebook ranges normalize bounds and metadata edits do not replace cells', () => probe((v, a) => {
  const range = new v.NotebookRange(4, 1);
  a.deepEqual([range.start, range.end, range.isEmpty], [1, 4, false]);
  a.equal(range.with({ start: 1 }), range);
  a.equal(range.with({ end: 1 }).isEmpty, true);
  const cells = [new v.NotebookCellData(2, 'abc', 'text')];
  const Edit = v.NotebookEdit;
  a.deepEqual(Edit.replaceCells(range, cells), new Edit(range, cells));
  a.equal(Edit.replaceCells(range, cells).newCells, cells);
  a.deepEqual(Edit.insertCells(3, cells).range, new v.NotebookRange(3, 3));
  a.deepEqual(Edit.deleteCells(range), new Edit(range, []));
  const md = { id: 1 };
  const cell = Edit.updateCellMetadata(1, md);
  a.equal(cell.newCellMetadata, md);
  a.deepEqual(cell.range, new v.NotebookRange(1, 1));
  a.deepEqual(cell.newCells, []);
  const doc = Edit.updateNotebookMetadata(md);
  a.equal(doc.newNotebookMetadata, md);
  a.deepEqual(doc.range, new v.NotebookRange(0, 0));
  a.throws(() => new v.NotebookRange(-1, 0), /start/);
  a.throws(() => range.with({ end: -1 }), /end/);
}));

apiCase([
  'NotebookCellOutputItem.constructor', 'NotebookCellOutputItem.text', 'NotebookCellOutputItem.json',
  'NotebookCellOutputItem.stdout', 'NotebookCellOutputItem.stderr', 'NotebookCellOutputItem.error',
  'NotebookCellOutputItem.mime', 'NotebookCellOutputItem.data', 'NotebookCellOutput.constructor',
  'NotebookCellOutput.items', 'NotebookCellOutput.metadata'
], 'output items normalize MIME parameters, preserve streams and keep the first representation', () => probe((v, a) => {
  const Item = v.NotebookCellOutputItem;
  const bytes = Uint8Array.of(0, 255);
  const img = new Item(bytes, 'IMAGE/PNG;Name=X');
  a.equal(img.data, bytes);
  const text = item => new TextDecoder().decode(item.data);
  const out = Item.stdout('hello');
  const err = Item.stderr('world');
  a.equal(text(out), 'hello');
  a.equal(text(err), 'world');
  a.equal(out.mime, 'application/vnd.code.notebook.stdout');
  a.equal(err.mime, 'application/vnd.code.notebook.stderr');
  const problem = { name: 'Error', message: 'bad', stack: 'frame' };
  a.equal(Item.error(problem).mime, 'application/vnd.code.notebook.error');
  a.deepEqual(JSON.parse(text(Item.error(problem))), problem);
  const message = Item.text('你好');
  a.equal(message.mime, 'text/plain');
  a.equal(text(message), '你好');
  const md = { display: 'text' };
  const output = new v.NotebookCellOutput([message, out, err, Item.text('duplicate'), out, err], md);
  a.equal(output.metadata, md);
  a.deepEqual(output.items, [message, out, err, out, err]);
  a.equal(img.mime, 'image/png;Name=X');
  a.throws(() => Item.text('x', 'invalid'), /mime/i);
  a.equal(Item.json({}).mime, 'text/x-json');
  a.equal(text(Item.json({ x: 3 })), JSON.stringify({ x: 3 }, null, '\t'));
  a.equal(Item.json({}, 'Application/JSON').mime, 'application/json');
}));

apiCase([
  'NotebookCellKind.Code', 'NotebookCellKind.Markup', 'NotebookCellData.constructor', 'NotebookCellData.kind',
  'NotebookCellData.value', 'NotebookCellData.languageId', 'NotebookCellData.outputs', 'NotebookCellData.metadata',
  'NotebookCellData.executionSummary', 'NotebookData.constructor', 'NotebookData.cells', 'NotebookData.metadata',
  'NotebookCellStatusBarAlignment.Left', 'NotebookCellStatusBarAlignment.Right',
  'NotebookCellStatusBarItem.constructor', 'NotebookCellStatusBarItem.text', 'NotebookCellStatusBarItem.alignment',
  'NotebookCellStatusBarItem.command', 'NotebookCellStatusBarItem.priority', 'NotebookCellStatusBarItem.tooltip',
  'NotebookCellStatusBarItem.accessibilityInformation'
], 'typed notebook data has editable output and status fields and rejects malformed cells', () => probe((v, a) => {
  const item = new v.NotebookCellStatusBarItem('Result', v.NotebookCellStatusBarAlignment.Right);
  a.deepEqual([item.text, item.alignment, v.NotebookCellStatusBarAlignment.Left], ['Result', 2, 1]);
  item.command = 'go';
  item.priority = 12;
  item.tooltip = 'details';
  item.accessibilityInformation = { label: 'results' };
  a.deepEqual([item.command, item.priority, item.tooltip, item.accessibilityInformation.label], ['go', 12, 'details', 'results']);
  const Cell = v.NotebookCellData;
  const cell = new Cell(v.NotebookCellKind.Code, 'abc', 'text');
  a.deepEqual([cell.kind, cell.value, cell.languageId, v.NotebookCellKind.Markup], [2, 'abc', 'text', 1]);
  cell.metadata = { uid: '1' };
  cell.executionSummary = { success: true };
  const doc = new v.NotebookData([cell]);
  doc.metadata = { demo: true };
  a.equal(doc.cells[0], cell);
  a.deepEqual([doc.metadata.demo, cell.metadata.uid, cell.executionSummary.success], [true, '1', true]);
  a.deepEqual(cell.outputs, []);
  a.throws(() => new Cell('code', 'abc', 'text'), /kind/);
  a.throws(() => new Cell(2, 123, 'text'), /value/);
  a.throws(() => new Cell(2, '', undefined), /languageId/);
}));

apiCase([
  'TaskGroup.Build', 'TaskGroup.Clean', 'TaskGroup.Test', 'TaskGroup.Rebuild', 'TaskGroup.id', 'TaskGroup.isDefault',
  'TimelineTriggerKind.Invoke', 'TimelineTriggerKind.Automatic', 'QuickPickItemKind.Separator', 'QuickPickItemKind.Default',
  'InputBoxValidationSeverity.Info', 'InputBoxValidationSeverity.Warning', 'InputBoxValidationSeverity.Error',
  'SymbolTag.Deprecated', 'LanguageModelChatToolMode.Auto', 'LanguageModelChatToolMode.Required',
  'NotebookEditorRevealType.Default', 'NotebookEditorRevealType.InCenter', 'NotebookEditorRevealType.InCenterIfOutsideViewport',
  'NotebookEditorRevealType.AtTop'
], 'task groups and enum constants match the API values expected by extensions', () => probe((v, a) => {
  for (const name of ['Build', 'Test', 'Clean', 'Rebuild']) {
    const group = v.TaskGroup[name];
    a(group instanceof v.TaskGroup);
    a.equal(group.id, name.toLowerCase());
    a.equal(group.isDefault, undefined);
    a.equal(group.label, name);
  }
  const values = {
    TimelineTriggerKind: { Invoke: 1, Automatic: 2 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    InputBoxValidationSeverity: { Info: 1, Warning: 2, Error: 3 },
    SymbolTag: { Deprecated: 1 },
    LanguageModelChatToolMode: { Auto: 1, Required: 2 },
    NotebookEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 }
  };
  for (const [type, members] of Object.entries(values)) {
    for (const [name, value] of Object.entries(members)) a.equal(v[type][name], value);
  }
}));

apiCase([
  'TimelineItem.constructor', 'TimelineItem.constructor#2', 'TimelineItem.label', 'TimelineItem.resourceUri', 'TimelineItem.timestamp',
  'TimelineItem.id', 'TimelineItem.iconPath', 'TimelineItem.description', 'TimelineItem.tooltip', 'TimelineItem.command',
  'TimelineItem.contextValue', 'TimelineItem.accessibilityInformation', 'TelemetryTrustedValue.constructor', 'TelemetryTrustedValue.value'
], 'timeline items support label and resource constructors and preserve extension metadata', () => probe((v, a) => {
  const uri = v.Uri.parse('demo:/history');
  const entry = new v.TimelineItem(uri, 123);
  const labeled = new v.TimelineItem('history', 456);
  a.deepEqual([entry.label, entry.timestamp, labeled.label, labeled.resourceUri, labeled.timestamp], [undefined, 123, 'history', undefined, 456]);
  a.equal(entry.resourceUri, uri);
  const metadata = {
    id: 'a1', iconPath: uri, description: 'change', tooltip: new v.MarkdownString('**message**'),
    command: { title: 'open', command: 'open' }, contextValue: 'item', accessibilityInformation: { label: 'edit' }
  };
  Object.assign(entry, metadata);
  for (const key in metadata) a.equal(entry[key], metadata[key]);
  const value = new v.TelemetryTrustedValue(metadata);
  a.equal(value.value, metadata);
  a.equal(value.isTrustedTelemetryValue, true);
}));

apiCase([
  'TerminalLink.constructor', 'TerminalLink.startIndex', 'TerminalLink.length', 'TerminalLink.tooltip',
  'TerminalProfile.constructor', 'TerminalProfile.options'
], 'terminal links validate their span and profiles require an options object', () => probe((v, a) => {
  const options = { name: 'test', shellPath: '/bin/sh' };
  a.equal(new v.TerminalProfile(options).options, options);
  const link = new v.TerminalLink(0, 5, 'open');
  a.deepEqual([link.startIndex, link.length, link.tooltip], [0, 5, 'open']);
  for (const args of [[-1, 1], ['1', 1], [0, 0], [0, '2'], [2, 5, 123]]) a.throws(() => new v.TerminalLink(...args));
  a.throws(() => new v.TerminalProfile('invalid'));
}));

apiCase([
  'DebugThread.session', 'DebugThread.threadId', 'DebugStackFrame.session', 'DebugStackFrame.threadId',
  'DebugStackFrame.frameId', 'debug.activeStackItem', 'debug.onDidChangeActiveStackItem',
  'TestMessageStackFrame.constructor', 'TestMessageStackFrame.label', 'TestMessageStackFrame.uri', 'TestMessageStackFrame.position'
], 'debug focus distinguishes threads from frame zero and resets when focus clears', () => probe(async (v, a, host) => {
  const frames = [];
  const sub = v.debug.onDidChangeActiveStackItem(item => frames.push(item));
  const session = { id: 's1' };
  for (const params of [{ session, threadId: 4 }, { session, threadId: 4, frameId: 0 }, {}]) {
    await host.handleMessage({ id: 1, type: 'debugFocus', params });
    a.equal(v.debug.activeStackItem, frames.at(-1));
  }
  sub.dispose();
  a.equal(frames.length, 3);
  a(frames[0] instanceof v.DebugThread);
  a(frames[1] instanceof v.DebugStackFrame);
  a.deepEqual(frames.map(f => [f?.session?.id, f?.threadId, f?.frameId]), [['s1', 4, undefined], ['s1', 4, 0], [undefined, undefined, undefined]]);
  const uri = v.Uri.file('/main.js');
  const pos = new v.Position(1, 2);
  const frame = new v.TestMessageStackFrame('main', uri, pos);
  a.deepEqual([frame.label, frame.uri, frame.position], ['main', uri, pos]);
}));

apiCase([
  'SnippetTextEdit.constructor', 'SnippetTextEdit.replace', 'SnippetTextEdit.insert', 'SnippetTextEdit.snippet',
  'SnippetTextEdit.range', 'SnippetTextEdit.keepWhitespace', 'InlayHintLabelPart.constructor', 'InlayHintLabelPart.value',
  'InlayHintLabelPart.tooltip', 'InlayHintLabelPart.location', 'InlayHintLabelPart.command',
  'CallHierarchyIncomingCall.constructor', 'CallHierarchyIncomingCall.from', 'CallHierarchyIncomingCall.fromRanges',
  'CallHierarchyOutgoingCall.constructor', 'CallHierarchyOutgoingCall.to', 'CallHierarchyOutgoingCall.fromRanges',
  'SemanticTokensEdit.constructor', 'SemanticTokensEdit.start', 'SemanticTokensEdit.deleteCount', 'SemanticTokensEdit.data',
  'SemanticTokensEdits.constructor', 'SemanticTokensEdits.edits', 'SemanticTokensEdits.resultId'
], 'editing, call hierarchy and semantic token values preserve typed payloads', () => probe((v, a) => {
  const range = new v.Range(1, 2, 1, 5);
  const snippet = new v.SnippetString('f($1)');
  const replace = v.SnippetTextEdit.replace(range, snippet);
  a.deepEqual(replace, new v.SnippetTextEdit(range, snippet));
  const insert = v.SnippetTextEdit.insert(range.start, snippet);
  a.equal(insert.snippet, snippet);
  a.equal(insert.range.isEmpty, true);
  a.equal(insert.range.start.line, 1);
  a.equal(insert.range.start.character, 2);
  insert.keepWhitespace = true;
  a.equal(insert.keepWhitespace, true);
  const uri = v.Uri.file('/a.js');
  const hint = new v.InlayHintLabelPart('x');
  hint.tooltip = 'value';
  hint.location = new v.Location(uri, range);
  hint.command = { title: 'Find', command: 'find' };
  a.deepEqual([hint.value, hint.tooltip, hint.location.uri, hint.command.command], ['x', 'value', uri, 'find']);
  const item = new v.CallHierarchyItem(v.SymbolKind.Function, 'f', '', uri, range, range);
  const uses = [range];
  const incoming = new v.CallHierarchyIncomingCall(item, uses);
  const outgoing = new v.CallHierarchyOutgoingCall(item, uses);
  a.equal(incoming.from, item);
  a.equal(outgoing.to, item);
  a.equal(incoming.fromRanges, uses);
  a.equal(outgoing.fromRanges, uses);
  const data = Uint32Array.of(0, 1, 2, 3, 4);
  const delta = new v.SemanticTokensEdit(5, 10, data);
  a.deepEqual([delta.start, delta.deleteCount, delta.data], [5, 10, data]);
  const edits = new v.SemanticTokensEdits([delta, new v.SemanticTokensEdit(20, 5)], 'next');
  a.equal(edits.edits[0], delta);
  a.equal(edits.edits[1].data, undefined);
  a.equal(edits.resultId, 'next');
}));

apiCase([
  'DocumentDropOrPasteEditKind.Empty', 'DocumentDropOrPasteEditKind.Text', 'DocumentDropOrPasteEditKind.TextUpdateImports',
  'DocumentDropOrPasteEditKind.value', 'DocumentDropOrPasteEditKind.append', 'DocumentDropOrPasteEditKind.contains',
  'DocumentDropOrPasteEditKind.intersects', 'DocumentDropEdit.constructor', 'DocumentDropEdit.insertText',
  'DocumentDropEdit.title', 'DocumentDropEdit.kind', 'DocumentDropEdit.additionalEdit', 'DocumentDropEdit.yieldTo',
  'DocumentPasteEdit.constructor', 'DocumentPasteEdit.insertText', 'DocumentPasteEdit.title', 'DocumentPasteEdit.kind',
  'DocumentPasteEdit.additionalEdit', 'DocumentPasteEdit.yieldTo'
], 'drop and paste edit kinds compare whole segments and retain insert text and fallback edits', () => probe((v, a) => {
  const { Empty, Text, TextUpdateImports } = v.DocumentDropOrPasteEditKind;
  a.deepEqual([Empty.value, Text.value, TextUpdateImports.value], ['', 'text', 'text.updateImports']);
  const kind = Empty.append('text', 'image');
  a.equal(kind.value, 'text.image');
  a.equal(Text.contains(kind), true);
  a.equal(kind.intersects(Text), true);
  a.equal(kind.intersects(TextUpdateImports), false);
  a.equal(Text.contains(Empty.append('textual')), false);
  const snippet = new v.SnippetString('x$0');
  const extra = new v.WorkspaceEdit();
  for (const Edit of [v.DocumentDropEdit, v.DocumentPasteEdit]) {
    const edit = new Edit(snippet, 'Insert', kind);
    edit.additionalEdit = extra;
    edit.yieldTo = [Text];
    a.deepEqual([edit.title, edit.insertText, edit.kind, edit.additionalEdit, edit.yieldTo], ['Insert', snippet, kind, extra, [Text]]);
  }
  a.equal(Empty.contains(Text), false);
  a.equal(Text.append('', 'a').value, 'text..a');
}));

apiCase([
  'McpStdioServerDefinition.constructor', 'McpStdioServerDefinition.label', 'McpStdioServerDefinition.cwd',
  'McpStdioServerDefinition.command', 'McpStdioServerDefinition.args', 'McpStdioServerDefinition.env', 'McpStdioServerDefinition.version',
  'McpHttpServerDefinition.constructor', 'McpHttpServerDefinition.label', 'McpHttpServerDefinition.uri',
  'McpHttpServerDefinition.headers', 'McpHttpServerDefinition.version', 'ChatRequestTurn.prompt',
  'ChatRequestTurn.command', 'ChatRequestTurn.references', 'ChatRequestTurn.participant', 'ChatRequestTurn.toolReferences',
  'ChatResponseTurn.response', 'ChatResponseTurn.result', 'ChatResponseTurn.participant', 'ChatResponseTurn.command'
], 'MCP server definitions preserve environment values and chat turns retain their references', () => probe((v, a) => {
  const local = new v.McpStdioServerDefinition('local', 'binary', ['--help'], { INT: 8, SKIP: null }, '1');
  local.cwd = v.Uri.file('/api');
  a.deepEqual([local.label, local.command, local.cwd.path, local.args, local.env, local.version],
    ['local', 'binary', '/api', ['--help'], { INT: 8, SKIP: null }, '1']);
  a.deepEqual(new v.McpStdioServerDefinition('a', 'bin').env, {});
  const uri = v.Uri.parse('https://example.test/mcp');
  const remote = new v.McpHttpServerDefinition('remote', uri, { Accept: 'text/plain' }, '2');
  a.deepEqual([remote.label, remote.uri, remote.headers, remote.version], ['remote', uri, { Accept: 'text/plain' }, '2']);
  a.deepEqual(new v.McpHttpServerDefinition('default', uri).headers, {});
  const refs = [{ id: 'file', value: uri }];
  const tools = [{ name: 'read' }];
  const request = new v.ChatRequestTurn('hi', 'edit', refs, 'test', tools);
  a.deepEqual([request.prompt, request.command, request.references, request.participant, request.toolReferences], ['hi', 'edit', refs, 'test', tools]);
  const response = [new v.ChatResponseMarkdownPart('hello')];
  const result = { metadata: { ok: true } };
  const turn = new v.ChatResponseTurn(response, result, 'test', 'edit');
  a.deepEqual([turn.response, turn.result, turn.participant, turn.command], [response, result, 'test', 'edit']);
}));

apiCase([
  'LanguageModelDataPart.constructor', 'LanguageModelDataPart.image', 'LanguageModelDataPart.text',
  'LanguageModelDataPart.json', 'LanguageModelDataPart.data', 'LanguageModelDataPart.mimeType',
  'LanguageModelToolResult.constructor', 'LanguageModelToolResult.content'
], 'language model binary, text and JSON parts keep MIME overrides and UTF-8 payloads', () => probe((v, a) => {
  const Part = v.LanguageModelDataPart;
  const bytes = Uint8Array.of(128, 255);
  const image = Part.image(bytes, 'image/png');
  a.deepEqual(image, new Part(bytes, 'image/png'));
  a.equal(image.data, bytes);
  const text = Part.text('文本');
  const json = Part.json({ text: '文本' });
  const result = new v.LanguageModelToolResult([text, json, image]);
  a.deepEqual(result.content.map(p => p.mimeType), ['text/plain', 'text/x-json', 'image/png']);
  a.equal(new TextDecoder().decode(text.data), '文本');
  a.equal(Part.text('a', 'text/xml').mimeType, 'text/xml');
  a.equal(Part.json({}, 'application/json').mimeType, 'application/json');
  a.equal(new TextDecoder().decode(json.data), JSON.stringify({ text: '文本' }, null, '\t'));
}));

const constants = catalog(readFileSync(reference, 'utf8')).filter(row => row.kind === 'constant');
apiCase([...new Set(constants.flatMap(row => [row.parent, row.id]))],
  'all stable enum members resolve by name and numeric values also resolve by ID',
  () => probe((v, a, _host, members) => {
    const reverse = new Map();
    for (const [type, member, expected] of members) {
      a.equal(typeof v[type], 'object', type);
      a.equal(v[type][member], expected, type + '.' + member);
      if (typeof expected === 'number') reverse.set(type + '.' + expected, member);
    }
    for (const [id, name] of reverse) {
      const [type, number] = id.split('.');
      a.equal(v[type][number], name, id);
    }
  }, constants.map(({ parent, name, expected }) => [parent, name, expected])));

apiCase([
  'workspace.fs', 'FileSystem.stat', 'FileSystem.readFile', 'FileSystem.writeFile', 'FileSystem.readDirectory',
  'FileSystem.createDirectory', 'FileSystem.rename', 'FileSystem.copy', 'FileSystem.delete', 'FileSystem.isWritableFileSystem',
  'FileStat.type', 'FileStat.ctime', 'FileStat.mtime', 'FileStat.size', 'FileStat.permissions'
], 'local file system honors overwrite and recursion, classifies links and maps errors', () => probe(async (v, a) => {
  const native = require('node:fs');
  const dir = native.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'sidex-compat-'));
  try {
    const uri = path => v.Uri.file(require('node:path').join(dir, path));
    const fs = v.workspace.fs;
    const first = uri('src/sub/file.txt');
    const second = uri('dst/sub/file.txt');
    const data = Uint8Array.of(1, 2, 3);
    a.equal(fs.isWritableFileSystem('file'), true);
    await a.rejects(fs.readFile(first), error => error instanceof v.FileSystemError && error.code === 'FileNotFound');
    a.equal(await fs.createDirectory(uri('src/sub')), undefined);
    await fs.writeFile(first, data);
    const stat = await fs.stat(first);
    a.equal(stat.type, v.FileType.File);
    a.equal(stat.size, data.byteLength);
    a(stat.ctime > 0 && stat.mtime > 0);
    a.deepEqual(await fs.readDirectory(uri('src')), [['sub', v.FileType.Directory]]);
    await fs.copy(uri('src'), uri('dst'));
    await fs.writeFile(second, Uint8Array.of(4));
    await a.rejects(fs.copy(first, second), { code: 'FileExists' });
    await a.rejects(fs.rename(first, second), { code: 'FileExists' });
    a.deepEqual(Array.from(await fs.readFile(second)), [4]);
    await fs.copy(first, second, { overwrite: true });
    a.deepEqual(Array.from(await fs.readFile(second)), [1, 2, 3]);
    await fs.rename(first, second, { overwrite: true });
    await a.rejects(fs.stat(first), { code: 'FileNotFound' });
    await a.rejects(fs.delete(uri('dst')));
    a.equal((await fs.stat(second)).size, 3);
    await fs.writeFile(uri('new/sub/file.txt'), data);
    await fs.rename(uri('new/sub/file.txt'), uri('other/sub/file.txt'));
    if (process.platform !== 'win32') {
      const link = uri('link');
      native.symlinkSync(second.fsPath, link.fsPath);
      a.equal((await fs.stat(link)).type, v.FileType.SymbolicLink | v.FileType.File);
      a.equal(new Map(await fs.readDirectory(uri(''))).get('link'), v.FileType.SymbolicLink | v.FileType.File);
      native.chmodSync(second.fsPath, 0o444);
      a.equal((await fs.stat(second)).permissions, v.FilePermission.Readonly);
      native.chmodSync(second.fsPath, 0o644);
    }
    await fs.delete(uri('dst'), { recursive: true });
    await a.rejects(fs.delete(second), { code: 'FileNotFound' });
  } finally {
    native.rmSync(dir, { recursive: true, force: true });
  }
}));

apiCase([
  'workspace.registerFileSystemProvider', 'FileSystemProvider.stat', 'FileSystemProvider.readDirectory',
  'FileSystemProvider.readFile', 'FileSystemProvider.writeFile', 'FileSystemProvider.delete', 'FileSystemProvider.rename',
  'FileSystemProvider.copy', 'FileSystemProvider.createDirectory', 'FileSystem.readDirectory', 'FileSystem.readFile',
  'FileSystem.writeFile', 'FileSystem.delete', 'FileSystem.rename', 'FileSystem.copy', 'FileSystem.createDirectory',
  'FileSystem.isWritableFileSystem', 'FileStat.permissions'
], 'virtual file system protects provider buffers, serializes writes and denies readonly mutations', () => probe(async (v, a) => {
  const w = v.workspace;
  const src = v.Uri.parse('demo:/src/file.txt');
  const dst = v.Uri.parse('demo:/dst/file.txt');
  const entries = [['child', v.FileType.File]];
  const data = Uint8Array.of(7);
  const calls = [];
  const dirs = new Set(['/']);
  let pending = false;
  const provider = {
    stat(uri) {
      if (uri.path.endsWith('file.txt')) return { type: 1, ctime: 10, mtime: 15, size: 1 };
      if (dirs.has(uri.path)) return { type: 2, ctime: 0, mtime: 0, size: 0 };
      throw v.FileSystemError.FileNotFound(uri);
    },
    readDirectory() { return entries; },
    readFile() { return data; },
    createDirectory(uri) { dirs.add(uri.path); },
    async writeFile(uri, bytes, options) {
      a.equal(pending, false);
      pending = true;
      await Bun.sleep(5);
      calls.push([uri.path, bytes[0], options]);
      pending = false;
    },
    copy(from, to, options) { calls.push(['copy', from, to, options]); },
    rename(from, to, options) { calls.push(['rename', from, to, options]); },
    delete(uri, options) { calls.push(['delete', uri, options]); }
  };
  const registration = w.registerFileSystemProvider('demo', provider);
  a.throws(() => w.registerFileSystemProvider('demo', provider));
  a.equal(w.fs.isWritableFileSystem('demo'), true);
  (await w.fs.readFile(src))[0] = 42;
  (await w.fs.readDirectory(src)).pop();
  a.equal(data[0], 7);
  a.equal(entries.length, 1);
  await w.fs.createDirectory(v.Uri.parse('demo:/dst/nested'));
  a(dirs.has('/dst') && dirs.has('/dst/nested'));
  await Promise.all([w.fs.writeFile(src, data), w.fs.writeFile(src, Uint8Array.of(8))]);
  a(dirs.has('/src'));
  await w.fs.copy(src, dst);
  await w.fs.rename(dst, src, { overwrite: true });
  await w.fs.delete(src);
  a.deepEqual(calls, [
    ['/src/file.txt', 7, { create: true, overwrite: true }], ['/src/file.txt', 8, { create: true, overwrite: true }],
    ['copy', src, dst, { overwrite: false }], ['rename', dst, src, { overwrite: true }], ['delete', src, { recursive: false }]
  ]);
  registration.dispose();
  a.equal(w.fs.isWritableFileSystem('demo'), undefined);
  await a.rejects(w.fs.stat(src), { code: 'Unavailable' });
  const next = w.registerFileSystemProvider('demo', provider, { isReadonly: true });
  registration.dispose();
  a.equal(w.fs.isWritableFileSystem('demo'), false);
  a.equal((await w.fs.stat(src)).permissions, v.FilePermission.Readonly);
  await a.rejects(w.fs.writeFile(src, data), { code: 'NoPermissions' });
  next.dispose();
}));

apiCase([
  'workspace.openNotebookDocument#2', 'workspace.notebookDocuments', 'workspace.onDidOpenNotebookDocument',
  'workspace.onDidCloseNotebookDocument', 'window.showNotebookDocument', 'window.visibleNotebookEditors',
  'window.onDidChangeVisibleNotebookEditors', 'window.activeNotebookEditor', 'window.onDidChangeActiveNotebookEditor',
  'window.onDidChangeNotebookEditorSelection', 'window.onDidChangeNotebookEditorVisibleRanges',
  'NotebookDocumentShowOptions.viewColumn', 'NotebookDocumentShowOptions.preserveFocus', 'NotebookDocumentShowOptions.selections',
  'NotebookEditorSelectionChangeEvent.notebookEditor', 'NotebookEditorSelectionChangeEvent.selections',
  'NotebookEditorVisibleRangesChangeEvent.notebookEditor', 'NotebookEditorVisibleRangesChangeEvent.visibleRanges',
  'NotebookEditor.notebook', 'NotebookEditor.viewColumn', 'NotebookEditor.selection', 'NotebookEditor.selections',
  'NotebookEditor.visibleRanges', 'NotebookEditor.revealRange', 'NotebookDocument.notebookType', 'NotebookDocument.cellCount',
  'NotebookDocument.isUntitled', 'NotebookDocument.isClosed', 'NotebookDocument.getCells', 'NotebookDocument.cellAt',
  'NotebookCell.index', 'NotebookCell.notebook', 'NotebookCell.kind', 'NotebookCell.document'
], 'notebook editors expose their notebook, track selections and dispose cells and listeners', () => probe(async (v, a) => {
  const w = v.workspace;
  const win = v.window;
  const serializer = w.registerNotebookSerializer('test', {});
  const opened = [], closed = [], visible = [], focused = [], selections = [], ranges = [];
  w.onDidOpenNotebookDocument(doc => opened.push(doc));
  w.onDidCloseNotebookDocument(doc => closed.push(doc));
  win.onDidChangeVisibleNotebookEditors(editors => visible.push(editors));
  win.onDidChangeActiveNotebookEditor(editor => focused.push(editor));
  win.onDidChangeNotebookEditorSelection(e => selections.push(e));
  win.onDidChangeNotebookEditorVisibleRanges(e => ranges.push(e));
  const doc = await w.openNotebookDocument('test', new v.NotebookData([new v.NotebookCellData(1, '# title', 'markdown'), new v.NotebookCellData(2, '1', 'python')]));
  a.equal(opened[0], doc);
  a.equal(doc.notebookType, 'test');
  a(doc.isUntitled && !doc.isClosed && w.notebookDocuments.includes(doc));
  a.equal(doc.cellCount, 2);
  const cell = doc.cellAt(1);
  a.equal(cell.index, 1);
  a.equal(cell.notebook, doc);
  a.equal(cell.kind, 2);
  a.equal(cell.document.getText(), '1');
  a.equal(doc.cellAt(500), cell);
  a.equal(doc.cellAt(-3), doc.cellAt(0));
  const range = new v.NotebookRange(1, 2);
  a.deepEqual(doc.getCells(range), [cell]);
  const editor = await win.showNotebookDocument(doc, { preserveFocus: true, selections: [range], viewColumn: v.ViewColumn.Two });
  a.equal(editor.notebook, doc);
  a.equal(editor.viewColumn, v.ViewColumn.Two);
  a.equal(editor.selection, range);
  a.equal(win.activeNotebookEditor, undefined);
  a.equal(visible[0][0], editor);
  a.equal(win.visibleNotebookEditors[0], editor);
  a.equal(await win.showNotebookDocument(doc), editor);
  a.equal(focused[0], editor);
  a.equal(win.activeNotebookEditor, editor);
  editor.selections = [];
  a.equal(editor.selection.isEmpty, true);
  a.throws(() => { editor.selections = [null]; }, /selections/);
  editor.selection = range;
  a.deepEqual(editor.selections, [range]);
  a.equal(selections.at(-1).notebookEditor, editor);
  a.deepEqual(selections.at(-1).selections, [range]);
  editor.revealRange(range);
  a.deepEqual(editor.visibleRanges, [range]);
  a.equal(ranges[0].notebookEditor, editor);
  a.deepEqual(ranges[0].visibleRanges, [range]);
  serializer.dispose();
  a(doc.isClosed && cell.document.isClosed);
  a.deepEqual(closed, [doc]);
  a.deepEqual(visible.at(-1), []);
  a.equal(focused.at(-1), undefined);
  await a.rejects(doc.save(), /closed/i);
}));

apiCase([
  'workspace.openNotebookDocument', 'workspace.registerNotebookSerializer', 'workspace.onWillSaveNotebookDocument',
  'workspace.onDidSaveNotebookDocument', 'workspace.save', 'NotebookSerializer.deserializeNotebook', 'NotebookSerializer.serializeNotebook',
  'NotebookDocumentWillSaveEvent.token', 'NotebookDocumentWillSaveEvent.notebook', 'NotebookDocumentWillSaveEvent.reason',
  'NotebookDocumentWillSaveEvent.waitUntil', 'NotebookDocumentWillSaveEvent.waitUntil#2', 'NotebookDocument.save',
  'NotebookDocumentContentOptions.transientCellMetadata', 'NotebookDocumentContentOptions.transientDocumentMetadata',
  'NotebookDocumentContentOptions.transientOutputs', 'NotebookDocument.metadata', 'NotebookDocument.uri', 'NotebookCell.metadata', 'NotebookCell.outputs'
], 'notebook saves wait for edits and remove transient data without mutating live metadata', () => probe(async (v, a) => {
  const w = v.workspace;
  const uri = v.Uri.parse('demo:/note.test');
  let bytes = Uint8Array.of(1);
  w.registerFileSystemProvider('demo', { readFile: () => bytes, writeFile: (_, value) => { bytes = value; } });
  const snapshots = [], saved = [];
  let loads = 0;
  w.registerNotebookSerializer('test', {
    deserializeNotebook(raw, token) {
      loads++;
      a.equal(raw[0], 1);
      a(!token.isCancellationRequested);
      const cell = new v.NotebookCellData(2, 'x', 'python');
      cell.metadata = { ephemeral: 1, stable: 2 };
      cell.outputs.push(new v.NotebookCellOutput([v.NotebookCellOutputItem.text('output')]));
      const doc = new v.NotebookData([cell]);
      doc.metadata = { cache: 'temp', title: 'demo' };
      return doc;
    },
    serializeNotebook(snapshot, token) {
      a(!token.isCancellationRequested);
      snapshots.push(snapshot);
      return Uint8Array.of(2);
    }
  }, { transientCellMetadata: { ephemeral: true }, transientDocumentMetadata: { cache: true, title: false }, transientOutputs: true });
  const [doc, again] = await Promise.all([w.openNotebookDocument(uri), w.openNotebookDocument(uri)]);
  a.equal(again, doc);
  a.equal(loads, 1);
  a.equal(doc.uri.toString(), uri.toString());
  let event, sideEffect = false;
  const participant = w.onWillSaveNotebookDocument(e => {
    event = e;
    const edit = new v.WorkspaceEdit();
    edit.set(uri, [v.NotebookEdit.updateCellMetadata(0, { ephemeral: 3, stable: 4 })]);
    e.waitUntil(Promise.resolve(edit));
    e.waitUntil(Bun.sleep(10).then(() => { sideEffect = true; return 'ignored'; }));
  });
  w.onDidSaveNotebookDocument(note => saved.push(note));
  a.equal(await w.save(uri), uri);
  a.equal(event.notebook, doc);
  a.equal(event.token.isCancellationRequested, false);
  a.equal(event.reason, v.TextDocumentSaveReason.Manual);
  a.throws(() => event.waitUntil(Promise.resolve()), /waitUntil/);
  a(sideEffect);
  a.equal(saved[0], doc);
  a.equal(bytes[0], 2);
  a.deepEqual(snapshots[0].metadata, { title: 'demo' });
  a.deepEqual(snapshots[0].cells[0].metadata, { stable: 4 });
  a.deepEqual(snapshots[0].cells[0].outputs, []);
  a.equal(doc.metadata.cache, 'temp');
  a.deepEqual(doc.cellAt(0).metadata, { ephemeral: 3, stable: 4 });
  a.equal(doc.cellAt(0).outputs.length, 1);
  participant.dispose();
  bytes = Uint8Array.of(42);
  a.equal(await doc.save(), false);
  a.equal(bytes[0], 42);
  a.equal(saved.length, 1);
}));

apiCase([
  'workspace.onDidChangeNotebookDocument', 'workspace.applyEdit', 'NotebookDocument.version', 'NotebookDocument.isDirty',
  'NotebookDocumentChangeEvent.notebook', 'NotebookDocumentChangeEvent.contentChanges', 'NotebookDocumentChangeEvent.metadata',
  'NotebookDocumentChangeEvent.cellChanges', 'NotebookDocumentContentChange.range', 'NotebookDocumentContentChange.addedCells',
  'NotebookDocumentContentChange.removedCells', 'NotebookDocumentCellChange.cell', 'NotebookDocumentCellChange.document',
  'NotebookDocumentCellChange.metadata', 'NotebookDocumentCellChange.outputs', 'NotebookDocumentCellChange.executionSummary',
  'NotebookCell.executionSummary', 'NotebookCellExecutionSummary.executionOrder', 'NotebookCellExecutionSummary.success',
  'NotebookCellExecutionSummary.timing', 'notebooks.createNotebookController', 'NotebookController.createNotebookCellExecution',
  'NotebookCellExecution.start', 'NotebookCellExecution.end', 'NotebookCellExecution.replaceOutput'
], 'notebook changes report edits, cell text, output updates and final execution summaries', () => probe(async (v, a, host) => {
  const w = v.workspace;
  const changes = [];
  w.onDidChangeNotebookDocument(e => changes.push(e));
  const data = new v.NotebookData([new v.NotebookCellData(2, 'x', 'python')]);
  const doc = await w.openNotebookDocument('test', data);
  const first = doc.cellAt(0);
  const version = doc.version;
  const apply = async edit => {
    const batch = new v.WorkspaceEdit();
    batch.set(doc.uri, [edit]);
    a.equal(await w.applyEdit(batch), true);
    return changes.at(-1);
  };
  const range = new v.NotebookRange(0, 1);
  const change = await apply(v.NotebookEdit.replaceCells(range, data.cells));
  a.equal(change.notebook, doc);
  a(doc.isDirty && doc.version > version);
  a.equal(first.index, -1);
  a.deepEqual(change.contentChanges[0].removedCells, [first]);
  a.deepEqual(change.contentChanges[0].range, range);
  const cell = doc.cellAt(0);
  a.deepEqual(change.contentChanges[0].addedCells, [cell]);
  a.deepEqual((await apply(v.NotebookEdit.updateNotebookMetadata({ title: 1 }))).metadata, { title: 1 });
  const meta = (await apply(v.NotebookEdit.updateCellMetadata(0, { title: 2 }))).cellChanges[0];
  a.equal(meta.cell, cell);
  a.deepEqual(meta.metadata, { title: 2 });
  const ctrl = v.notebooks.createNotebookController('testKernel', 'test', 'Test');
  const run = ctrl.createNotebookCellExecution(cell);
  run.executionOrder = 7;
  run.start(100);
  const out = new v.NotebookCellOutput([v.NotebookCellOutputItem.text('ok')]);
  await run.replaceOutput(out);
  a.deepEqual(changes.at(-1).cellChanges[0].outputs, [out]);
  run.end(true, 105);
  a.deepEqual(cell.executionSummary, { success: true, timing: { startTime: 100, endTime: 105 }, executionOrder: 7 });
  a.equal(changes.at(-1).cellChanges[0].executionSummary, cell.executionSummary);
  ctrl.dispose();
  await host.handleMessage({ id: 4, type: 'documentChanged', params: { uri: cell.document.uri.toString(), text: 'y', version: 2, changes: [{ text: 'y' }] } });
  a.equal(changes.at(-1).cellChanges[0].document, cell.document);
  a.equal(cell.document.getText(), 'y');
}));

apiCase([
  'tasks.registerTaskProvider', 'tasks.fetchTasks', 'Task.group', 'TaskGroup.id', 'TaskGroup.isDefault'
], 'unspecified task defaults survive JSON without mutating static groups or leaking glob strings', () => probe(async (v, a, host) => {
  host._activeWindowId = 'test';
  let handle;
  let dtos;
  host.on('event', event => {
    if (event.action === 'taskProvider') handle = event.handle;
    if (event.action === 'fetchTasks') host.handleMessage({ type: 'messageResponse', params: { requestId: event.requestId, value: dtos } });
  });
  const provider = v.tasks.registerTaskProvider('test', { provideTasks() {
    return [v.TaskGroup.Test, { id: 'test', isDefault: true }, { id: 'build', isDefault: false }].map((group, i) => {
      const task = new v.Task({ type: 'test' }, v.TaskScope.Workspace, 't' + i, 'test', new v.ShellExecution('echo ok'));
      task.group = group;
      return task;
    });
  } });
  const reply = await host.handleMessage({ id: 4, type: 'extensionExecution', params: { action: 'provideTasks', windowId: 'test', handle } });
  dtos = JSON.parse(JSON.stringify(reply.result));
  a.deepEqual(dtos.map(t => t.group.isDefault), [undefined, true, false]);
  dtos.push({ ...dtos[0], group: { _id: 'build', isDefault: '*.ts' } });
  const tasks = await v.tasks.fetchTasks();
  a.deepEqual(tasks.map(t => [t.group.id, t.group.isDefault]), [['test', undefined], ['test', true], ['build', false], ['build', undefined]]);
  a.equal(tasks[0].group, v.TaskGroup.Test);
  a.notEqual(tasks[1].group, v.TaskGroup.Test);
  a.equal(v.TaskGroup.Test.isDefault, undefined);
  provider.dispose();
}));

apiCase([
  'workspace.encode', 'workspace.encode#2', 'workspace.encode#3', 'workspace.decode',
  'workspace.decode#2', 'workspace.decode#3', 'TextDocument.encoding'
], 'workspace codecs detect BOMs and binary data and honor configured and explicit encodings', () => probe(async (v, a, host) => {
  const w = v.workspace;
  const text = '中文😀';
  a.equal(await w.decode(await w.encode(text)), text);
  const prefixes = [['utf8bom', [0xef, 0xbb, 0xbf]], ['utf16be', [0xfe, 0xff]], ['utf16le', [0xff, 0xfe]]];
  for (const [encoding, prefix] of prefixes) {
    const bytes = await w.encode(text, { encoding });
    a.deepEqual(Array.from(bytes.subarray(0, prefix.length)), prefix);
    a.equal(await w.decode(bytes, { encoding: 'latin1' }), text);
  }
  const uri = v.Uri.parse('codec:/中文.txt');
  const gbk = [0xd6, 0xd0, 0xce, 0xc4];
  await host.handleMessage({ id: 1, type: 'setConfiguration', params: {
    scopes: [{ settings: { 'files.encoding': { value: 'gbk' } } }]
  } });
  a.deepEqual(Array.from(await w.encode('中文', { uri })), gbk);
  a.deepEqual(Array.from(await w.encode('中文', { encoding: 'not-an-encoding' })), gbk);
  a.equal(await w.decode(Uint8Array.from(gbk), { uri }), '中文');
  a.equal(await w.decode(Uint8Array.from(gbk), { encoding: 'not-an-encoding' }), '中文');
  a.deepEqual(Array.from(await w.encode('€', { encoding: 'windows1252' })), [128]);
  a.equal(await w.decode(Uint8Array.of(128), { encoding: 'windows1252' }), '€');
  const raw = Uint8Array.of(97, 0, 98, 0);
  a.equal(await w.decode(raw), 'ab');
  a.equal(await w.decode(Uint8Array.of(0, 97, 0, 98)), 'ab');
  await a.rejects(w.decode(Uint8Array.of(0, 0, 1, 3, 0)), /binary/i);
  w.registerFileSystemProvider('codec', { readFile: () => raw });
  const doc = await w.openTextDocument(uri);
  a.equal(doc.encoding, 'utf16le');
  a.equal(doc.getText(), 'ab');
}));

apiCase([
  'window.showWorkspaceFolderPick', 'WorkspaceFolderPickOptions.placeHolder', 'WorkspaceFolderPickOptions.ignoreFocusOut',
  'window.withScmProgress', 'workspace.save', 'workspace.saveAs', 'env.isAppPortable'
], 'folder choices, SCM progress and save replies travel through the owning workbench', () => probe(async (v, a, host) => {
  await host.handleMessage({ id: 1, type: 'initialize', params: { workspaceFolders: ['/one', '/two'] } });
  host._activeWindowId = 'test';
  const events = [];
  host.on('event', e => {
    events.push(e);
    if (e.type === 'showQuickPick') host.handleMessage({ type: 'messageResponse', params: { requestId: e.id, value: 1 } });
    if (e.type === 'saveResource') host.handleMessage({ type: 'messageResponse', params: {
      requestId: e.requestId, value: { uri: e.saveAs ? 'file:///other.txt' : e.uri }
    } });
  });
  const selected = await v.window.showWorkspaceFolderPick({ placeHolder: 'Folder', ignoreFocusOut: true });
  a.equal(selected.index, 1);
  const pick = events.find(e => e.type === 'showQuickPick');
  a.equal(pick.options.ignoreFocusOut, true);
  a.equal(pick.options.placeHolder, 'Folder');
  a.equal(await v.window.withScmProgress(async progress => { progress.report(50); return 'done'; }), 'done');
  a.deepEqual(events.filter(e => e.type === 'progressStart' || e.type === 'progressEnd').map(e => [e.type, e.location]),
    [['progressStart', v.ProgressLocation.SourceControl], ['progressEnd', v.ProgressLocation.SourceControl]]);
  const uri = v.Uri.file('/file.txt');
  a.equal((await v.workspace.save(uri)).toString(), uri.toString());
  a.equal((await v.workspace.saveAs(uri)).path, '/other.txt');
  a.deepEqual(events.filter(e => e.type === 'saveResource').map(e => [e.windowId, e.saveAs]), [['test', false], ['test', true]]);
  a.equal(v.env.isAppPortable, Boolean(process.env.VSCODE_PORTABLE));
}));

apiCase([
  'workspace.createFileSystemWatcher', 'FileSystemWatcher.ignoreCreateEvents', 'FileSystemWatcher.ignoreChangeEvents',
  'FileSystemWatcher.ignoreDeleteEvents', 'FileSystemWatcher.onDidCreate', 'FileSystemWatcher.onDidChange',
  'FileSystemWatcher.onDidDelete', 'FileSystemProvider.watch', 'FileSystemProvider.onDidChangeFile',
  'FileChangeEvent.type', 'FileChangeEvent.uri', 'RelativePattern.constructor', 'RelativePattern.baseUri',
  'RelativePattern.pattern'
], 'virtual watchers respect their provider, authority, path boundaries, ignore flags and disposal', () => probe((v, a, host) => {
  const w = v.workspace;
  const native = [];
  host.on('event', msg => { if (msg.type === 'startFileWatch') native.push(msg); });
  const events = new v.EventEmitter();
  const calls = [];
  let stops = 0;
  const registration = w.registerFileSystemProvider('mem', {
    onDidChangeFile: events.event,
    watch(uri, opts) {
      calls.push([uri.toString(), opts.recursive, opts.excludes]);
      return { dispose() { stops++; } };
    }
  }, { isCaseSensitive: true });
  const root = v.Uri.parse('mem://a/root');
  const pattern = new v.RelativePattern(root, '**/*.ts');
  a.equal(pattern.baseUri, root);
  a.equal(pattern.pattern, '**/*.ts');
  const watch = w.createFileSystemWatcher(pattern, false, true, false);
  a.deepEqual(native, []);
  a.deepEqual(calls, [['mem://a/root', true, []]]);
  a.deepEqual([watch.ignoreCreateEvents, watch.ignoreChangeEvents, watch.ignoreDeleteEvents], [false, true, false]);
  const all = [];
  watch.onDidCreate(uri => all.push('create ' + uri.path));
  watch.onDidChange(uri => all.push('change ' + uri.path));
  watch.onDidDelete(uri => all.push('delete ' + uri.path));
  const source = type => ({ type, uri: v.Uri.parse('mem://a/root/src/ok.ts') });
  events.fire([
    ...['mem://b/root/src/other.ts', 'mem://a/root-extra/other.ts', 'mem://a/Root/file.ts', 'mem://a/root/no.md', 'file:///root/in.ts']
      .map(path => ({ type: v.FileChangeType.Created, uri: v.Uri.parse(path) })),
    source(v.FileChangeType.Created), source(v.FileChangeType.Changed), source(v.FileChangeType.Deleted)
  ]);
  a.deepEqual(all, ['create /root/src/ok.ts', 'delete /root/src/ok.ts']);
  watch.dispose();
  watch.dispose();
  a.equal(stops, 1);
  const flat = w.createFileSystemWatcher(new v.RelativePattern(root, '*.ts'), true, false, true);
  a.deepEqual(calls[1], ['mem://a/root', false, []]);
  flat.onDidChange(uri => all.push('flat ' + uri.path));
  events.fire([source(v.FileChangeType.Changed), { type: v.FileChangeType.Changed, uri: v.Uri.parse('mem://a/root/x.ts') }]);
  a.equal(all.length, 3);
  a.equal(all[2], 'flat /root/x.ts');
  registration.dispose();
  events.fire([{ type: v.FileChangeType.Changed, uri: v.Uri.parse('mem://a/root/y.ts') }]);
  a.equal(all.length, 3);
  flat.dispose();
  a.equal(stops, 2);
  const fileWatch = w.createFileSystemWatcher('*.txt', true, true);
  a.deepEqual([fileWatch.ignoreCreateEvents, fileWatch.ignoreChangeEvents, fileWatch.ignoreDeleteEvents], [true, true, false]);
  fileWatch.dispose();
}));

apiCase([
  'workspace.openTextDocument', 'workspace.registerFileSystemProvider', 'FileSystem.readFile', 'Extension.isActive', 'extensions.getExtension'
], 'opening a URI activates only its onFileSystem provider and awaits registration', () => probe(async (v, a, host) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'sidex-virtual-fs-'));
  try {
    for (const name of ['notes', 'other']) {
      const extensionPath = path.join(dir, name);
      fs.mkdirSync(extensionPath);
      fs.writeFileSync(path.join(extensionPath, 'package.json'), JSON.stringify({
        name, publisher: 'test', main: './index.cjs', version: '1.0.0', activationEvents: ['onFileSystem:' + name]
      }));
      fs.writeFileSync(path.join(extensionPath, 'index.cjs'), `
        exports.activate = async context => {
          const v = globalThis.__sidex_vscode_shim__;
          await Bun.sleep(5);
          context.subscriptions.push(v.workspace.registerFileSystemProvider('${name}', {
            readFile: uri => new TextEncoder().encode(uri.path)
          }));
        };
      `);
      const reply = await host.handleMessage({ type: 'loadExtension', params: { extensionPath } });
      a.equal(reply.error, undefined);
    }
    a.equal(v.extensions.getExtension('test.unknown'), undefined);
    a.equal(v.extensions.getExtension('TEST.Notes').isActive, false);
    const doc = await v.workspace.openTextDocument(v.Uri.parse('notes:/my-note'));
    a.equal(doc.getText(), '/my-note');
    a.equal(v.extensions.getExtension('test.notes').isActive, true);
    a.equal(v.extensions.getExtension('test.other').isActive, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}));

apiCase([
  'workspace.workspaceFolders', 'workspace.rootPath', 'workspace.name', 'workspace.workspaceFile',
  'workspace.isAgentManaged', 'workspace.isTrusted', 'workspace.onDidGrantWorkspaceTrust', 'workspace.getWorkspaceFolder',
  'workspace.asRelativePath', 'WorkspaceFolder.name', 'WorkspaceFolder.uri', 'WorkspaceFolder.index'
], 'workspace paths and trust use the initiating window and named roots', () => probe(async (v, a, host) => {
  const path = require('node:path');
  const root = process.env.SIDEX_BUN_SHIM_DIR;
  const child = path.join(root, 'app');
  const file = v.Uri.file(path.join(child, 'test.ts'));
  const other = v.Uri.file(path.join(root, 'app-extra', 'test.ts'));
  const workspaceFile = v.Uri.file(path.join(root, 'demo.code-workspace'));
  const w = v.workspace;
  const one = { windowId: 'one', workspaceFolders: [root, child], workspaceFolderNames: ['Sources', 'Client'],
    workspaceName: 'Demo', workspaceFile: workspaceFile.toString() };
  const init = params => host.handleMessage({ type: 'initialize', params });
  init(one);
  host._activeWindowId = 'one';
  const trust = [];
  w.onDidGrantWorkspaceTrust(() => trust.push(w.isTrusted));
  init({ ...one, isTrusted: true });
  init({ ...one, isTrusted: true });
  a.deepEqual(trust, [true]);
  a.equal(w.isAgentManaged, false);
  a.equal(w.rootPath, root);
  a.equal(w.name, 'Demo');
  a.equal(w.workspaceFile.toString(), workspaceFile.toString());
  a.deepEqual(w.workspaceFolders.map(f => [f.uri.fsPath, f.name, f.index]), [[root, 'Sources', 0], [child, 'Client', 1]]);
  a.equal(w.getWorkspaceFolder(file).index, 1);
  a.equal(w.getWorkspaceFolder(other).name, 'Sources');
  a.equal(w.getWorkspaceFolder(v.Uri.parse('untitled:Untitled-1')), undefined);
  a.equal(w.asRelativePath(file), 'Client/test.ts');
  a.equal(w.asRelativePath(file.fsPath, false), 'test.ts');
  a.equal(w.asRelativePath(v.Uri.file(child)), 'Sources/app');
  init({ windowId: 'two', workspaceFolders: [] });
  await host._contextStorage.run('two', async () => {
    a.equal(w.workspaceFile, undefined);
    a.equal(w.name, undefined);
    a.equal(w.workspaceFolders, undefined);
    a.equal(w.asRelativePath(file), file.fsPath);
  });
  a.equal(w.name, 'Demo');
}));

apiCase([
  'workspace.updateWorkspaceFolders', 'workspace.onDidChangeWorkspaceFolders',
  'WorkspaceFoldersChangeEvent.added', 'WorkspaceFoldersChangeEvent.removed', 'workspace.saveAll'
], 'workspace edits route to their originating window, validate roots and release rejected proposals', () => probe(async (v, a, host) => {
  const path = require('node:path');
  const root = process.env.SIDEX_BUN_SHIM_DIR;
  const child = path.join(root, 'child');
  const extra = { uri: v.Uri.file(child), name: 'Library' };
  const w = v.workspace;
  const send = (type, params) => host.handleMessage({ type, params });
  send('initialize', { windowId: 'one', workspaceFolders: [root] });
  send('initialize', { windowId: 'two', workspaceFolders: [child] });
  host._activeWindowId = 'two';
  await host._contextStorage.run('one', async () => {
    const changes = [];
    w.onDidChangeWorkspaceFolders(e => changes.push([e.added.map(f => f.name), e.removed.map(f => f.uri.fsPath)]));
    const requests = [];
    const answer = (request, value) => send('messageResponse', { requestId: request.requestId, value });
    host.on('event', request => {
      if (!['saveAll', 'updateWorkspaceFolders'].includes(request.type)) return;
      requests.push(request);
      if (request.type === 'saveAll') answer(request, !request.includeUntitled);
    });
    a.equal(await w.saveAll(), true);
    a.equal(await w.saveAll(true), false);
    a.deepEqual(requests.map(r => [r.includeUntitled, r.windowId]), [[false, 'one'], [true, 'one']]);
    a.equal(w.updateWorkspaceFolders(0, 0), false);
    a.equal(w.updateWorkspaceFolders(1, 0, { uri: v.Uri.file(root) }), false);
    a.equal(w.updateWorkspaceFolders(0, 2, extra), false);
    a.equal(w.updateWorkspaceFolders(-1, 0, extra), false);
    a.equal(w.updateWorkspaceFolders(1, 0, extra), true);
    a.equal(w.updateWorkspaceFolders(1, 0, extra), false);
    a.equal(requests.length, 3);
    const req = requests.at(-1);
    a.equal(req.windowId, 'one');
    a.equal(req.start, 1);
    a.equal(req.deleteCount, 0);
    a.deepEqual(req.foldersToAdd, [{ uri: extra.uri.toString(), name: 'Library' }]);
    answer(req, false);
    await new Promise(resolve => setImmediate(resolve));
    a.equal(w.workspaceFolders.length, 1);
    a.deepEqual(changes, []);
    a.equal(w.updateWorkspaceFolders(0, 1, extra), true);
    send('initialize', { windowId: 'one', workspaceFolders: [child], workspaceFolderNames: ['Library'] });
    answer(requests.at(-1), true);
    a.deepEqual(changes, [[['Library'], [root]]]);
    a.equal(w.workspaceFolders[0].name, 'Library');
    a.equal(w.updateWorkspaceFolders(0, 1, extra), false);
  });
  a.equal(w.workspaceFolders[0].name, 'child');
}));

apiCase([
  'workspace.findFiles', 'workspace.getConfiguration', 'workspace.onDidChangeConfiguration',
  'ConfigurationChangeEvent.affectsConfiguration', 'WorkspaceConfiguration.has', 'WorkspaceConfiguration.get',
  'WorkspaceConfiguration.get#2', 'WorkspaceConfiguration.inspect', 'WorkspaceConfiguration.[index]', 'WorkspaceConfiguration.update'
], 'findFiles honors each root’s live files.exclude and sibling rules while null disables exclusions', () => probe(async (v, a, host) => {
  const path = require('node:path'), fs = require('node:fs');
  const root = process.env.SIDEX_BUN_SHIM_DIR;
  const [first, second] = ['a', 'b'].map(dir => path.join(root, dir));
  for (const folder of [first, second]) {
    fs.mkdirSync(folder);
    for (const file of ['demo.js', 'demo.ts', 'app.js']) fs.writeFileSync(path.join(folder, file), '');
  }
  const w = v.workspace;
  host.handleMessage({ type: 'initialize', params: { workspaceFolders: [first, second] } });
  const uri = v.Uri.file(first);
  const config = w.getConfiguration('files', uri);
  const changes = [];
  w.onDidChangeConfiguration(e => changes.push([e.affectsConfiguration('files.exclude', uri), e.affectsConfiguration('other')]));
  const exclude = { '**/*.js': { when: '$(basename).ts' }, '**/app.js': true };
  host.handleMessage({ type: 'setConfiguration', params: { scopes: [{ settings: {} }, { folder: first,
    settings: { 'files.exclude': { value: exclude, workspaceFolderValue: exclude } } }] } });
  a.deepEqual(changes, [[true, false]]);
  a.equal(config.has('exclude'), true);
  a.deepEqual(config.get('exclude'), exclude);
  a.equal(config.get('absent', 'fallback'), 'fallback');
  a.deepEqual(config.inspect('exclude').workspaceFolderValue, exclude);
  a.deepEqual(config.exclude, exclude);
  const search = async (...args) => (await w.findFiles('**/*.js', ...args)).map(u => path.relative(root, u.fsPath).split(path.sep).join('/')).sort();
  a.deepEqual(await search(), ['b/app.js', 'b/demo.js']);
  a.equal((await search(null)).length, 4);
  a.equal((await search(null, 1)).length, 1);
  a.deepEqual(await search(null, 10, { isCancellationRequested: true }), []);
  await config.update('exclude', {}, v.ConfigurationTarget.WorkspaceFolder);
  a.equal((await search()).length, 4);
}));

apiCase(['workspace.updateWorkspaceFolders', 'workspace.workspaceFile', 'workspace.name', 'WorkspaceFolder.name'],
  'desktop folder bridge sends named snapshots and rejects stale or foreign edits before changing folders', async () => {
    const { URI } = await import('../../src/vs/base/common/uri.ts');
    const { transformSync } = await import('esbuild');
    const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
    const methods = source.slice(source.indexOf('private async _updateWorkspaceFolders('), source.indexOf('private _sendExtensionSettings('));
    const { code } = transformSync('class Bridge { ' + methods + ' }', { loader: 'ts' });
    const Bridge = new Function('URI', 'ILabelService', 'IWorkspaceEditingService', code + 'return Bridge;')(URI, 'label', 'edit');
    const bridge = new Bridge();
    const root = URI.file('/app'), extra = URI.file('/lib');
    const workspace = { id: 'id', configuration: URI.file('/demo.code-workspace'), folders: [{ uri: root, name: 'Client' }] };
    const messages = [], edits = [];
    bridge.workspaceContextService = { getWorkspace: () => workspace };
    bridge.instantiationService = { invokeFunction: run => run({ get: key => key === 'edit'
      ? { async updateFolders(...args) { edits.push(args); } }
      : { getWorkspaceLabel: () => 'Demo' } }) };
    bridge._sendExtensionSettings = () => {};
    bridge._nextId = () => 1;
    bridge._tabGroups = { windowId: 'a' };
    bridge._send = msg => messages.push(msg);
    bridge._sendWorkspaceFolders();
    const snapshot = messages[0].params;
    assert.deepEqual(snapshot.workspaceFolders, [root.fsPath]);
    assert.deepEqual(snapshot.workspaceFolderNames, ['Client']);
    assert.equal(snapshot.workspaceFile, workspace.configuration.toString());
    assert.equal(snapshot.workspaceName, 'Demo');
    const edit = { windowId: 'a', start: 0, deleteCount: 1, expectedRoots: snapshot.workspaceFolders,
      foldersToAdd: [{ name: 'Library', uri: extra.toString() }] };
    assert.equal(await bridge._updateWorkspaceFolders({ ...edit, windowId: 'b' }), false);
    assert.equal(await bridge._updateWorkspaceFolders({ ...edit, expectedRoots: [extra.fsPath] }), false);
    assert.equal(await bridge._updateWorkspaceFolders({ ...edit, foldersToAdd: [{ uri: 'mem:/x' }] }), false);
    assert.equal(edits.length, 0);
    assert.equal(await bridge._updateWorkspaceFolders(edit), true);
    assert.equal(edits.length, 1);
    assert.deepEqual(edits[0].slice(0, 2), [0, 1]);
    assert.equal(edits[0][2][0].uri.toString(), extra.toString());
    assert.equal(edits[0][2][0].name, 'Library');
  });

apiCase(['WorkspaceEdit.set#3', 'WorkspaceEdit.set#4', 'WorkspaceEditEntryMetadata.label',
  'WorkspaceEditEntryMetadata.needsConfirmation'], 'workspace notebook edits apply both plain and annotated batches', () =>
  probe(async (v, a) => {
    const doc = await v.workspace.openNotebookDocument('demo', new v.NotebookData([]));
    const edit = new v.WorkspaceEdit();
    const cell = new v.NotebookCellData(v.NotebookCellKind.Code, 'print(1)', 'python');
    const metadata = { label: 'Set tags', needsConfirmation: false };
    edit.set(doc.uri, [v.NotebookEdit.insertCells(0, [cell])]);
    edit.set(doc.uri, [[v.NotebookEdit.updateCellMetadata(0, { tags: ['demo'] }), metadata],
      [v.NotebookEdit.updateNotebookMetadata({ kernel: 'python' }), undefined]]);
    a.deepEqual(edit._edits[1].metadata, { label: 'Set tags', needsConfirmation: false });
    a.equal(await v.workspace.applyEdit(edit), true);
    a.equal(doc.cellAt(0).document.getText(), 'print(1)');
    a.deepEqual(doc.cellAt(0).metadata.tags, ['demo']);
    a.equal(doc.metadata.kernel, 'python');
  }));

apiCase(['DataTransferItem.constructor', 'DataTransferItem.value', 'DataTransferItem.asString', 'DataTransferItem.asFile',
  'DataTransfer.get', 'DataTransfer.set', 'DataTransfer.forEach', 'DataTransfer.[Symbol.iterator]',
  'DataTransferFile.name', 'DataTransferFile.uri', 'DataTransferFile.data'],
'data transfer replaces MIME entries case-insensitively and lazily resolves files during a drop', () => probe(async (v, a, host) => {
  const transfer = new v.DataTransfer();
  const payload = { file: 'a.txt' };
  const item = new v.DataTransferItem(payload);
  const text = new v.DataTransferItem('plain');
  a.equal(item.value, payload);
  a.equal(await item.asString(), JSON.stringify(payload));
  a.equal(await text.asString(), 'plain');
  a.equal(item.asFile(), undefined);
  transfer.set('TEXT/Plain', item);
  transfer.set('application/JSON', item);
  transfer.set('text/plain', text);
  a.equal(transfer.get('text/PLAIN'), text);
  a.equal(transfer.get('text/html'), undefined);
  const entries = [['text/plain', text], ['application/json', item]];
  a.deepEqual([...transfer], entries);
  const seen = [];
  transfer.forEach(function (value, type, owner) {
    a.equal(owner, transfer);
    this.push([type, value]);
  }, seen);
  a.deepEqual(seen, entries);
  const { provideTransferEdit } = require('./src-tauri/extension-host/transfer-providers.cjs');
  let requests = 0;
  host.on('event', msg => {
    if (msg.type === 'resolveTransferFile') {
      requests++;
      a.equal(msg.id, 'test-file');
      host.handleMessage({ type: 'messageResponse', params: { requestId: msg.requestId, value: 'YQ==' } });
    }
  });
  let dropped = false;
  const provider = { async provideDocumentDropEdits(_, __, data) {
    const file = data.get('files').asFile();
    a.equal(file.name, 'a.txt');
    a.equal(file.uri.path, '/a.txt');
    a.equal(requests, 0);
    a.deepEqual(await file.data(), Uint8Array.of(97));
    a.deepEqual(await file.data(), Uint8Array.of(97));
    dropped = true;
  } };
  await provideTransferEdit(v, host, { provider }, { version: 1 }, { version: 1, position: { line: 0, character: 0 },
    items: [{ mime: 'files', file: { id: 'test-file', uri: 'file:///a.txt', name: 'a.txt' } }] }, { isCancellationRequested: false });
  a.equal(dropped, true);
  a.equal(requests, 1);
  payload.self = payload;
  await a.rejects(item.asString(), TypeError);
}));
