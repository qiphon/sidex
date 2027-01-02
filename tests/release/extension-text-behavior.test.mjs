import { expect } from 'bun:test';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Run the deployed CommonJS host in isolation: its vscode require hook is global.
function worker(body) {
  const shim = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '--no-install', '-e', [
      "const assert = require('node:assert/strict');",
      "const host = require('./src-tauri/extension-host/host.cjs');",
      "process.removeAllListeners('uncaughtException');",
      "const vs = globalThis.__sidex_vscode_shim__;",
      "const { Position, Range, Selection, languages, workspace, window, Uri } = vs;",
      "const send = (type, params = {}) => host.handleMessage({ id: 1, type, params });",
      "const uri = Uri.file(require('path').resolve('project/input.ts')), key = uri.toString();",
      "send('documentOpened', { uri: key, languageId: 'typescript', text:'用户-ID 😀\\r\\n \\r\\n123.4', version: 3 });",
      "send('editorsDelta', { addedEditors: [{id:'e', documentUri:key}], newActiveEditor:'e' });",
      "const editor = window.activeTextEditor, doc = editor.document, events = [];",
      "host.on('event', e => events.push(e));",
      'await (' + body.toString() + ')();',
      "console.log('verified'); process.exit(0);"
    ].join('\n')], { timeout: 4500, env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules } });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString(), result.stderr.toString()).toContain('verified');
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}

apiCase(['Position.constructor', 'Position.line', 'Position.character', 'Position.translate', 'Position.translate#2', 'Position.with', 'Position.with#2',
  'Position.isBefore', 'Position.isAfter', 'Position.isEqual', 'Position.compareTo', 'Position.isBeforeOrEqual', 'Position.isAfterOrEqual'],
'positions reject negative coordinates and preserve no-op identity', () => worker(() => {
  const p = new Position(1, 2);
  const q = p.translate({ characterDelta: 3 });
  assert.equal(q.line, 1);
  assert.equal(q.character, 5);
  assert.ok(p.isBefore(q) && q.isAfter(p) && p.isBeforeOrEqual(p) && p.isAfterOrEqual(p));
  assert.ok(q.with({ character: 2 }).isEqual(p));
  assert.equal(q.compareTo(p), 1);
  assert.equal(p.with(1, 2), p);
  assert.equal(p.translate(0, 0), p);
  assert.throws(() => new Position(-1, 0));
  assert.throws(() => p.translate(0, -3));
}));

apiCase(['Range.constructor', 'Range.constructor#2', 'Range.start', 'Range.end', 'Range.contains', 'Range.isEqual', 'Range.isEmpty', 'Range.isSingleLine',
  'Range.intersection', 'Range.union', 'Range.with', 'Range.with#2', 'Selection.constructor', 'Selection.constructor#2', 'Selection.anchor', 'Selection.active',
  'Selection.isReversed', 'Location.constructor', 'Location.uri', 'Location.range'],
'range normalization, selection direction and point locations', () => worker(() => {
  const a = new Position(0, 1), b = new Position(2, 0);
  const r = new Range(b, a), s = new Selection(b, a);
  assert.ok(s.isReversed && s.anchor === b && s.active === a && r.start === a && r.end === b);
  assert.ok(!r.isSingleLine && !r.isEmpty && s.isEqual(r));
  const child = new Range(0, 2, 1, 1);
  assert.ok(r.contains(child) && r.intersection(child).isEqual(child));
  assert.equal(r.intersection(new Range(3, 0, 5, 1)), undefined);
  assert.equal(child.union(r), r);
  assert.equal(r.with({ start: a }), r);
  assert.equal(r.with(a, b), r);
  assert.ok(new Selection(2, 0, 0, 1).isEqual(r));
  assert.throws(() => new Range({}, {}));
  const location = new vs.Location(uri, b);
  assert.equal(location.uri, uri);
  assert.ok(location.range.isEmpty && location.range.start.isEqual(b));
}));

apiCase(['TextDocument.uri', 'TextDocument.fileName', 'TextDocument.encoding', 'TextDocument.version', 'TextDocument.languageId',
  'TextDocument.eol', 'EndOfLine.CRLF', 'TextDocument.getText', 'TextDocument.getWordRangeAtPosition', 'TextDocument.lineCount',
  'TextDocument.lineAt', 'TextDocument.lineAt#2', 'TextDocument.validateRange', 'TextDocument.validatePosition', 'TextDocument.offsetAt', 'TextDocument.positionAt',
  'TextLine.text', 'TextLine.lineNumber', 'TextLine.firstNonWhitespaceCharacterIndex', 'TextLine.range', 'TextLine.rangeIncludingLineBreak',
  'TextLine.isEmptyOrWhitespace', 'languages.getLanguages', 'languages.match', 'languages.setLanguageConfiguration'],
'word ranges use configured language patterns, UTF-16 positions and CRLF', () => worker(async () => {
  assert.equal(doc.uri.toString(), key);
  assert.equal(doc.fileName, uri.fsPath);
  assert.equal(doc.version, 3);
  assert.equal(doc.languageId, 'typescript');
  assert.ok((await languages.getLanguages()).includes('typescript'));
  assert.equal(languages.match(['java', { scheme: 'file', language: 'typescript' }], doc), 10);
  assert.equal(languages.match({ scheme: 'untitled', language: 'typescript' }, doc), 0);
  assert.equal(doc.lineCount, 3);
  assert.equal(doc.eol, vs.EndOfLine.CRLF);
  const line = doc.lineAt(new Position(1, 0));
  assert.equal(doc.lineAt(1).text, line.text);
  assert.equal(line.text, ' ');
  assert.equal(line.lineNumber, 1);
  assert.equal(line.firstNonWhitespaceCharacterIndex, 1);
  assert.ok(line.isEmptyOrWhitespace);
  assert.equal(doc.getText(line.range), ' ');
  assert.equal(doc.getText(line.rangeIncludingLineBreak), ' \r\n');
  const end = doc.validatePosition(new Position(9, 1));
  assert.ok(doc.validateRange(new Range(2, 0, 9, 1)).end.isEqual(end));
  assert.ok(doc.positionAt(doc.offsetAt(end)).isEqual(end));
  assert.equal(doc.encoding, 'utf8');
  const word = (line, ch) => doc.getText(doc.getWordRangeAtPosition(new Position(line, ch)));
  assert.equal(word(0, 1), '用户');
  assert.equal(word(2, 3), '123.4');
  const registration = languages.setLanguageConfiguration('typescript', { wordPattern: /[\p{Letter}-]+/u });
  assert.equal(word(0, 1), '用户-ID');
  registration.dispose();
  assert.equal(word(0, 1), '用户');
  assert.throws(() => languages.setLanguageConfiguration('typescript', { wordPattern: /a*/ }));
}));

apiCase(['workspace.openTextDocument', 'workspace.openTextDocument#3', 'workspace.textDocuments', 'workspace.onDidOpenTextDocument', 'workspace.onDidCloseTextDocument',
  'languages.setTextDocumentLanguage', 'TextDocument.isClosed', 'TextDocument.isUntitled', 'TextDocument.isDirty'],
'opening is idempotent, missing files reject and language changes close then reopen', () => worker(async () => {
  const lifecycle = [];
  workspace.onDidOpenTextDocument(d => lifecycle.push(['open', d.languageId]));
  workspace.onDidCloseTextDocument(d => lifecycle.push(['close', d.languageId]));
  const untitled = await workspace.openTextDocument({ language: 'json', content: '{}' });
  assert.ok(untitled.isUntitled && untitled.isDirty && !untitled.isClosed);
  assert.equal(await workspace.openTextDocument(untitled.uri), untitled);
  assert.equal(await languages.setTextDocumentLanguage(untitled, 'typescript'), untitled);
  assert.equal(await languages.setTextDocumentLanguage(untitled, 'typescript'), untitled);
  assert.deepEqual(lifecycle, [['open', 'json'], ['close', 'json'], ['open', 'typescript']]);
  assert.ok(workspace.textDocuments.includes(untitled));
  send('documentClosed', { uri: untitled.uri.toString() });
  assert.ok(untitled.isClosed && !workspace.textDocuments.includes(untitled));
  await assert.rejects(workspace.openTextDocument(Uri.joinPath(uri, 'missing')));
}));

apiCase(['workspace.openTextDocument', 'workspace.openTextDocument#2', 'TextDocument.encoding', 'TextDocument.getText', 'workspace.onDidOpenTextDocument'],
'file documents honor the requested encoding, strip BOMs and only open once', () => worker(async () => {
  const fs = require('fs'), path = require('path');
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'sidex-api-'));
  try {
    const file = path.join(root, 'utf16.txt');
    fs.writeFileSync(file, '\ufeff你好', 'utf16le');
    let opened = 0;
    workspace.onDidOpenTextDocument(() => opened++);
    const [a, b] = await Promise.all([workspace.openTextDocument(file), workspace.openTextDocument(Uri.file(file))]);
    assert.equal(a, b);
    assert.equal(a.encoding, 'utf16le');
    assert.equal(a.getText(), '你好');
    assert.equal(opened, 1);
    const latin = path.join(root, 'latin.txt');
    fs.writeFileSync(latin, 'café', 'latin1');
    const c = await workspace.openTextDocument(latin, { encoding: 'latin1' });
    assert.equal(c.getText(), 'café');
    assert.equal(c.encoding, 'latin1');
  } finally { fs.rmSync(root, { recursive: true }); }
}));

