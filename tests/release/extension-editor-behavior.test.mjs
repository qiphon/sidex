import { apiCase } from '../vscode-api/case.mjs';
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import { Range } from '../../src/vs/editor/common/core/range.ts';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Isolate the worker's global require('vscode') hook from the runner and other tests.
function worker(check) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '--no-install', '-e', `
      const assert = require('node:assert/strict');
      const host = require('./src-tauri/extension-host/host.cjs');
      const vs = globalThis.__sidex_vscode_shim__;
      const send = (type, params) => host.handleMessage({id: 42, type, params});
      const uri = vs.Uri.file(require('path').resolve('project/src/card.ts')).toString();
      const events = [];
      send('documentOpened', { uri, languageId: 'typescript', version: 7, text: 'a😀\\r\\n  \\r\\nfoo' });
      send('editorsDelta', { addedEditors: [{ id: 'first', documentUri: uri }], newActiveEditor: 'first' });
      const editor = vs.window.activeTextEditor;
      const doc = editor.document;
      host.on('event', event => {
        events.push(event);
        if (event.type === 'tryEditorEdit' || event.type === 'tryInsertSnippet') {
          send('messageResponse', { requestId: event.requestId, value: event.type === 'tryEditorEdit' });
        }
      });
      await (${check.toString()})();
      console.log('verified');
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 5000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString(), child.stderr.toString()).toContain('verified');
  } finally { cleanupBunVscodeShim(shim.root); }
}

test('RPC correlates concurrent replies and discards timed-out requests', () => worker(async () => {
  const first = host._requestWorkbench('one', {});
  const second = host._requestWorkbench('two', {});
  send('messageResponse', {requestId: events[1].requestId, value: 2});
  send('messageResponse', {requestId: events[0].requestId, value: 1});
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  await assert.rejects(host._requestWorkbench('testTimeout', {}, 5), /timed out/);
  assert.equal(host._pendingRequests.size, 0);
  host.on('event', event => {
    if (event.type === 'executeWorkbenchCommand') send('workbenchCommandResult', {reqId: event.reqId, result: 42});
  });
  assert.equal(await vs.commands.executeCommand('workbench.example'), 42);
  assert.equal(host.listenerCount('inbound'), 0);
}));

test('editor commands register with the workbench, bind thisArg and submit one versioned edit', () => worker(async () => {
  let expired;
  const receiver = {};
  const registration = vs.commands.registerTextEditorCommand('sample.change', function (target, edit, value) {
    assert.equal(this, receiver);
    assert.equal(target, editor);
    expired = edit;
    edit.replace(new vs.Range(2, 0, 2, 3), value);
    edit.insert(new vs.Position(0, 0), 'prefix');
    edit.setEndOfLine(vs.EndOfLine.LF);
  }, receiver);
  assert.equal(events[0]?.type, 'commandRegistered');
  assert.throws(() => vs.commands.registerTextEditorCommand('sample.change', () => {}), /already exists/);
  await vs.commands.executeCommand('sample.change', 'new');
  const applied = events.filter(event => event.type === 'tryEditorEdit');
  assert.equal(applied.length, 1);
  assert.equal(applied[0].version, 7);
  assert.equal(applied[0].editorId, 'first');
  assert.equal(applied[0].eol, 1);
  assert.deepEqual(applied[0].edits.map(e => e.text), ['new','prefix']);
  assert.throws(() => expired.insert(new vs.Position(0, 0), 'late'));
  assert.equal(doc.version, 7);
  send('editorsDelta', {newActiveEditor: null});
  await vs.commands.executeCommand('sample.change');
  assert.equal(events.filter(event => event.type === 'tryEditorEdit').length, 1);
  registration.dispose();
  assert.equal(events.at(-1).type, 'commandUnregistered');
  const replacement = vs.commands.registerCommand('sample.change', () => 'replacement');
  registration.dispose();
  assert.equal(await vs.commands.executeCommand('sample.change'), 'replacement');
  replacement.dispose();
}));

test('reject overlapping edits, propagate snippet rejection and ignore a closed editor', () => worker(async () => {
  await assert.rejects(editor.edit(edit => {
    edit.delete(new vs.Range(2, 0, 2, 2));
    edit.replace(new vs.Range(2, 1, 2, 3), 'x');
  }), /overlap/i);
  assert.equal(events.length, 0);
  const snippet = new vs.SnippetString().appendPlaceholder('value');
  assert.equal(await editor.insertSnippet(snippet, [new vs.Position(0, 1), new vs.Range(2, 0, 2, 2)], {undoStopAfter:false}), false);
  assert.equal(events[0].template, snippet.value);
  assert.equal(events[0].ranges.length, 2);
  assert.equal(events[0].options.undoStopAfter, false);
  assert.equal(doc.getText(), 'a😀\r\n  \r\nfoo');
  send('editorsDelta', {removedEditors:['first'], newActiveEditor:null});
  assert.equal(await editor.insertSnippet(snippet), false);
  assert.equal(await editor.edit(() => {}), false);
  assert.equal(events.length, 1);
}));

test('UTF-16 offsets, CRLF, line endings and reversed selection coordinates agree', () => worker(async () => {
  assert.equal(doc.eol, vs.EndOfLine.CRLF);
  assert.equal(doc.lineAt(1).firstNonWhitespaceCharacterIndex, 2);
  assert.equal(doc.getText(doc.lineAt(0).rangeIncludingLineBreak), 'a😀\r\n');
  assert.equal(doc.getText(doc.lineAt(2).rangeIncludingLineBreak), 'foo');
  assert.throws(() => doc.lineAt(3));
  assert.deepEqual(doc.positionAt(4), new vs.Position(0, 3));
  assert.deepEqual(doc.positionAt(-2), new vs.Position(0, 0));
  assert.equal(doc.offsetAt(new vs.Position(1, 99)), 7);
  assert.equal(doc.offsetAt(new vs.Position(9, 99)), doc.getText().length);
  assert.equal(doc.validatePosition(new vs.Position(0, 100)).character, 3);
  const reversed = new vs.Selection(2, 3, 2, 0);
  assert.ok(reversed.isReversed);
  assert.equal(reversed.active.character, 0);
  assert.equal(doc.getText(reversed), 'foo');
  assert.equal(reversed.start.character, 0);
  assert.deepEqual(reversed.start.translate({ characterDelta: 2 }), new vs.Position(2, 2));
  assert.deepEqual(reversed.end.with({ line: 1 }), new vs.Position(1, 3));
  assert.equal(reversed.with({end: new vs.Position(2,1)}).end.character, 1);
  assert.throws(() => doc.getWordRangeAtPosition(new vs.Position(2,1), /(?:)/g));
  send('documentChanged', {uri, text:'x\n', version:8});
  assert.equal(doc.lineCount, 2);
  assert.equal(doc.eol, vs.EndOfLine.LF);
  assert.equal(doc.lineAt(1).text, '');
}));

test('language selector scores and actual provider dispatch agree on language, scheme and relative globs', () => worker(async () => {
  const root = vs.Uri.file(require('path').resolve('project'));
  const match = { scheme:'file', language:'typescript', pattern:new vs.RelativePattern(root,'src/**/*.{js,ts}') };
  assert.equal(vs.languages.match('*', doc), 5);
  assert.equal(vs.languages.match(match, doc), 10);
  assert.equal(vs.languages.match({scheme:'file', language:'python'}, doc), 0);
  assert.equal(vs.languages.match({pattern:'**/*.vue'}, doc), 0);
  assert.equal(vs.languages.match({pattern:new vs.RelativePattern(vs.Uri.joinPath(root,'other'),'**/*.ts')}, doc), 0);
  assert.equal(vs.languages.match(['python',match], doc), 10);
  assert.ok((await vs.languages.getLanguages()).includes('typescript'));
  let calls = [];
  for (const [selector,text] of [[match,'right'],[{pattern:'**/*.vue'},'wrong']]) {
    vs.languages.registerCompletionItemProvider(selector, {provideCompletionItems() {
      calls.push(text);
      return new vs.CompletionList([new vs.CompletionItem(text)], true);
    }}, '.');
  }
  const result = new Promise(resolve => host.on('event', event => { if (event.id===42) resolve(event.result); }));
  send('provideCompletionItems', {uri, position:{line:0,character:0}});
  const value = await result;
  assert.deepEqual(calls,['right']);
  assert.equal(value.isIncomplete, true);
  assert.deepEqual(send('getProviderCapabilities', {}).result.completion[0].triggerCharacters, ['.']);
}));

test('workbench applies Monaco edits and snippets only to the requested live version', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const method = source.match(/\tprivate _applyEditorOperation\([\s\S]+?(?=\n\tprivate )/)?.[0];
  expect(method).toBeTruthy();
  const {code} = await transform('class Host { '+method+' }', {loader:'ts'});
  const calls = [];
  const snippets = {apply: (...args) => calls.push(['snippet', ...args])};
  const Host = new Function('Range','toVscRange','SnippetController2','EditorOption','EndOfLineSequence', code+';return Host;')(
    Range, r => ({startLineNumber:r.start.line+1,startColumn:r.start.character+1,endLineNumber:r.end.line+1,endColumn:r.end.character+1}),
    {get:()=>snippets},{readOnly:1},{LF:0,CRLF:1});
  const host = new Host();
  const model = {getVersionId:()=>7,pushEOL: eol=>calls.push(['eol', eol])};
  const editor = {getModel:()=>model,getOption:()=>false,executeEdits:(src, edits)=>{calls.push(['edit',edits]);return true;},pushUndoStop:()=>calls.push(['stop'])};
  host._findTrackedEditor = id => id === 'editor' ? editor : undefined;
  const range = {start:{line:0,character:1},end:{line:0,character:3}};
  const op = {type:'tryEditorEdit', editorId:'editor',version:7,edits:[{range,text:'replace'}],eol:2, options:{undoStopBefore:false}};
  expect(host._applyEditorOperation({...op,version:6})).toBe(false);
  expect(host._applyEditorOperation({...op,editorId:'missing'})).toBe(false);
  expect(calls).toHaveLength(0);
  expect(host._applyEditorOperation(op)).toBe(true);
  expect(calls.map(c=>c[0])).toEqual(['edit','eol','stop']);
  expect(calls[0][1][0].range.startColumn).toBe(2);
  expect(host._applyEditorOperation({...op,type:'tryInsertSnippet',ranges:[range],template:'$1'})).toBe(true);
  expect(calls.at(-1)[1][0]).toMatchObject({template:'$1',range:{startColumn:2,endColumn:4}});
  editor.getOption = () => true;
  expect(host._applyEditorOperation(op)).toBe(false);
});

test('showTextDocument waits for the requested split editor and propagates an open failure', () => worker(async () => {
  const pending = vs.window.showTextDocument(doc, vs.ViewColumn.Two, true);
  const request = events.at(-1);
  assert.deepEqual(request.options, { viewColumn: 2, preserveFocus: true });
  assert.equal(typeof request.requestId, 'number');
  send('editorsDelta', {addedEditors:[{id:'split', documentUri:uri, viewColumn:2}]});
  send('messageResponse', {requestId:request.requestId, value:{editorId:'split'}});
  const second = await pending;
  assert.equal(second.viewColumn, 2);
  assert.notEqual(second, editor);
  assert.equal(vs.window.activeTextEditor, editor);
  const failed = vs.window.showTextDocument(doc.uri, {preview:false});
  send('messageResponse', {requestId:events.at(-1).requestId, value:{error:'open cancelled'}});
  await assert.rejects(failed, /open cancelled/);
}));

test('workbench selects the returned code editor, applies selection and reports cancellation', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const method = source.match(/\tprivate async _onShowTextDocument\([\s\S]+?(?=\n\tprivate )/)?.[0];
  const {code} = await transform('class Host { '+method+' }', {loader:'ts'});
  const Host = new Function('URI', 'getCodeEditor', 'columnToEditorGroup', 'toVscRange', code+';return Host;')(
    {parse:s=>new URL(s)}, editor=>editor, (_groups,_config,column)=>column+20,
    r=>({startLineNumber:r.start.line+1, startColumn:r.start.character+1, endLineNumber:r.end.line+1, endColumn:r.end.character+1}));
  const host = new Host();
  const editor = {};
  host._trackedEditors = new Map([['wrong',{editor:{}}]]);
  host._updateTrackedEditors = () => host._trackedEditors.set('right',{editor});
  let opened;
  host.editorService = {async openEditor(input, group) {opened = {input, group}; return {getControl:()=>editor};}};
  const selection = {start:{line:3,character:1},end:{line:5,character:6}};
  const result = await host._onShowTextDocument('file:///a.ts',{viewColumn:2,selection,preview:false});
  expect(opened).toMatchObject({group:21,input:{options:{pinned:true,selection:{startLineNumber:4,endColumn:7}}}});
  expect(result).toEqual({editorId:'right'});
  host.editorService.openEditor = async () => undefined;
  expect((await host._onShowTextDocument('file:///a.ts')).error).toBeTruthy();
});

apiCase(['window.state','WindowState.focused','WindowState.active','window.onDidChangeWindowState'], 'only the active window publishes changes to focus and user activity', () => worker(async () => {
  const states = [];
  const sub = vs.window.onDidChangeWindowState(state => states.push(state));
  const update = (windowId, focused, active) => send('tabGroupsChanged', {
    windowId, focused, active, groups:[{id:1,viewColumn:1,isActive:true,tabs:[]}],
  });
  update('A', true, true);
  update('A', false, true);
  update('A', false, true);
  update('B', true, true);
  update('A', false, false);
  update('B', true, false);
  assert.deepEqual(states, [
    {focused:false,active:true}, {focused:true,active:true}, {focused:true,active:false},
  ]);
  assert.equal(vs.window.state, states.at(-1));
  sub.dispose();
  update('B', true, true);
  assert.equal(states.length, 3);
}));

test('status messages stack, restore on completion and expire without removing newer messages', () => worker(async () => {
  const first = vs.window.setStatusBarMessage('first');
  const done = Promise.withResolvers();
  const next = vs.window.setStatusBarMessage('second', done.promise);
  assert.equal(events.at(-1)?.text, 'second');
  done.resolve();
  await Promise.resolve();
  assert.equal(events.at(-1).text, 'first');
  next.dispose();
  vs.window.setStatusBarMessage('timed', 2);
  const last = vs.window.setStatusBarMessage('last');
  await Bun.sleep(12);
  assert.equal(events.at(-1).text, 'last');
  last.dispose();
  assert.equal(events.at(-1).text, 'first');
  first.dispose();
  assert.equal(events.at(-1).type, 'statusBarItemHide');
}));
