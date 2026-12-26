import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { transformSync } from 'esbuild';
import { fixture } from './helpers.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';
import { URI } from '../../src/vs/base/common/uri.ts';
import { raceCancellation } from '../../src/vs/base/common/async.ts';
import { CancellationToken, CancellationTokenSource } from '../../src/vs/base/common/cancellation.ts';
import { decodeBase64 } from '../../src/vs/base/common/buffer.ts';
import { ResourceFileEdit, ResourceTextEdit } from '../../src/vs/editor/browser/services/bulkEditService.ts';
import { FileOperation } from '../../src/vs/platform/files/common/files.ts';

const previous = process.env.SIDEX_BUN_SHIM_DIR;
const shim = prepareBunVscodeShim();
process.env.SIDEX_BUN_SHIM_DIR = shim.root;
const host = require('../../src-tauri/extension-host/host.cjs');
if (previous === undefined) delete process.env.SIDEX_BUN_SHIM_DIR;
else process.env.SIDEX_BUN_SHIM_DIR = previous;
afterAll(() => cleanupBunVscodeShim(shim.root));
const api = globalThis.__sidex_vscode_shim__;
const w = api.workspace;
const wire = message => JSON.parse(JSON.stringify(message));

// Exercise both sides of the actual asynchronous wire protocol, replacing
// only the desktop services and WebSocket transport.
function workbench(apply) {
  const source = fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const select = (a, b) => source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)));
  const methods = select('private _handleMessage(', 'private _onRegisterVirtualDocument(')
    + select('private async _onApplyEdit(', 'private async _onShowTextDocument(');
  const {code} = transformSync(select('function toVscRange(', 'function isSyncedModelScheme(')
    + 'class Bridge { ' + methods + ' }', {loader:'ts'});
  const globals = { URI, ResourceTextEdit, ResourceFileEdit, FileOperation, decodeBase64, raceCancellation,
    generateUuid: () => crypto.randomUUID() };
  const Bridge = new Function(...Object.keys(globals), code + '\nreturn Bridge;')(...Object.values(globals));
  const bridge = new Bridge();
  Object.assign(bridge, {
    _connected:true, _handshakeSeen:true, _workerReady:true, _pendingCallbacks:new Map(),
    _hostDocumentVersions:new Map(), _register() {}, _nextId: () => 1,
    _send: message => host.handleMessage(wire(message)),
    _request: async (type,params) => wire(await host.handleMessage(wire({type, params}))).result,
    logService: {warn() {}}, bulkEditService: {apply},
    textFileService: {files:{addSaveParticipant(p) { bridge.save = p.participate; }}},
    workingCopyFileService: {
      addFileOperationParticipant(p) { bridge.will = p.participate; },
      onDidRunWorkingCopyFileOperation(listener) { bridge.did = listener; }
    }
  });
  bridge._registerWorkspaceParticipants();
  const receive = msg => { if (msg.type === 'applyEdit') bridge._handleMessage(wire(msg)); };
  host.on('event', receive);
  bridge.disconnect = () => host.off('event', receive);
  return bridge;
}

const token = CancellationToken.None;
const uri = api.Uri.parse(URI.file(path.join(os.tmpdir(),'some file.ts')).toString());
const dest = api.Uri.parse('file:///project/new.ts');

test('workspace.applyEdit waits for the actual bulk result and forwards ordered binary, text and file edits', async () => {
  const applied = [];
  const bridge = workbench(async edits => {
    applied.push(...edits);
    return {isApplied:false};
  });
  try {
    const edit = new api.WorkspaceEdit();
    edit.createFile(uri, {overwrite:true, contents:new Uint8Array([0,255,64])});
    edit.set(uri,[api.TextEdit.insert(new api.Position(0,0),'x')]);
    edit.renameFile(uri, dest, {ignoreIfExists:true});
    edit.deleteFile(dest, {recursive:true});
    assert.equal(await w.applyEdit(edit), false);
    assert.deepEqual(applied.map(x=>x.constructor.name), ['ResourceFileEdit','ResourceTextEdit','ResourceFileEdit','ResourceFileEdit']);
    assert.deepEqual([...(await applied[0].options.contents).buffer], [0,255,64]);
    assert.equal(applied[0].newResource.toString(), uri.toString());
    assert.equal(applied[1].textEdit.text,'x');
    assert.equal(applied[2].oldResource.toString(),uri.toString());
    assert.equal(applied[2].newResource.toString(),dest.toString());
    assert.equal(applied[2].options.ignoreIfExists,true);
    assert.equal(applied[3].oldResource.toString(),dest.toString());
    assert.equal(applied[3].newResource,undefined);
  } finally { bridge.disconnect(); }
});