apiCase(['workspace.onDidChangeTextDocument', 'TextDocumentChangeEvent.document', 'TextDocumentChangeEvent.reason',
  'TextDocumentChangeEvent.contentChanges', 'TextDocumentContentChangeEvent.rangeOffset', 'TextDocumentContentChangeEvent.rangeLength',
  'TextDocumentContentChangeEvent.text', 'TextDocumentContentChangeEvent.range', 'TextDocumentChangeReason.Undo', 'TextDocumentChangeReason.Redo'],
'undo and redo preserve the document identity, reason and typed change range', () => worker(() => {
  const changes = [];
  workspace.onDidChangeTextDocument(e => changes.push(e));
  for (const reason of [vs.TextDocumentChangeReason.Undo, vs.TextDocumentChangeReason.Redo]) {
    const text = reason === 1 ? 'a' : '用';
    const range = new Range(0, 0, 0, 1);
    send('documentChanged', { uri:key, previousVersion:doc.version, version:doc.version + 1, reason, isDirty:true,
      changes:[{ range, rangeOffset:0, rangeLength:1, text }] });
    const event = changes.at(-1);
    assert.equal(event.document, doc);
    assert.equal(event.reason, reason);
    const [edit] = event.contentChanges;
    assert.ok(edit.range.isEqual(range) && edit.rangeOffset === 0 && edit.rangeLength === 1);
    assert.equal(edit.text, text);
    assert.equal(doc.getText(range), text);
  }
}));

apiCase(['DiagnosticCollection.name', 'DiagnosticCollection.set', 'DiagnosticCollection.set#2', 'DiagnosticCollection.has', 'DiagnosticCollection.get',
  'DiagnosticCollection.forEach', 'DiagnosticCollection.clear', 'DiagnosticCollection.delete', 'DiagnosticCollection.dispose',
  'Diagnostic.constructor', 'Diagnostic.message', 'Diagnostic.range', 'Diagnostic.severity', 'Diagnostic.source', 'Diagnostic.code',
  'Diagnostic.tags', 'Diagnostic.relatedInformation', 'DiagnosticRelatedInformation.constructor', 'DiagnosticRelatedInformation.location',
  'DiagnosticRelatedInformation.message', 'DiagnosticSeverity.Warning', 'DiagnosticSeverity.Error', 'DiagnosticTag.Unnecessary',
  'languages.onDidChangeDiagnostics', 'languages.getDiagnostics', 'languages.getDiagnostics#2', 'languages.createDiagnosticCollection', 'DiagnosticChangeEvent.uris'],
'batched diagnostics merge by URI and collection, and disposal clears only its own markers', () => worker(() => {
  const changed = [];
  languages.onDidChangeDiagnostics(e => changed.push(e.uris.map(u => u.toString())));
  const a = languages.createDiagnosticCollection('lint'), b = languages.createDiagnosticCollection('lint');
  const other = Uri.joinPath(uri, 'other'), range = new Range(0, 0, 0, 1);
  const first = new vs.Diagnostic(range, 'unused', vs.DiagnosticSeverity.Warning);
  first.source = 'lint'; first.tags = [vs.DiagnosticTag.Unnecessary]; first.code = { value: 5, target: other };
  first.relatedInformation = [new vs.DiagnosticRelatedInformation(new vs.Location(other, range), 'defined here')];
  const last = new vs.Diagnostic(range, 'error');
  assert.equal(a.name, 'lint');
  assert.equal(last.severity, vs.DiagnosticSeverity.Error);
  a.set([[uri, [first]], [other, [last]], [uri, undefined], [uri, [last]], [uri, [first]]]);
  assert.deepEqual(a.get(uri), [last, first]);
  assert.ok(a.has(uri) && Object.isFrozen(a.get(uri)));
  assert.deepEqual(changed, [[key, other.toString()]]);
  assert.ok([...a].every(([resource]) => resource instanceof Uri));
  const context = { count:0 };
  a.forEach(function(resource, items, owner) {
    assert.equal(owner, a);
    assert.equal(resource.toString(), [...a][this.count++][0].toString());
    assert.deepEqual(items, owner.get(resource));
  }, context);
  assert.equal(context.count, 2);
  b.set(uri, [last]);
  assert.deepEqual(languages.getDiagnostics(uri), [last, first, last]);
  const d = languages.getDiagnostics(uri)[1];
  assert.ok(d.range.isEqual(range) && d.message === 'unused' && d.source === 'lint' && d.code.target === other);
  assert.equal(d.severity, 1);
  assert.deepEqual(d.tags, [1]);
  assert.equal(d.relatedInformation[0].location.uri, other);
  assert.equal(d.relatedInformation[0].message, 'defined here');
  assert.equal(events.at(-1).diagnostics[1].relatedInformation[0].message, 'defined here');
  a.delete(other);
  assert.equal(a.has(other), false);
  a.clear();
  assert.deepEqual(languages.getDiagnostics(), [[uri, [last]]]);
  assert.equal(events.at(-1).diagnostics.length, 1);
  b.dispose();
  assert.deepEqual(languages.getDiagnostics(), []);
  assert.deepEqual(events.at(-1).diagnostics, []);
  assert.throws(() => b.set(uri, [first]));
  b.dispose();
}));

apiCase(['SemanticTokensLegend.constructor', 'SemanticTokensLegend.tokenTypes', 'SemanticTokensLegend.tokenModifiers',
  'SemanticTokensBuilder.constructor', 'SemanticTokensBuilder.push', 'SemanticTokensBuilder.push#2', 'SemanticTokensBuilder.build',
  'SemanticTokens.constructor', 'SemanticTokens.data', 'SemanticTokens.resultId'],
'semantic tokens sort and delta encode both overloads using the legend', () => worker(() => {
  const legend = new vs.SemanticTokensLegend(['variable','class'], ['readonly','static']);
  assert.equal(legend.tokenTypes[1], 'class');
  assert.equal(legend.tokenModifiers[0], 'readonly');
  const builder = new vs.SemanticTokensBuilder(legend);
  builder.push(2, 4, 1, 0);
  builder.push(new Range(0, 2, 0, 5), 'class', ['static','readonly']);
  builder.push(2, 8, 3, 1, 1);
  const result = builder.build('snapshot');
  assert.ok(result instanceof vs.SemanticTokens);
  assert.equal(result.resultId, 'snapshot');
  assert.deepEqual(result.data, new Uint32Array([0,2,3,1,3, 2,4,1,0,0, 0,4,3,1,1]));
  assert.deepEqual(new vs.SemanticTokens(result.data).data, result.data);
  assert.throws(() => builder.push(new Range(0, 1, 1, 2), 'class'));
  assert.throws(() => builder.push(new Range(1, 1, 1, 2), 'unknown'));
  assert.throws(() => builder.push(new Range(1, 1, 1, 2), 'class', ['unknown']));
}));

apiCase(['SnippetString.constructor', 'SnippetString.value', 'SnippetString.appendVariable', 'SnippetString.appendChoice',
  'SnippetString.appendPlaceholder', 'SnippetString.appendText', 'SnippetString.appendTabstop',
  'WorkspaceEdit', 'WorkspaceEdit.set', 'WorkspaceEdit.set#2', 'WorkspaceEdit.has', 'WorkspaceEdit.size', 'WorkspaceEdit.entries', 'WorkspaceEdit.get',
  'WorkspaceEdit.replace', 'WorkspaceEdit.delete', 'WorkspaceEdit.insert', 'WorkspaceEdit.createFile', 'WorkspaceEdit.renameFile', 'WorkspaceEdit.deleteFile',
  'TextEdit.constructor', 'TextEdit.insert', 'TextEdit.replace', 'TextEdit.delete', 'TextEdit.setEndOfLine', 'TextEdit.range', 'TextEdit.newText',
  'TextEdit.newEol', 'EndOfLine.LF', 'SnippetTextEdit.insert', 'SnippetTextEdit.replace', 'SnippetTextEdit.range', 'SnippetTextEdit.snippet'],
'workspace edits append text entries in order, keeping metadata, snippets and file operations distinct', () => worker(() => {
  const s = new vs.SnippetString().appendText('a$').appendPlaceholder(n => n.appendChoice(['x,y','z|']))
    .appendVariable('VAR', n => n.appendTabstop()).appendTabstop(0);
  assert.equal(s.value, 'a\\$' + '$' + '{1:$' + '{2|x\\,y,z\\||}}$' + '{VAR:$3}$0');
  const edit = new vs.WorkspaceEdit(), target = Uri.joinPath(uri, 'other');
  assert.ok(edit instanceof vs.WorkspaceEdit);
  const range = new Range(0, 0, 0, 1), pos = range.start;
  const meta = { label: 'change', needsConfirmation: true };
  edit.createFile(target, { contents: Uint8Array.of(1) });
  edit.replace(uri, range, 'x', meta);
  edit.insert(uri, pos, 'y', meta);
  edit.delete(uri, range, meta);
  const text = [vs.TextEdit.replace(range, 'a'), vs.TextEdit.insert(pos,'b'), vs.TextEdit.delete(range), vs.TextEdit.setEndOfLine(vs.EndOfLine.LF)];
  edit.set(uri, text);
  const snippet = vs.SnippetTextEdit.insert(pos, s);
  assert.equal(snippet.snippet, s);
  assert.ok(snippet.range.isEmpty);
  edit.set(target, [[snippet,meta], [vs.SnippetTextEdit.replace(range, s), meta]]);
  edit.renameFile(target, uri);
  edit.deleteFile(target);
  assert.equal(edit.size, 1);
  assert.ok(!edit.has(target) && edit.has(uri));
  assert.equal(edit.entries()[0][0].toString(), key);
  assert.deepEqual(edit.get(uri).map(e => e.newText), ['x','y','','a','b','','']);
  assert.deepEqual(edit.get(uri)[3], new vs.TextEdit(range,'a'));
  assert.ok(edit.get(uri)[4].range.isEmpty);
  assert.equal(edit.get(uri)[6].newEol, 1);
  const wire = host._serializeWorkspaceEdit(edit);
  assert.equal(wire[0].contents, 'AQ==');
  assert.ok(wire.slice(1,4).every(e => e.metadata === meta));
  assert.ok(wire[8].insertAsSnippet && wire[9].insertAsSnippet);
  assert.equal(wire[10].oldUri, target.toString());
  assert.equal(wire[11].oldUri, target.toString());
  edit.set(uri, undefined);
  assert.equal(edit.has(uri), false);
  assert.equal(host._serializeWorkspaceEdit(edit).length, 5);
}));

apiCase(['TextEditor.document', 'TextEditor.options', 'TextEditorOptions.tabSize', 'TextEditorOptions.indentSize',
  'TextEditorOptions.insertSpaces', 'TextEditorOptions.cursorStyle', 'TextEditorOptions.lineNumbers',
  'TextEditorCursorStyle.Block', 'TextEditorLineNumbersStyle.Relative',
  'window.onDidChangeTextEditorOptions', 'TextEditorOptionsChangeEvent.options', 'TextEditorOptionsChangeEvent.textEditor'],
'editor option setters update the workbench and incoming options never echo', () => worker(() => {
  assert.equal(editor.document, doc);
  const options = editor.options;
  options.tabSize = '2';
  options.tabSize = 2;
  options.tabSize = 0;
  assert.equal(options.tabSize, 2);
  assert.deepEqual(events.map(e => e.options), [{tabSize: 2}]);
  editor.options = { indentSize: 6, insertSpaces: false, cursorStyle:vs.TextEditorCursorStyle.Block, lineNumbers:vs.TextEditorLineNumbersStyle.Relative };
  assert.equal(editor.options, options);
  assert.deepEqual(events.at(-1).options, { indentSize: 6, insertSpaces:false, cursorStyle:2, lineNumbers:2 });
  let received;
  window.onDidChangeTextEditorOptions(e => received = e);
  send('editorPropertiesChanged', {editorId:'e',options:{tabSize:8}});
  assert.equal(received.textEditor,editor);
  assert.equal(received.options.tabSize, 8);
  assert.equal(options.tabSize,8);
  assert.equal(events.length,2);
}));

apiCase(['languages.createLanguageStatusItem', 'LanguageStatusItem.id', 'LanguageStatusItem.name', 'LanguageStatusItem.selector',
  'LanguageStatusItem.severity', 'LanguageStatusItem.text', 'LanguageStatusItem.detail', 'LanguageStatusItem.busy', 'LanguageStatusItem.command',
  'LanguageStatusItem.accessibilityInformation', 'LanguageStatusItem.dispose', 'LanguageStatusSeverity.Information', 'LanguageStatusSeverity.Error'],
'language status updates are scoped, coalesced and replayable until disposal', () => worker(async () => {
  const create = () => host._activationContext.run({id:'demo.ext',displayName:'Demo'}, () => languages.createLanguageStatusItem('index','typescript'));
  const item = create();
  assert.throws(create);
  assert.equal(item.id, 'index');
  assert.equal(item.name,'Demo');
  assert.equal(item.selector, 'typescript');
  assert.equal(item.severity,vs.LanguageStatusSeverity.Information);
  item.text = 'Stopped';
  item.detail = 'No index';
  item.severity = vs.LanguageStatusSeverity.Error;
  item.busy = true;
  item.command = { command:'demo.open', title:'Inspect', arguments:[1] };
  item.accessibilityInformation = { label:'Index stopped' };
  await Bun.sleep(5);
  const [state] = send('getExtensionState').result.languageStatusItems;
  assert.equal(state.id, 'demo.ext/index');
  assert.equal(state.source,'Demo');
  assert.equal(state.selector,'typescript');
  assert.equal(state.label,'Stopped');
  assert.equal(state.detail,'No index');
  assert.equal(state.severity,3);
  assert.equal(state.busy,true);
  assert.equal(state.command.id,'demo.open');
  assert.deepEqual(state.command.arguments,[1]);
  assert.equal(state.accessibilityInfo.label,'Index stopped');
  assert.equal(events.filter(e => e.type === 'languageStatusChanged').length, 1);
  item.dispose();
  assert.equal(events.at(-1).type, 'languageStatusRemoved');
  assert.deepEqual(send('getExtensionState').result.languageStatusItems, []);
  const next = create();
  item.dispose();
  next.dispose();
}));

apiCase(['commands.registerCommand', 'commands.executeCommand', 'commands.getCommands', 'commands.registerTextEditorCommand',
  'window.activeTextEditor', 'window.visibleTextEditors', 'TextEditor.edit', 'TextEditorEdit.insert', 'TextEditorEdit.delete',
  'TextEditorEdit.replace', 'TextEditorEdit.setEndOfLine', 'TextEditor.selection', 'TextEditor.selections',
  'TextEditor.insertSnippet', 'TextEditor.revealRange', 'TextEditorRevealType.AtTop', 'Disposable.dispose'],
'commands bind thisArg, edit once and keep selections and snippet locations', () => worker(async () => {
  const context = { first:'first' };
  const registration = vs.commands.registerCommand('_demo.private', function() { return this.first; }, context);
  assert.equal(await vs.commands.executeCommand('_demo.private'),'first');
  assert.ok((await vs.commands.getCommands()).includes('_demo.private'));
  assert.ok(!(await vs.commands.getCommands(true)).includes('_demo.private'));
  registration.dispose();
  assert.ok(!(await vs.commands.getCommands()).includes('_demo.private'));
  assert.equal(window.activeTextEditor, window.visibleTextEditors[0]);
  const selection = new Selection(0,1,0,0);
  editor.selection = selection;
  assert.equal(editor.selections[0], selection);
  editor.selections = [selection, new Selection(1,0,1,1)];
  assert.equal(events.at(-1).selections.length, 2);
  editor.revealRange(selection,vs.TextEditorRevealType.AtTop);
  assert.equal(events.at(-1).revealType,3);
  host.on('event',e => { if (e.requestId) send('messageResponse', {requestId:e.requestId,value:true}); });
  vs.commands.registerTextEditorCommand('demo.replace', (ed, edit) => {
    assert.equal(ed,editor);
    edit.replace(selection,'hi');
    edit.insert(new Position(2,0),'item');
    edit.delete(new Range(1,0,1,1));
    edit.setEndOfLine(vs.EndOfLine.LF);
  });
  await vs.commands.executeCommand('demo.replace');
  assert.deepEqual(events.at(-1).edits.map(edit => edit.text), ['hi','item','']);
  assert.equal(events.at(-1).eol,1);
  await assert.rejects(editor.edit(edit => { edit.delete(selection); edit.replace(selection,'other'); }));
  assert.equal(await editor.insertSnippet(new vs.SnippetString('text')), true);
  assert.equal(events.at(-1).ranges.length,2);
}));

// Exercise the actual workbench handlers without bootstrapping the desktop shell.
async function bridge(methods) {
  const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
  const { transform } = await import('esbuild');
  const { URI } = await import('../../src/vs/base/common/uri.ts');
  const { MarkerSeverity } = await import('../../src/vs/platform/markers/common/markers.ts');
  const body = methods.map(name => {
    const start = Math.max(source.indexOf('\tprivate ' + name + '('), source.indexOf('\tprivate async ' + name + '('));
    if (start < 0) throw new Error('Missing bridge method ' + name);
    return source.slice(start, source.indexOf('\n\t}', start) + 3);
  });
  const { code } = await transform('class Host { ' + body.join('\n') + ' }', {loader: 'ts'});
  return new Function('URI', 'MarkerSeverity', 'cursorStyleToString', code + ';return new Host();')(URI, MarkerSeverity, n => ['','line','block'][n]);
}

apiCase(['DiagnosticTag.Deprecated', 'Diagnostic.relatedInformation', 'Diagnostic.code'],
'Problems markers retain linked resources, positions, tags and zero-valued codes', async () => {
  const host = await bridge(['_onDiagnosticsChanged']);
  let marker;
  host.markerService = {changeOne: (_, _uri, markers) => [marker] = markers};
  host._onDiagnosticsChanged('file:///project/a.ts', [{
    severity:1, code:0, message:'old', tags:[2],
    relatedInformation:[{message:'source', location:{uri:{scheme:'file',path:'/project/b.ts'},
      range:{start:{line:2,character:3},end:{line:4,character:5}}}}]
  }], 'test');
  expect(marker.code).toBe('0');
  expect(marker.tags).toEqual([2]);
  expect(marker.relatedInformation[0]).toMatchObject({message:'source', startLineNumber:3, startColumn:4, endLineNumber:5, endColumn:6});
  expect(marker.relatedInformation[0].resource.toString()).toBe('file:///project/b.ts');
});