test('working-copy participants await changes, skip stale callbacks and only announce successful file operations', async () => {
  const flow = [], disposables = [];
  const bridge = workbench(async (edits,options) => {
    flow.push(['edit',edits[0].textEdit.text,options.undoRedoGroupId]);
    return {isApplied:true};
  });
  const files = [{source: URI.parse(uri.toString()), target: URI.parse(dest.toString())}];
  const receiver = {};
  let late;
  try {
    w.onWillRenameFiles(function (e) {
      flow.push(['before', this === receiver, e.files[0].oldUri.fsPath.endsWith('some file.ts'), e.files[0].newUri.toString()]);
      late = () => e.waitUntil(Promise.resolve());
      e.waitUntil(Promise.resolve().then(() => {
        const edit = new api.WorkspaceEdit();
        edit.insert(uri,new api.Position(0,0),'rename');
        return edit;
      }));
    },receiver,disposables);
    w.onDidRenameFiles(e => flow.push(['after',e.files[0].oldUri.toString(),e.files[0].newUri.toString()]),null,disposables);
    for (const verb of ['Create','Delete']) {
      for (const when of ['Will','Did']) {
        w['on' + when + verb + 'Files'](e => flow.push([when + verb,e.files[0].toString()]),null,disposables);
      }
    }
    await bridge.will(files,FileOperation.MOVE,{undoRedoGroupId:4},1000,token);
    assert.throws(late,/waitUntil/);
    assert.deepEqual(flow,[['before',true,true,dest.toString()],['edit','rename',4]]);
    bridge.did({operation:FileOperation.MOVE,files});
    assert.deepEqual(flow.pop(),['after',uri.toString(),dest.toString()]);
    for (const op of [FileOperation.CREATE,FileOperation.COPY,FileOperation.DELETE,FileOperation.WRITE]) {
      await bridge.will(files,op,undefined,1000,token);
      bridge.did({operation:op,files});
    }
    assert.deepEqual(flow.slice(2),['WillCreate','DidCreate','WillCreate','DidCreate','WillDelete','DidDelete'].map(k=>[k,dest.toString()]));
    disposables.forEach(d=>d.dispose());
    const count = flow.length;
    bridge.did({operation:FileOperation.MOVE,files});
    assert.equal(flow.length,count);
  } finally { disposables.forEach(d=>d.dispose()); bridge.disconnect(); }
});

test('workspace.fs writes, renames and deletes do not synthesize user file events', async () => {
  const f = fixture('sidex-fs-events-');
  const marks = [], disposables = [];
  try {
    for (const kind of ['Create','Rename','Delete']) {
      for (const when of ['Will','Did']) w['on'+when+kind+'Files'](()=>marks.push(kind),null,disposables);
    }
    const a = api.Uri.file(path.join(f.root,'a')), b = api.Uri.file(path.join(f.root,'b'));
    await w.fs.writeFile(a,new Uint8Array([1]));
    await w.fs.rename(a,b);
    await w.fs.delete(b);
    assert.deepEqual(marks,[]);
  } finally { disposables.forEach(d=>d.dispose()); f.dispose(); }
});

test('bulk create observes one will/did pair, no did on failure and no recursive participant writes', async () => {
  const flow = [], subscriptions = [];
  const bridge = workbench(async edits => {
    const files = edits.map(edit => ({target:edit.newResource}));
    await bridge.will(files,FileOperation.CREATE,{},1000,token);
    const name = files[0].target.path;
    flow.push('write ' + name);
    if (name === '/failed') throw new Error('write failed');
    bridge.did({operation:FileOperation.CREATE,files});
    return {isApplied:true};
  });
  try {
    w.onWillCreateFiles(e => {
      flow.push('will ' + e.files[0].path);
      if (e.files[0].path !== '/a') return;
      const edit = new api.WorkspaceEdit();
      edit.createFile(api.Uri.parse('file:///generated'));
      e.waitUntil(Promise.resolve(edit));
    },null,subscriptions);
    w.onDidCreateFiles(e => flow.push('did ' + e.files[0].path),null,subscriptions);
    for (const file of ['/a','/failed']) {
      const edit = new api.WorkspaceEdit();
      edit.createFile(api.Uri.parse('file://' + file));
      assert.equal(await w.applyEdit(edit),file === '/a');
    }
    assert.deepEqual(flow,['will /a','write /generated','did /generated','write /a','did /a','will /failed','write /failed']);
  } finally { subscriptions.forEach(s => s.dispose()); bridge.disconnect(); }
});

test('file waitUntil handles cancellation, timeout and rejection without applying late edits', async () => {
  const cancellation = new CancellationTokenSource();
  const files = [{target:URI.parse(dest.toString())}];
  const applied = [];
  const bridge = workbench(async edits => { applied.push(...edits); return {isApplied:true}; });
  const subscriptions = [];
  let release;
  const tokens = [];
  try {
    w.onWillDeleteFiles(e => e.waitUntil(Promise.reject(new Error('isolated'))),null,subscriptions);
    w.onWillDeleteFiles(e => {
      tokens.push(e.token);
      e.waitUntil(new Promise(resolve => { release = resolve; }));
      cancellation.cancel();
    },null,subscriptions);
    const outcome = await Promise.race([
      bridge.will(files,FileOperation.DELETE,{},500,cancellation.token).then(()=>'cancelled'),
      Bun.sleep(100).then(()=>'blocked'),
    ]);
    const edit = new api.WorkspaceEdit();
    edit.createFile(uri);
    release(edit);
    assert.equal(outcome,'cancelled');
    await bridge.will(files,FileOperation.DELETE,{},20,token);
    release(edit);
    await Bun.sleep(1);
    assert.deepEqual(applied,[]);
    assert.deepEqual(tokens.map(t => t?.isCancellationRequested),[true,true]);
  } finally { cancellation.dispose(); subscriptions.forEach(s=>s.dispose()); bridge.disconnect(); }
});