apiCase(['TextEditorOptions.cursorStyle', 'TextEditorOptions.lineNumbers', 'TextEditorOptions.indentSize', 'TextEditorOptions.tabSize',
  'TextEditorOptions.insertSpaces', 'TextEditorLineNumbersStyle.Interval'],
'workbench translates cursor and interval line numbers and detects indentation', async () => {
  const host = await bridge(['_onTrySetOptions']);
  const calls = [];
  const model = { getOptions:()=>({tabSize:4,insertSpaces:true}), updateOptions:o => calls.push(o), detectIndentation:(...args)=>calls.push(args) };
  host._findTrackedEditor = () => ({getModel:()=>model, updateOptions:o=>calls.push(o)});
  host._onTrySetOptions('e',{cursorStyle:2,lineNumbers:3,tabSize:2,indentSize:5,insertSpaces:false});
  expect(calls).toEqual([{cursorStyle:'block',lineNumbers:'interval'}, {tabSize:2,indentSize:5,insertSpaces:false}]);
  host._onTrySetOptions('e',{tabSize:'auto',insertSpaces:false});
  expect(calls.at(-1)).toEqual([false,4]);
});

apiCase(['LanguageStatusItem.id','LanguageStatusItem.selector', 'LanguageStatusItem.text','LanguageStatusItem.dispose'],
'workbench replays live language statuses and clears vanished entries', async () => {
  const host = await bridge(['_restoreWindowRegistrations','_setLanguageStatus']);
  const { DisposableMap } = await import('../../src/vs/base/common/lifecycle.ts');
  host._languageStatusItems = new DisposableMap();
  const calls = [];
  host.languageStatusService = {addStatus: status => {
    calls.push(status);
    return {dispose:()=>calls.push('disposed ' + status.id)};
  }};
  const item = {id:'demo.ext/index',selector:'typescript',label:'Ready'};
  host._restoreWindowRegistrations({languageStatusItems:[item]});
  expect(calls).toEqual([item]);
  host._restoreWindowRegistrations({});
  expect(calls).toHaveLength(1);
  host._restoreWindowRegistrations({languageStatusItems:[]});
  expect(calls.at(-1)).toEqual('disposed demo.ext/index');
  host._languageStatusItems.dispose();
});

apiCase(['window.createQuickPick', 'window.createInputBox', 'QuickInput.title', 'QuickInput.step', 'QuickInput.totalSteps',
  'QuickInput.busy', 'QuickInput.enabled', 'QuickInput.ignoreFocusOut', 'QuickInput.show', 'QuickInput.hide', 'QuickInput.onDidHide',
  'QuickInput.dispose', 'QuickPick.prompt', 'QuickPick.placeholder', 'QuickPick.items', 'QuickPick.selectedItems', 'QuickPick.activeItems',
  'QuickPick.buttons', 'QuickPick.value', 'QuickPick.onDidChangeValue', 'QuickPick.onDidChangeActive', 'QuickPick.onDidChangeSelection',
  'QuickPick.onDidAccept', 'QuickPick.onDidTriggerButton', 'QuickPick.onDidTriggerItemButton', 'QuickPick.canSelectMany',
  'QuickPick.matchOnDescription', 'QuickPick.matchOnDetail', 'QuickPick.keepScrollPosition', 'QuickInputButtons.Back',
  'QuickPickItemButtonEvent.button', 'QuickPickItemButtonEvent.item', 'InputBox.value', 'InputBox.password', 'InputBox.placeholder',
  'InputBox.prompt', 'InputBox.valueSelection', 'InputBox.validationMessage', 'InputBox.onDidAccept', 'InputBox.onDidChangeValue',
  'InputBox.buttons','InputBox.onDidTriggerButton', 'InputBoxValidationSeverity.Warning', 'InputBoxValidationMessage.message',
  'InputBoxValidationMessage.severity'],
'quick picks and input boxes show prompts, propagate changes and preserve item identity over JSON', () => worker(async () => {
  const { Emitter } = await import('./src/vs/base/common/event.ts');
  const { ExtensionQuickInputs } = await import('./src/vs/workbench/contrib/extensions/browser/tauriExtensionQuickInput.ts');
  let widget;
  function create() {
    widget = { show() { this.visible = true; }, dispose() { this.visible = false; } };
    for (const key of ['Accept','Hide','ChangeValue','ChangeActive','ChangeSelection','TriggerButton','TriggerItemButton']) {
      const emitter = new Emitter();
      widget['onDid' + key] = emitter.event;
      widget[key] = v => emitter.fire(v);
    }
    return widget;
  }
  const service = { createQuickPick:create, createInputBox:create, backButton:{handle:-1} };
  const json = value => JSON.parse(JSON.stringify(value));
  const controller = new ExtensionQuickInputs({createInstance:(ctor, proxy)=>new ctor(proxy,service)}, params=>send('quickInputEvent',json(params)));
  host.on('event', e => { if (e.type === 'quickInput') controller.handle(json(e)); });
  const back = vs.QuickInputButtons.Back;
  const button = {iconPath:new vs.ThemeIcon('gear')};
  const item = {label:'one', buttons:[button]};
  const pick = window.createQuickPick();
  const flags = { title:'Select',step:1,totalSteps:2,busy:false,enabled:true,ignoreFocusOut:true,placeholder:'filter',
    prompt:'Choose a project',canSelectMany:true,matchOnDescription:true,matchOnDetail:true,keepScrollPosition:true };
  Object.assign(pick,flags,{items:[item],buttons:[back]});
  const seen = [];
  pick.onDidChangeSelection(items => seen.push(items[0]));
  pick.onDidChangeActive(items => seen.push(items[0]));
  pick.onDidChangeValue(s => seen.push(s));
  pick.onDidAccept(()=>seen.push('ok'));
  pick.onDidHide(()=>seen.push('hide'));
  pick.onDidTriggerButton(b => seen.push(b));
  pick.onDidTriggerItemButton(e => seen.push(e.button,e.item));
  pick.show();
  assert.ok(widget.visible);
  for (const [name,value] of Object.entries(flags)) assert.equal(widget[name], value, name);
  pick.prompt = 'Updated';
  await Promise.resolve();
  assert.equal(widget.prompt, 'Updated');
  widget.ChangeValue('q');
  widget.ChangeActive(widget.items);
  widget.ChangeSelection(widget.items);
  widget.TriggerButton(widget.buttons[0]);
  widget.TriggerItemButton({item:widget.items[0],button:widget.items[0].buttons[0]});
  widget.Accept();
  assert.equal(pick.value,'q');
  assert.equal(pick.activeItems[0],item);
  assert.equal(pick.selectedItems[0],item);
  pick.hide();
  pick.dispose();
  assert.equal(widget.visible,false);
  assert.deepEqual(seen,['q',item,item,back,button,item,'ok','hide']);
  const input = window.createInputBox();
  Object.assign(input,{value:'abc',prompt:'Name',placeholder:'text',buttons:[back],password:true,valueSelection:[1,2],
    validationMessage:{message:'Check',severity:vs.InputBoxValidationSeverity.Warning}});
  input.onDidChangeValue(v => seen.push(v));
  input.onDidTriggerButton(b => seen.push(b));
  input.onDidAccept(()=>seen.push('accepted'));
  input.show();
  assert.equal(widget.value,'abc');
  assert.equal(widget.placeholder,'text');
  assert.equal(widget.prompt,'Name');
  assert.equal(widget.password,true);
  assert.deepEqual(widget.valueSelection,[1,2]);
  assert.equal(widget.validationMessage,'Check');
  assert.equal(widget.severity,2);
  widget.ChangeValue('xyz');
  widget.TriggerButton(widget.buttons[0]);
  widget.Accept();
  assert.deepEqual(seen.slice(-3),['xyz',back,'accepted']);
  input.dispose();
  controller.dispose();
}));

apiCase(['languages.registerCompletionItemProvider','languages.registerInlineCompletionItemProvider',
  'languages.registerCodeActionsProvider','languages.registerCodeLensProvider','languages.registerDefinitionProvider',
  'languages.registerImplementationProvider','languages.registerTypeDefinitionProvider','languages.registerDeclarationProvider',
  'languages.registerHoverProvider','languages.registerEvaluatableExpressionProvider','languages.registerInlineValuesProvider',
  'languages.registerDocumentHighlightProvider','languages.registerDocumentSymbolProvider','languages.registerWorkspaceSymbolProvider',
  'languages.registerReferenceProvider','languages.registerRenameProvider','languages.registerDocumentSemanticTokensProvider',
  'languages.registerDocumentRangeSemanticTokensProvider','languages.registerDocumentFormattingEditProvider',
  'languages.registerDocumentRangeFormattingEditProvider','languages.registerOnTypeFormattingEditProvider',
  'languages.registerSignatureHelpProvider','languages.registerDocumentLinkProvider','languages.registerColorProvider',
  'languages.registerInlayHintsProvider','languages.registerFoldingRangeProvider','languages.registerSelectionRangeProvider',
  'languages.registerCallHierarchyProvider','languages.registerTypeHierarchyProvider','languages.registerLinkedEditingRangeProvider',
  'languages.registerDocumentDropEditProvider','languages.registerDocumentPasteEditProvider',
  'DocumentSymbolProviderMetadata.label','CodeActionProviderMetadata.providedCodeActionKinds'],
'language registrations retain selectors, trigger characters and metadata until disposal', () => worker(() => {
  const legend = new vs.SemanticTokensLegend(['variable']);
  for (const [name, kind, metadata] of [
    ['CompletionItem','completion','.'], ['InlineCompletionItem','inlineCompletion'],
    ['CodeActions','codeAction',{providedCodeActionKinds:[vs.CodeActionKind.QuickFix]}],['CodeLens','codeLens'],
    ['Definition','definition'],['Implementation','implementation'],['TypeDefinition','typeDefinition'],['Declaration','declaration'],
    ['Hover','hover'],['EvaluatableExpression','evaluatableExpression'],['InlineValues','inlineValues'],
    ['DocumentHighlight','documentHighlight'],['DocumentSymbol','documentSymbol',{label:'Symbols'}],
    ['WorkspaceSymbol','workspaceSymbol'],['Reference','references'],['Rename','rename'],
    ['DocumentSemanticTokens','semanticTokens',legend],['DocumentRangeSemanticTokens','semanticTokensRange',legend],
    ['DocumentFormattingEdit','formatting'],['DocumentRangeFormattingEdit','rangeFormatting'],
    ['OnTypeFormattingEdit','onTypeFormatting',';'],['SignatureHelp','signatureHelp','('],['DocumentLink','documentLink'],
    ['Color','color'],['InlayHints','inlayHint'],['FoldingRange','foldingRange'],['SelectionRange','selectionRange'],
    ['CallHierarchy','callHierarchy'],['TypeHierarchy','typeHierarchy'],['LinkedEditingRange','linkedEditing'],
    ['DocumentDropEdit','documentDrop',{dropMimeTypes:['text/plain']}],
    ['DocumentPasteEdit','documentPaste',{pasteMimeTypes:['text/plain'],providedPasteEditKinds:[]}]
  ]) {
    const selector = {language:'typescript',scheme:'file'};
    const register = languages['register' + name + 'Provider'];
    const registration = kind === 'workspaceSymbol' ? register({}) : register(selector, {}, ...(metadata ? [metadata] : []));
    const [entry] = send('getProviderCapabilities').result[kind];
    assert.deepEqual(entry.selector, kind === 'workspaceSymbol' ? null : selector);
    if (typeof metadata === 'string') assert.deepEqual(entry.triggerCharacters, [metadata]);
    else if (metadata) assert.deepEqual(entry.metadata,metadata,kind);
    registration.dispose();
    registration.dispose();
    assert.equal(send('getProviderCapabilities').result[kind],undefined);
  }
}));

apiCase(['languages.registerColorProvider', 'DocumentColorProvider.provideDocumentColors',
  'DocumentColorProvider.provideColorPresentations','Color.constructor','Color.red','Color.green','Color.blue','Color.alpha',
  'ColorInformation.constructor','ColorInformation.range','ColorInformation.color',
  'ColorPresentation.constructor','ColorPresentation.label','ColorPresentation.textEdit','ColorPresentation.additionalTextEdits'],
'color chooser requests presentations from the same provider with typed color, document, range and edits', () => worker(async () => {
  globalThis.window = globalThis;
  globalThis.location = new URL('tauri://localhost/');
  globalThis.document = Object.assign(new EventTarget(), {hasFocus:()=>true});
  globalThis.addEventListener = globalThis.removeEventListener = () => {};
  globalThis.MouseEvent = class extends Event {};
  const { registerDesktopLanguageProvider } = await import('./src/vs/workbench/contrib/extensions/browser/desktopLanguageProviders.ts');
  const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
  const token = CancellationToken.None;
  const range = new Range(0, 1, 0, 4);
  const color = new vs.Color(0.1,0.2,0.3,1);
  const info = new vs.ColorInformation(range,color);
  languages.registerColorProvider('typescript',{
    provideDocumentColors(document) {
      assert.equal(document,doc);
      assert.ok(info.range.isEqual(range) && info.color === color);
      return [info];
    },
    provideColorPresentations(value,context) {
      assert.ok(value instanceof vs.Color);
      assert.deepEqual([value.red,value.green,value.blue,value.alpha],[0.1,0.2,0.3,1]);
      assert.equal(context.document, doc);
      assert.ok(context.range.isEqual(range));
      const presentation = new vs.ColorPresentation('#19334C');
      presentation.textEdit = vs.TextEdit.replace(range,'abc');
      presentation.additionalTextEdits = [vs.TextEdit.insert(new Position(1,0),'more')];
      return [presentation];
    }
  });
  let provider;
  const service = {colorProvider:{register(_s,p){ provider = p; return {dispose(){}}; }}};
  const request = async (type, params) => JSON.parse(JSON.stringify(await send(type, JSON.parse(JSON.stringify(params))))).result;
  const entry = send('getProviderCapabilities').result.color[0];
  assert.equal(typeof entry.providerId,'number');
  const model = {uri,getVersionId:()=>doc.version};
  registerDesktopLanguageProvider('color',entry,service,request);
  const [result] = await provider.provideDocumentColors(model,token);
  assert.equal(result.range.startColumn,2);
  const [choice] = await provider.provideColorPresentations(model,result,token);
  assert.equal(choice.label,'#19334C');
  assert.equal(choice.textEdit.range.endColumn,5);
  assert.equal(choice.textEdit.text,'abc');
  assert.equal(choice.additionalTextEdits[0].text,'more');
  assert.equal(choice.additionalTextEdits[0].range.startLineNumber,2);
  assert.throws(()=>new vs.ColorInformation(new Range(0,0,0,0),color));
  assert.throws(()=>new vs.ColorPresentation(''));
}));

apiCase(['MarkdownString.constructor','MarkdownString.value','MarkdownString.appendText','MarkdownString.appendMarkdown',
  'MarkdownString.appendCodeblock','MarkdownString.supportThemeIcons','MarkdownString.isTrusted','MarkdownString.supportHtml',
  'Hover.constructor','Hover.contents','Hover.range','DocumentSymbol.constructor','DocumentSymbol.range',
  'DocumentSymbol.kind','DocumentSymbol.name','DocumentSymbol.detail','DocumentSymbol.children','DocumentSymbol.selectionRange',
  'DocumentLink.constructor','DocumentLink.range','DocumentLink.target','SelectionRange.constructor','SelectionRange.range',
  'SelectionRange.parent', 'SymbolKind.Function'],
'hover text is escaped, code fences cannot break out and document ranges reject invalid structure', () => worker(() => {
  const outer = new Range(0,0,1,1), inner = new Range(0,0,0,2);
  const md = new vs.MarkdownString('',true);
  assert.ok(md.supportThemeIcons && !md.isTrusted && !md.supportHtml);
  md.appendText('* >\n[x]').appendMarkdown('**ok**');
  assert.equal(md.value,'\\*&nbsp;\\>\n\n\\[x\\]**ok**');
  const ticks = String.fromCharCode(96).repeat(3);
  md.appendCodeblock(ticks,'js');
  assert.ok(md.value.endsWith('\n'+ticks+ticks[0]+'js\n'+ticks+'\n'+ticks+ticks[0]+'\n'));
  const hover = new vs.Hover(md, inner);
  assert.equal(hover.contents[0],md);
  assert.equal(hover.range,inner);
  const symbol = new vs.DocumentSymbol('f','detail',vs.SymbolKind.Function,outer,inner);
  assert.deepEqual([symbol.name,symbol.detail,symbol.kind,symbol.range,symbol.selectionRange,symbol.children], ['f','detail',11,outer,inner,[]]);
  assert.throws(()=>new vs.DocumentSymbol('f','detail',11,inner,outer));
  assert.throws(()=>new vs.DocumentSymbol('','',11,outer,inner));
  const link = new vs.DocumentLink(inner,uri);
  assert.equal(link.target,uri);
  assert.equal(link.range,inner);
  assert.throws(()=>new vs.DocumentLink(new Range(0,0,0,0),uri));
  const sel = new vs.SelectionRange(inner,new vs.SelectionRange(outer));
  assert.equal(sel.parent.range,outer);
  assert.throws(()=>new vs.SelectionRange(outer,sel));
}));

apiCase(['ReferenceProvider.provideReferences','ReferenceContext.includeDeclaration','CodeActionProvider.provideCodeActions',
  'CodeActionContext.only','CodeActionContext.diagnostics','CodeActionContext.triggerKind', 'CodeActionKind.QuickFix',
  'CodeActionKind.Source','CodeActionKind.SourceFixAll','CodeActionKind.contains','CodeActionKind.intersects',
  'CodeActionKind.append','CodeActionKind.value','CodeAction.constructor','CodeAction.title','CodeAction.command','CodeAction.kind',
  'CodeAction.isPreferred','CodeAction.disabled','CodeActionTriggerKind.Invoke'],
'references exclude declarations on request and quick fixes receive the matching diagnostics and typed action filter', () => worker(async () => {
  const request = (type,params) => new Promise(resolve => {
    const receive = event => { if (event.id === 1) {host.off('event',receive); resolve(event.result);} };
    host.on('event', receive);
    send(type, {uri:key,version:doc.version, ...params});
  });
  const range = new Range(0,0,0,2);
  let referenceContext;
  languages.registerReferenceProvider('typescript',{provideReferences(_d,_p,context) {
    referenceContext = context;
    return [new vs.Location(uri, range)];
  }});
  await request('provideReferences',{context:{includeDeclaration:false}});
  assert.equal(referenceContext.includeDeclaration,false);
  const diagnostic = new vs.Diagnostic(range,'fix me');
  languages.createDiagnosticCollection('fixer').set(uri,[diagnostic,new vs.Diagnostic(new Range(2,0,2,1),'other')]);
  let actionContext;
  languages.registerCodeActionsProvider('typescript',{provideCodeActions(_d,_r,context) {
    actionContext = context;
    const action = new vs.CodeAction('Fix',vs.CodeActionKind.QuickFix);
    action.command = {title:'Run',command:'demo.fix',arguments:[1]};
    action.isPreferred = true;
    action.disabled = {reason:'Read-only'};
    return [action, {title:'Fallback',command:'demo.other'}];
  }});
  const actions = await request('provideCodeActions',{range,context:{only:'quickfix',triggerKind:vs.CodeActionTriggerKind.Invoke}});
  assert.equal(actionContext.triggerKind,1);
  assert.deepEqual(actionContext.diagnostics,[diagnostic]);
  assert.equal(actionContext.only.value,'quickfix');
  assert.ok(actionContext.only.contains(vs.CodeActionKind.QuickFix));
  assert.ok(vs.CodeActionKind.Source.append('fixAll').intersects(vs.CodeActionKind.SourceFixAll));
  assert.equal(actions[0].title,'Fix');
  assert.equal(actions[0].kind,'quickfix');
  assert.ok(actions[0].isPreferred);
  assert.equal(actions[0].disabled,'Read-only');
  assert.deepEqual(actions[0].command,{id:'demo.fix',title:'Run',arguments:[1]});
  assert.equal(actions[1].command.id,'demo.other');
}));