test('create participants cannot edit an unborn file or prevent another extension from contributing', async () => {
  const applied = [], subscriptions = [];
  const bridge = workbench(async edits => { applied.push(...edits); return {isApplied:true}; });
  try {
    w.onWillCreateFiles(e => e.waitUntil(Promise.reject()),null,subscriptions);
    w.onWillCreateFiles(e => {
      const edit = new api.WorkspaceEdit();
      edit.insert(e.files[0],new api.Position(0,0),'not yet');
      edit.insert(uri,new api.Position(0,0),'include');
      e.waitUntil(Promise.resolve(edit));
    },null,subscriptions);
    await bridge.will([{target:URI.parse(dest.toString())}],FileOperation.CREATE,{},1000,token);
    assert.deepEqual(applied.map(edit => edit.textEdit.text),['include']);
  } finally { subscriptions.forEach(s=>s.dispose()); bridge.disconnect(); }
});

test('explicit saves return the actual active window result without running in other windows', async () => {
  const calls = [];
  const bridge = workbench();
  const previousWindow = host._activeWindowId;
  host._activeWindowId = 'active';
  bridge._tabGroups = { windowId:'active' };
  bridge.textFileService.save = async target => { calls.push(target.toString()); return target; };
  const onSave = msg => {
    if (msg.type !== 'saveResource') return;
    calls.push(msg.windowId);
    bridge._handleMessage(wire(msg));
  };
  host.on('event',onSave);
  try {
    bridge._handleMessage({type:'saveResource',windowId:'other',requestId:0,uri:dest.toString()});
    assert.equal((await w.save(uri)).toString(),uri.toString());
    assert.deepEqual(calls,['active',uri.toString()]);
  } finally { host._activeWindowId = previousWindow; host.off('event',onSave); bridge.disconnect(); }
});

test('will-save awaits edits in order, rejects late waitUntil, ignores concurrent changes and reports FocusOut', async () => {
  const key = uri.toString(), flow = [], disposables = [];
  const notify = (type,data={}) => host.handleMessage({type,params:{uri:key,...data}});
  notify('documentOpened',{text:'before',languageId:'typescript',version:1,isDirty:true});
  const bridge = workbench(async edits => {
    flow.push(['apply', edits[0].versionId, edits[0].textEdit.text, edits[1].textEdit.eol]);
    notify('documentChanged',{text:'after',version:2});
    return {isApplied:true};
  });
  bridge._hostDocumentVersions.set(key,1);
  try {
    let late;
    w.onWillSaveTextDocument(e => {
      flow.push([e.document.getText(),e.reason]);
      late = () => e.waitUntil(Promise.resolve());
      e.waitUntil(Promise.resolve([
        api.TextEdit.replace(new api.Range(0,0,0,6),'after'),api.TextEdit.setEndOfLine(api.EndOfLine.CRLF)
      ]));
    },null,disposables);
    w.onWillSaveTextDocument(e => {
      flow.push([e.document.getText()]);
      e.waitUntil(Promise.resolve().then(() => {
        notify('documentChanged',{text:'concurrent',version:3});
        return [api.TextEdit.insert(new api.Position(0,0),'stale')];
      }));
    },null,disposables);
    w.onDidSaveTextDocument(doc => flow.push(['saved',doc.getText(),doc.isDirty]),null,disposables);
    await bridge.save({resource:URI.parse(key),textEditorModel:{getVersionId:()=>1}},{reason:4},null,token);
    assert.throws(late,/waitUntil/);
    notify('documentSaved');
    assert.deepEqual(flow,[['before',api.TextDocumentSaveReason.FocusOut],['apply',1,'after',1],['after'],['saved','concurrent',false]]);
  } finally { disposables.forEach(d=>d.dispose()); notify('documentClosed'); bridge.disconnect(); }
});

test('saveAll honors includeUntitled, handles cancellation and runs only in the active workbench', async () => {
  const calls = [];
  const bridge = workbench(async () => ({isApplied:true}));
  bridge._tabGroups = {windowId:'active'};
  bridge.editorService = {saveAll: async options => { calls.push(options.includeUntitled); return {success:false}; }};
  const onSave = msg => { if (msg.type === 'saveAll') bridge._handleMessage(wire(msg)); };
  host.on('event',onSave);
  try {
    bridge._handleMessage({type:'saveAll',windowId:'other',requestId:123,includeUntitled:false});
    assert.equal(await w.saveAll(true),false);
    assert.deepEqual(calls,[true]);
  } finally { host.off('event',onSave); bridge.disconnect(); }
});