apiCase(['window.createOutputChannel','OutputChannel.name','OutputChannel.append','OutputChannel.appendLine','OutputChannel.replace',
  'OutputChannel.clear','OutputChannel.show','OutputChannel.show#2','OutputChannel.hide','OutputChannel.dispose'],
'output channels preserve text, share no state by name, respect focus and only close the active pane', () => worker(async () => {
  const first = window.createOutputChannel('Tools','typescript');
  const second = window.createOutputChannel('Tools');
  assert.equal(first.name,'Tools');
  first.append('a');
  first.appendLine('b');
  first.show(true);
  second.replace('c');
  second.show(vs.ViewColumn.Two,false);
  first.hide();
  const updates = () => events.filter(e => e.type === 'extensionOutput');
  assert.ok(updates().length);
  const { DesktopExtensionOutput } = await import('./src/vs/workbench/contrib/extensions/browser/tauriExtensionOutput.ts');
  const { Registry } = await import('./src/vs/platform/registry/common/platform.ts');
  const { Extensions, OUTPUT_VIEW_ID } = await import('./src/vs/workbench/services/output/common/output.ts');
  const registry = Registry.as(Extensions.OutputChannels);
  const channels = new Map(), calls = [];
  const output = {
    getChannel(id) { return channels.get(id); },
    getActiveChannel() { return this.active; },
    showChannel(id,preserveFocus) { this.active = this.getChannel(id); calls.push([id,preserveFocus]); }
  };
  registry.onDidRegisterChannel(id => channels.set(id, {
    id, text:'', append(text){this.text+=text;}, replace(text){this.text=text;}, clear(){this.text='';}
  }));
  registry.onDidRemoveChannel(item => channels.delete(item.id));
  const views = {isViewVisible:()=>true,closeView:id=>calls.push(id)};
  const bridge = new DesktopExtensionOutput(output,views);
  let offset = 0;
  function deliver() {
    const all = updates();
    for (;offset<all.length;offset++) bridge.handle(JSON.parse(JSON.stringify(all[offset])));
  }
  deliver();
  const [a,b] = channels.keys();
  assert.notEqual(a,b);
  assert.equal(registry.getChannel(a).label,'Tools');
  assert.equal(registry.getChannel(a).languageId,'typescript');
  assert.equal(channels.get(a).text,'ab\n');
  assert.equal(channels.get(b).text,'c');
  assert.deepEqual(calls,[[a,true],[b,false]]);
  second.hide();
  first.clear();
  deliver();
  assert.equal(calls.at(-1),OUTPUT_VIEW_ID);
  assert.equal(channels.get(a).text,'');
  first.dispose();
  first.dispose();
  deliver();
  assert.equal(channels.has(a),false);
  assert.throws(()=>first.append('late'));
  assert.throws(()=>window.createOutputChannel(' '));
  assert.equal(channels.size,1);
  bridge.dispose();
  assert.equal(channels.size,0);
}));

apiCase(['window.createOutputChannel#2','LogOutputChannel.logLevel','LogOutputChannel.onDidChangeLogLevel','LogOutputChannel.trace',
  'LogOutputChannel.debug','LogOutputChannel.info','LogOutputChannel.warn','LogOutputChannel.error','env.logLevel',
  'env.onDidChangeLogLevel','LogLevel.Trace','LogLevel.Debug','LogLevel.Info','LogLevel.Warning','LogLevel.Error','LogLevel.Off'],
'log output follows the workbench threshold, formats arguments and disposes listeners', () => worker(async () => {
  const channel = window.createOutputChannel('Server',{log:true});
  const levels = [], globalLevels = [];
  channel.onDidChangeLogLevel(level => levels.push(level));
  vs.env.onDidChangeLogLevel(level => globalLevels.push(level));
  send('logLevelChanged',{level:vs.LogLevel.Warning});
  assert.equal(channel.logLevel,vs.LogLevel.Warning);
  assert.equal(vs.env.logLevel,4);
  channel.info('hidden');
  channel.warn('hello %s','server');
  channel.error(new Error('disconnected'));
  send('logLevelChanged',{level:vs.LogLevel.Trace});
  channel.trace('tracking');
  channel.debug('debugging');
  channel.info('ready');
  send('logLevelChanged',{level:vs.LogLevel.Off});
  channel.error('muted');
  channel.show();
  const updates = events.filter(e=>e.type==='extensionOutput');
  const text = updates.map(e=>e.value || '').join('');
  assert.ok(updates.some(e=>e.descriptor?.log === true));
  assert.doesNotMatch(text,/hidden|muted/);
  assert.match(text,/\[warning\] hello server/);
  assert.match(text,/\[error\].*disconnected/);
  assert.match(text,/\[trace\] tracking/);
  assert.match(text,/\[debug\] debugging/);
  assert.match(text,/\[info\] ready/);
  assert.equal(vs.LogLevel.Debug,2);
  assert.equal(vs.LogLevel.Error,5);
  channel.dispose();
  send('logLevelChanged',{level:vs.LogLevel.Info});
  assert.deepEqual(levels,[4,1,0]);
  assert.deepEqual(globalLevels,[4,1,0,3]);
}));

apiCase(['RelativePattern.constructor','RelativePattern.base','RelativePattern.baseUri','RelativePattern.pattern','languages.match'],
'relative patterns keep the URI and legacy path synchronized when reassigned', () => worker(() => {
  const root = Uri.joinPath(uri,'..');
  const pattern = new vs.RelativePattern(root,'*.ts');
  assert.equal(pattern.pattern,'*.ts');
  assert.equal(pattern.base,root.fsPath);
  assert.equal(languages.match({pattern},doc),10);
  pattern.base = Uri.joinPath(root,'other').fsPath;
  assert.equal(pattern.baseUri.fsPath,pattern.base);
  assert.equal(languages.match({pattern},doc),0);
  pattern.baseUri = root;
  assert.equal(pattern.base,root.fsPath);
  assert.equal(languages.match({pattern},doc),10);
}));

apiCase(['window.showInformationMessage', 'window.showInformationMessage#2', 'window.showInformationMessage#3', 'window.showInformationMessage#4',
  'window.showWarningMessage', 'window.showWarningMessage#2', 'window.showWarningMessage#3', 'window.showWarningMessage#4',
  'window.showErrorMessage', 'window.showErrorMessage#2', 'window.showErrorMessage#3', 'window.showErrorMessage#4',
  'MessageItem.title', 'MessageItem.isCloseAffordance', 'MessageOptions.modal', 'MessageOptions.detail'],
'messages return the selected original string or item for each severity and modal overload', () => worker(async () => {
  for (const [method, severity] of [['showInformationMessage', 'info'], ['showWarningMessage', 'warning'], ['showErrorMessage', 'error']]) {
    for (const item of ['Skip', { title: 'Skip', isCloseAffordance: true, data: 8 }]) {
      for (const modal of [false, true]) {
        const options = modal ? [{ modal, detail: 'Details' }] : [];
        const response = window[method]('Continue?', ...options, item);
        const request = events.at(-1);
        assert.equal(request.type, 'showMessageRequest');
        assert.equal(request.severity, severity);
        assert.equal(request.modal, modal);
        assert.equal(request.detail, modal ? 'Details' : undefined);
        assert.equal(request.closeIndex, typeof item === 'string' ? -1 : 0);
        assert.deepEqual(request.items, ['Skip']);
        send('messageResponse', { requestId: request.id, value: 0 });
        assert.equal(await response, item);
      }
    }
  }
}));

apiCase(['window.showOpenDialog', 'window.showSaveDialog', 'OpenDialogOptions.defaultUri', 'OpenDialogOptions.openLabel',
  'OpenDialogOptions.filters', 'OpenDialogOptions.title', 'OpenDialogOptions.canSelectMany', 'OpenDialogOptions.canSelectFiles',
  'OpenDialogOptions.canSelectFolders', 'SaveDialogOptions.defaultUri', 'SaveDialogOptions.saveLabel', 'SaveDialogOptions.title', 'SaveDialogOptions.filters'],
'dialog IPC sends encoded defaults and filters and revives picked URIs, including non-file schemes', () => worker(async () => {
  const defaultUri = Uri.parse('mem://host/path%20with%20space#frag');
  const shared = { title: 'Select', defaultUri, filters: { TypeScript: ['ts', 'tsx'] } };
  for (const save of [false, true]) {
    const flags = save ? { saveLabel: 'Write' } : { canSelectFiles: true, canSelectFolders: false, canSelectMany: true, openLabel: 'Read' };
    const method = save ? 'showSaveDialog' : 'showOpenDialog';
    const answer = window[method]({ ...shared, ...flags });
    const event = JSON.parse(JSON.stringify(events.at(-1)));
    assert.equal(event.type, method);
    assert.deepEqual(event.options, { ...flags, title: shared.title, defaultUri: defaultUri.toString(), filters: [{ name: 'TypeScript', extensions: ['ts','tsx'] }] });
    send('messageResponse', { requestId: event.requestId, value: save ? defaultUri.toString() : [defaultUri.toString(), key] });
    const result = await answer;
    const picked = save ? result : result[0];
    assert.ok(picked instanceof Uri);
    assert.equal(picked.toString(), defaultUri.toString());
    if (!save) assert.equal(result[1].fsPath, uri.fsPath);
    const cancel = window[method]();
    send('messageResponse', { requestId: events.at(-1).requestId });
    assert.equal(await cancel, undefined);
  }
}));

apiCase(['window.showOpenDialog', 'window.showSaveDialog'],
'desktop file dialogs reply on the extension request channel and preserve filters', async () => {
  const host = await bridge(['_onShowOpenDialog', '_onShowSaveDialog']);
  const responses = [];
  host._send = reply => responses.push(reply);
  host._nextId = () => 10;
  const record = [];
  host.fileDialogService = {
    showOpenDialog(options) { record.push(options); return [options.defaultUri]; },
    showSaveDialog(options) { record.push(options); return options.defaultUri; }
  };
  const options = { title:'Dialog', defaultUri: 'mem://a/file', filters: [{ name: 'Code', extensions: ['js'] }] };
  await host._onShowOpenDialog(3, { ...options, openLabel: 'Read' });
  await host._onShowSaveDialog(4, { ...options, saveLabel: 'Write' });
  expect(record[0].openLabel).toBe('Read');
  expect(record[1].saveLabel).toBe('Write');
  for (const dialog of record) expect(dialog.filters).toEqual(options.filters);
  expect(responses[0]).toMatchObject({ type: 'messageResponse', params: { requestId: 3, value: [options.defaultUri] } });
  expect(responses[1]).toMatchObject({ type: 'messageResponse', params: { requestId: 4, value: options.defaultUri } });
});

apiCase(['window.showQuickPick', 'window.showQuickPick#2', 'window.showQuickPick#3', 'window.showQuickPick#4',
  'QuickPickOptions.canPickMany', 'QuickPickOptions.onDidSelectItem', 'QuickPickOptions.title', 'QuickPickOptions.prompt',
  'QuickPickOptions.placeHolder', 'QuickPickOptions.ignoreFocusOut', 'QuickPickOptions.matchOnDescription', 'QuickPickOptions.matchOnDetail'],
'one-shot picks retain item identity, focus callbacks, selection mode and cancellation', () => worker(async () => {
  for (const items of [['one', 'two'], [{ label: 'a', detail: 'A' }, { label: 'a', detail: 'B' }]]) {
    for (const many of [false, true]) {
      let preview;
      const response = window.showQuickPick(Promise.resolve(items), {
        canPickMany: many, onDidSelectItem: item => { preview = item; }, title: 'Title', prompt: 'Prompt',
        placeHolder: 'Choose', ignoreFocusOut: true, matchOnDescription: true, matchOnDetail: true
      });
      await Bun.sleep(0);
      const pick = events.at(-1).update;
      assert.equal(pick?.type, 'quickPick');
      assert.equal(pick.canSelectMany, many);
      assert.equal(pick.title, 'Title');
      assert.equal(pick.prompt, 'Prompt');
      assert.equal(pick.placeholder, 'Choose');
      assert.ok(pick.ignoreFocusOut && pick.matchOnDescription && pick.matchOnDetail);
      const value = [pick.items[1].handle];
      send('quickInputEvent', { sessionId: pick.id, event: 'active', value });
      assert.equal(preview, items[1]);
      send('quickInputEvent', { sessionId: pick.id, event: 'selection', value });
      send('quickInputEvent', { sessionId: pick.id, event: 'accept' });
      const selected = await response;
      assert.equal(many ? selected[0] : selected, items[1]);
    }
  }
  const token = new vs.CancellationTokenSource();
  const pending = window.showQuickPick(['one'], {}, token.token);
  await Bun.sleep(0);
  token.cancel();
  assert.equal(await pending, undefined);
  assert.equal(host._quickInputs.size, 0);
}));

apiCase(['window.showInputBox', 'InputBoxOptions.title', 'InputBoxOptions.value', 'InputBoxOptions.valueSelection', 'InputBoxOptions.prompt',
  'InputBoxOptions.placeHolder', 'InputBoxOptions.password', 'InputBoxOptions.ignoreFocusOut', 'InputBoxOptions.validateInput',
  'InputBoxValidationMessage.message', 'InputBoxValidationMessage.severity', 'InputBoxValidationSeverity.Error', 'InputBoxValidationSeverity.Warning'],
'one-shot inputs enforce async validation, allow warnings and free the session on cancellation', () => worker(async () => {
  let settleOld;
  const options = {
    title: 'Token', value: 'bad', valueSelection: [0, 3], prompt: 'Enter token', placeHolder: 'Token', password: true, ignoreFocusOut: true,
    async validateInput(text) {
      if (text === 'bad') return { message: 'Invalid', severity: vs.InputBoxValidationSeverity.Error };
      if (text === 'slow') return new Promise(resolve => { settleOld = resolve; });
      return { message: 'Consider a longer token', severity: vs.InputBoxValidationSeverity.Warning };
    },
  };
  const response = window.showInputBox(options);
  const input = events.at(-1).update;
  assert.equal(input?.type, 'inputBox');
  assert.equal(input.value, 'bad');
  assert.equal(input.title, options.title);
  assert.equal(input.prompt, options.prompt);
  assert.equal(input.placeholder, options.placeHolder);
  assert.ok(input.password && input.ignoreFocusOut);
  assert.deepEqual(input.valueSelection, options.valueSelection);
  const change = (event, value) => send('quickInputEvent', { sessionId: input.id, event, value });
  change('accept');
  await Bun.sleep(0);
  assert.equal(events.at(-1).update.validationMessage, 'Invalid');
  assert.equal(host._quickInputs.size, 1);
  change('value', 'slow');
  await Bun.sleep(0);
  change('value', 'ok');
  await Bun.sleep(0);
  settleOld('Stale error');
  await Bun.sleep(0);
  assert.equal(events.at(-1).update.severity, vs.InputBoxValidationSeverity.Warning);
  change('accept');
  assert.equal(await response, 'ok');
  const token = new vs.CancellationTokenSource();
  const pending = window.showInputBox({}, token.token);
  token.cancel();
  assert.equal(await pending, undefined);
  assert.equal(host._quickInputs.size, 0);
}));

apiCase(['window.withProgress', 'Progress.report', 'ProgressOptions.title', 'ProgressOptions.cancellable', 'ProgressOptions.location',
  'ProgressLocation.Notification', 'CancellationToken.isCancellationRequested', 'CancellationToken.onCancellationRequested'],
'progress requests with duplicate titles remain independent, report increments, cancel and clean up on exceptions', () => worker(async () => {
  const options = { title: 'Work', location: vs.ProgressLocation.Notification, cancellable: true };
  const run = n => window.withProgress(options, (progress, token) => new Promise(resolve => {
    progress.report({ message: 'File', increment: n });
    token.onCancellationRequested(() => resolve(token.isCancellationRequested && n));
  }));
  const a = run(1), b = run(2);
  const starts = events.filter(e => e.type === 'progressStart');
  assert.notEqual(starts[0].id, starts[1].id);
  for (const [i, event] of starts.entries()) {
    assert.equal(event.location, 15);
    assert.equal(event.title, options.title);
    assert.ok(event.cancellable);
    const step = events.find(e => e.type === 'progress' && e.id === event.id);
    assert.equal(step.message, 'File');
    assert.equal(step.increment, i + 1);
    send('cancelProgress', { progressId: event.id });
  }
  assert.deepEqual(await Promise.all([a,b]), [1,2]);
  await assert.rejects(window.withProgress(options, () => { throw Error('broken'); }), /broken/);
  assert.equal(events.filter(e => e.type === 'progressEnd').length, 3);
}));

apiCase(['window.createStatusBarItem', 'window.createStatusBarItem#2', 'StatusBarAlignment.Right', 'StatusBarAlignment.Left',
  'StatusBarItem.alignment', 'StatusBarItem.priority', 'StatusBarItem.id', 'StatusBarItem.text', 'StatusBarItem.tooltip', 'StatusBarItem.color',
  'StatusBarItem.name', 'StatusBarItem.command', 'StatusBarItem.backgroundColor', 'StatusBarItem.accessibilityInformation',
  'StatusBarItem.show', 'StatusBarItem.hide', 'StatusBarItem.dispose'],
'visible status updates preserve commands and accessibility and cannot resurrect disposed items', () => worker(() => {
  const unnamed = window.createStatusBarItem(vs.StatusBarAlignment.Left, 3);
  assert.equal(unnamed.alignment, 1);
  assert.equal(unnamed.priority, 3);
  unnamed.dispose();
  const item = window.createStatusBarItem('custom.id', vs.StatusBarAlignment.Right, 5);
  assert.equal(item.id, 'custom.id');
  assert.equal(item.alignment, 2);
  assert.equal(item.priority, 5);
  item.text = 'Build'; item.name = 'Build tool'; item.tooltip = 'Build all';
  item.command = { command: 'build', title: 'Build', arguments: ['all', 2] };
  item.color = 'blue'; item.backgroundColor = new vs.ThemeColor('statusBarItem.warningBackground');
  item.show();
  assert.equal(events.at(-1).type, 'statusBarItemShow');
  item.accessibilityInformation = { label: 'Run build', role: 'button' };
  const update = events.at(-1);
  assert.equal(update.type, 'statusBarItemUpdate');
  assert.deepEqual(update.accessibilityInformation, item.accessibilityInformation);
  assert.equal(update.text, 'Build');
  assert.equal(update.name, 'Build tool');
  assert.equal(update.tooltip, 'Build all');
  assert.equal(update.color, 'blue');
  assert.equal(update.backgroundColor.id, 'statusBarItem.warningBackground');
  assert.equal(update.command, 'build');
  assert.deepEqual(update.commandArguments, item.command.arguments);
  item.hide();
  assert.equal(events.at(-1).type, 'statusBarItemHide');
  item.dispose();
  const count = events.length;
  item.show(); item.dispose();
  assert.equal(events.length, count);
}));

apiCase(['window.showInformationMessage', 'window.showWarningMessage', 'window.showErrorMessage'],
'actionless extension messages reach the notification service and resolve on dismissal', () => worker(async () => {
  for (const method of ['showInformationMessage', 'showWarningMessage', 'showErrorMessage']) {
    const result = window[method]('Network error');
    const request = events.at(-1);
    assert.equal(request.type, 'showMessageRequest');
    assert.deepEqual(request.items, []);
    send('messageResponse', { requestId: request.id });
    assert.equal(await result, undefined);
  }
}));

apiCase(['window.showQuickPick#2'],
'a picker can be cancelled while the extension is still loading its choices', () => worker(async () => {
  const token = new vs.CancellationTokenSource();
  const response = window.showQuickPick(new Promise(() => {}), {}, token.token);
  token.cancel();
  assert.equal(await Promise.race([response, Bun.sleep(50).then(() => 'timeout')]), undefined);
  assert.equal(host._quickInputs.size, 0);
}));

apiCase(['window.withProgress', 'ProgressOptions.location', 'StatusBarItem.command', 'StatusBarItem.accessibilityInformation'],
'desktop bridge reports to named views, returns cancellation, and forwards status command arguments', async () => {
  const host = await bridge(['_onProgressStart', '_makeStatusbarEntry']);
  host._activeProgressResolvers = new Map();
  host._activeProgressReports = new Map();
  const sent = [], updates = [];
  host._send = msg => sent.push(msg);
  let options, cancel;
  host.progressService = {
    withProgress(opts, task, onCancel) {
      options = opts;
      cancel = onCancel;
      return task({ report: step => updates.push(step) });
    }
  };
  host._onProgressStart({ id: 4, title: 'Index', location: { viewId: 'files' }, cancellable: true });
  expect(options).toEqual({ title: 'Index', location: 'files', cancellable: true });
  host._activeProgressReports.get(4)({ increment: 12 });
  cancel();
  expect(updates).toEqual([{ increment: 12 }]);
  expect(sent).toEqual([{ type: 'cancelProgress', params: { progressId: 4 } }]);
  host._activeProgressResolvers.get(4)();
  cancel();
  expect(sent.length).toBe(1);
  expect(host._activeProgressReports.size).toBe(0);
  expect(host._makeStatusbarEntry({
    id: 'build', name: 'Build', command: 'run', commandArguments: [2], accessibilityInformation: { label: 'Build all', role: 'button' }
  })).toMatchObject({
    command: { id: 'run', title: 'Build', arguments: [2] }, ariaLabel: 'Build all', role: 'button'
  });
});

apiCase(['window.showTextDocument', 'window.showTextDocument#2', 'window.showTextDocument#3', 'TextDocumentShowOptions.viewColumn',
  'TextDocumentShowOptions.preserveFocus', 'TextDocumentShowOptions.selection', 'TextDocumentShowOptions.preview', 'ViewColumn.Beside'],
'showTextDocument overloads forward the column, selection and preview and resolve the actual opened editor', () => worker(async () => {
  const options = { viewColumn: vs.ViewColumn.Beside, preserveFocus: true, selection: new Range(0, 1, 0, 3), preview: false };
  assert.equal(options.viewColumn, -2);
  for (const args of [[doc, 2, true], [doc, options], [uri, options]]) {
    const pending = window.showTextDocument(...args);
    const request = events.at(-1);
    assert.equal(request.type, 'showTextDocument');
    assert.equal(request.uri, key);
    assert.deepEqual(request.options, args.length === 3 ? { viewColumn: 2, preserveFocus: true } : options);
    send('messageResponse', { requestId: request.requestId, value: { editorId: 'e' } });
    assert.equal(await pending, editor);
  }
  const missing = window.showTextDocument(doc);
  send('messageResponse', { requestId: events.at(-1).requestId, value: { editorId: 'closed' } });
  await assert.rejects(missing, /Editor closed/);
}));

apiCase(['window.createTextEditorDecorationType', 'TextEditorDecorationType.key', 'TextEditorDecorationType.dispose',
  'ThemableDecorationRenderOptions.backgroundColor', 'TextEditor.setDecorations', 'DecorationOptions.range', 'DecorationOptions.hoverMessage'],
'decoration instances have independent keys and editor ranges and release the renderer once', () => worker(() => {
  const options = { backgroundColor: '#badbee' };
  const a = window.createTextEditorDecorationType(options);
  const b = window.createTextEditorDecorationType(options);
  assert.notEqual(a.key, b.key);
  assert.equal(events.at(-1).type, 'registerDecorationType');
  assert.equal(events.at(-1).options.backgroundColor, '#badbee');
  const range = new Range(0, 0, 0, 2);
  editor.setDecorations(a, [{ range, hoverMessage: 'Explain' }]);
  const update = events.at(-1);
  assert.equal(update.key, a.key);
  assert.equal(update.editorId, 'e');
  assert.equal(update.ranges[0].range, range);
  assert.equal(update.ranges[0].hoverMessage, 'Explain');
  a.dispose(); a.dispose();
  assert.deepEqual(events.filter(event => event.type === 'removeDecorationType').map(event => event.key), [a.key]);
  b.dispose();
  assert.equal(events.at(-1).key, b.key);
}));

apiCase(['window.setStatusBarMessage', 'window.setStatusBarMessage#2', 'window.setStatusBarMessage#3'],
'status messages restore the previous text on timeout and thenable completion and remove out-of-order disposals', () => worker(async () => {
  const old = window.setStatusBarMessage('old');
  const base = window.setStatusBarMessage('base');
  assert.equal(events.at(-1).text, 'base');
  old.dispose();
  assert.equal(events.at(-1).text, 'base');
  const expiration = window.setStatusBarMessage('temp', 1);
  assert.equal(events.at(-1).text, 'temp');
  await Bun.sleep(15);
  assert.equal(events.at(-1).text, 'base');
  expiration.dispose();
  for (const done of [Promise.resolve(), Promise.reject(Error('stopped'))]) {
    window.setStatusBarMessage('waiting', done);
    assert.equal(events.at(-1).text, 'waiting');
    await Promise.resolve();
    assert.equal(events.at(-1).text, 'base');
  }
  base.dispose();
  assert.equal(events.at(-1).type, 'statusBarItemHide');
}));

apiCase(['languages.registerSignatureHelpProvider#2', 'SignatureHelpProviderMetadata.triggerCharacters',
  'SignatureHelpProviderMetadata.retriggerCharacters', 'SignatureHelpProvider.provideSignatureHelp',
  'SignatureHelpContext.isRetrigger', 'SignatureHelpContext.triggerCharacter', 'SignatureHelpContext.triggerKind'],
'signature help metadata separates trigger and retrigger characters and forwards the invocation context', () => worker(async () => {
  let context;
  const registration = languages.registerSignatureHelpProvider('typescript', {
    provideSignatureHelp(document, position, token, ctx) {
      context = ctx;
      return { signatures: [{ label: 'foo(a,b)', parameters: [] }], activeSignature: 0, activeParameter: 1 };
    }
  }, { triggerCharacters: ['(', '<'], retriggerCharacters: [','] });
  const [entry] = send('getProviderCapabilities').result.signatureHelp;
  assert.deepEqual(entry.triggerCharacters, ['(', '<']);
  assert.deepEqual(entry.metadata.retriggerCharacters, [',']);
  const answer = new Promise(resolve => {
    const receive = event => {
      if (event.id === 1) { host.off('event', receive); resolve(event); }
    };
    host.on('event', receive);
  });
  send('provideSignatureHelp', {
    uri: key, position: { line: 0, character: 1 }, context: { triggerKind: 2, isRetrigger: true, triggerCharacter: ',' }
  });
  const reply = await answer;
  assert.equal(context.triggerKind, 2);
  assert.equal(context.triggerCharacter, ',');
  assert.equal(context.isRetrigger, true);
  assert.equal(reply.result.signatures[0].label, 'foo(a,b)');
  assert.equal(reply.result.activeParameter, 1);
  registration.dispose();
  assert.equal(send('getProviderCapabilities').result.signatureHelp, undefined);
}));
