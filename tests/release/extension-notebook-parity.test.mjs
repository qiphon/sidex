import assert from 'node:assert/strict';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function check(run) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      const host = require('./src-tauri/extension-host/host.cjs');
      const v = require('vscode');
      const rpc = host._workbench;
      const scope = (id, fn) => host._contextStorage.run(id, fn);
      const uri = 'file:///example/a.ipynb';
      const data = value => ({ uri, cells: [{kind: 2, languageId: 'python', value}] });
      const open = value => host._openWorkbenchNotebook(uri, 'jupyter-notebook', data(value));
      const root = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'sidex-renderer-'));
      try { await host._activationContext.run({id:'fixture.a'}, () => (${run})());
      } catch (error) { console.error(error.stack); process.exitCode=1; }
      finally { fs.rmSync(root, {recursive:true,force:true}); }
      process.exit(process.exitCode || 0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 8000 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

apiCase(['workspace.openNotebookDocument','NotebookDocument.isClosed','window.visibleNotebookEditors',
  'window.activeNotebookEditor','NotebookDocumentShowOptions.preview', 'TabInputNotebook.uri', 'TabInputNotebook.notebookType',
  'TabInputNotebookDiff.original', 'TabInputNotebookDiff.modified','TabInputNotebookDiff.notebookType',
  'DocumentFilter.notebookType','CodeActionKind.Notebook'],
'Notebook documents, selectors, visible editors, tabs and preview options respect the originating window', () => check(async () => {
  const a = await scope('one', () => open('alpha'));
  const b = await scope('two', () => open('beta'));
  assert.notEqual(a,b);
  assert(!a.isClosed);
  assert.equal(a.cellAt(0).document.getText(), 'alpha');
  assert.equal(b.cellAt(0).document.getText(), 'beta');
  const original = v.Uri.file('/original.ipynb');
  const tab = new v.TabInputNotebook(a.uri, a.notebookType);
  const diff = new v.TabInputNotebookDiff(original, tab.uri, tab.notebookType);
  assert.equal(diff.original, original);
  assert.equal(diff.modified, a.uri);
  assert.equal(diff.notebookType, 'jupyter-notebook');
  const cell = a.cellAt(0).document;
  assert.equal(v.CodeActionKind.Notebook.value, 'notebook');
  assert.equal(v.languages.match({ notebookType:'jupyter-notebook', scheme:'file', pattern:'**/*.ipynb', language:'python' },cell),10);
  assert.equal(v.languages.match({ notebookType:'*' },cell),5);
  assert.equal(v.languages.match({ notebookType:'other' },cell),0);
  for (const [id,doc] of [['one',a],['two',b]]) {
    await scope(id,async () => {
      assert.equal(await v.workspace.openNotebookDocument(doc.uri),doc);
      assert.deepEqual(v.workspace.notebookDocuments,[doc]);
      assert.deepEqual(v.workspace.textDocuments,[doc.cellAt(0).document]);
      assert.equal(v.window.activeNotebookEditor.notebook,doc);
      assert.deepEqual(v.window.visibleNotebookEditors,[v.window.activeNotebookEditor]);
    });
  }
  await scope('one',async () => {
    const calls = [];
    host._workbenchCommands = true;
    host._requestWorkbench = async (type, payload) => { calls.push([type,payload]); return true; };
    const opts = {preview:false,viewColumn:2,preserveFocus:true};
    await v.window.showNotebookDocument(a,opts);
    assert.deepEqual(calls,[['showNotebookDocument',{uri,windowId:'one',options:opts}]]);
    await assert.rejects(v.window.showNotebookDocument(b),/unknown/i);
    await host.handleMessage({type:'disposeWorkspaceContext',sidexWindowId:'one'});
  });
  assert(a.isClosed && a.cellAt(0).document.isClosed);
  assert(!b.isClosed);
}));

apiCase(['NotebookController.notebookType','NotebookController.supportedLanguages','NotebookController.label',
  'NotebookController.description','NotebookController.detail','NotebookController.supportsExecutionOrder',
  'NotebookController.executeHandler','NotebookController.interruptHandler','NotebookController.onDidChangeSelectedNotebooks',
  'NotebookController.createNotebookCellExecution','NotebookCellExecution.cell','NotebookCellExecution.token',
  'NotebookCellExecution.executionOrder'],
'Simultaneous notebook executions at one URI can be interrupted, deselected and disposed independently', () => check(async () => {
  const c = v.notebooks.createNotebookController('kernel','jupyter-notebook','Kernel');
  Object.assign(c,{supportedLanguages:['python'],label:'Python',description:'demo',detail:'v1',supportsExecutionOrder:true});
  const kernel = rpc.snapshot().find(row=>row.kind==='kernel');
  assert.deepEqual([kernel.label,kernel.notebookType,kernel.description,kernel.detail,kernel.supportedLanguages,kernel.supportsExecutionOrder],
    ['Python','jupyter-notebook','demo','v1',['python'],true]);
  assert.equal(c.notebookType,kernel.notebookType);
  const changes=[], ops=new Map(), stopped=[];
  const event = c.onDidChangeSelectedNotebooks(e=>changes.push([e.notebook.cellAt(0).document.getText(),e.selected]));
  c.executeHandler = ([cell],doc,ctrl) => {
    assert.equal(doc,cell.notebook);
    assert.equal(c,ctrl);
    const x = ctrl.createNotebookCellExecution(cell);
    assert.equal(x.cell,cell);
    x.executionOrder = 7;
    x.start();
    ops.set(cell.document.getText(),x);
  };
  c.interruptHandler = notebook => stopped.push(notebook);
  const run = (id,op='run') => scope(id,()=>rpc.handle({op,key:kernel.key,index:0,...data(id)}));
  const one = run('one');
  const two = run('two');
  const interrupted = assert.rejects(one, /interrupted/i);
  await Bun.sleep(5);
  assert.equal(ops.size,2);
  assert.equal(ops.get('two').executionOrder,7);
  await run('one','interrupt');
  await interrupted;
  assert.deepEqual(stopped,[ops.get('one').cell.notebook]);
  assert(ops.get('one').token.isCancellationRequested);
  assert(!ops.get('two').token.isCancellationRequested);
  ops.get('two').end(true);
  assert.equal((await two).order,7);
  await run('one','close');
  assert(ops.get('one').cell.notebook.isClosed);
  assert(!ops.get('two').cell.notebook.isClosed);
  event.dispose();
  c.dispose();
  assert.deepEqual(changes,[['one',true],['two',true],['one',false]]);
}));

apiCase(['NotebookCellStatusBarItemProvider.onDidChangeCellStatusBarItems','NotebookCellStatusBarItemProvider.provideCellStatusBarItems'],
'Notebook status refresh invalidates registered views and cancels only the affected window', () => check(async () => {
  const changes=new v.EventEmitter(), snapshots=[], tokens=[];
  host.on('event',e=>{ if(e.kind==='cellStatus') snapshots.push(e); });
  const reg=v.notebooks.registerNotebookCellStatusBarItemProvider('jupyter-notebook',{
    onDidChangeCellStatusBarItems:changes.event,
    provideCellStatusBarItems(cell,token) { tokens.push(token); return {text:cell.document.getText(), alignment:1}; }
  });
  await Promise.resolve();
  changes.fire();
  await Promise.resolve();
  assert.equal(snapshots.length,2);
  for (const id of ['one','two']) {
    const [item] = await scope(id,()=>rpc.handle({op:'cellStatus',indices:[0],...data(id)}));
    assert.equal(item.text,id);
  }
  assert(!tokens[0].isCancellationRequested);
  await scope('two',()=>rpc.handle({op:'cellStatusClose',uri}));
  assert(!tokens[0].isCancellationRequested && tokens[1].isCancellationRequested);
  reg.dispose();
  changes.fire();
  await Promise.resolve();
  assert.equal(snapshots.length,2);
}));

apiCase(['notebooks.createRendererMessaging','NotebookRendererMessaging.onDidReceiveMessage','NotebookRendererMessaging.postMessage'],
'Only declared notebook renderer entrypoints load, messages target live editors, closing a window detaches frames', () => check(async () => {
  const declaration = {id:'demo',mimeTypes:['application/x-demo'],entrypoint:'./entry.js',requiresMessaging:'always'};
  fs.writeFileSync(root+'/entry.js','export function activate() {}');
  fs.symlinkSync('/etc/passwd',root+'/escape.js');
  host._extensions.set('fixture.a',{extensionPath:root, manifest:{contributes:{notebookRenderer:[
    declaration,{...declaration,id:'bad',entrypoint:'./escape.js'}]}}});
  const channel=v.notebooks.createRendererMessaging('demo');
  const sent=[],received=[];
  host._requestWorkbench=async (type, payload) => { sent.push({type,...payload}); return true; };
  const subscription=channel.onDidReceiveMessage(event=>received.push(event));
  const editors=[];
  for (const windowId of ['one','two']) {
    host._contextStorage.initialize({windowId,isTrusted:true});
    await scope(windowId,async () => {
      const list=await rpc.handle({op:'renderers',mimes:['application/x-demo']});
      assert.deepEqual(list.map(x=>x.id),['demo']);
      assert.equal(list[0].source,'export function activate() {}');
      assert.equal(list[0].messaging,true);
      const attach = {op:'rendererAttach',owner:'fixture.a',id:'demo',frame:'frame-'+windowId,...data(windowId)};
      assert.equal(await rpc.handle(attach),true);
      editors.push(v.window.activeNotebookEditor);
      assert.equal(await rpc.handle({op:'rendererMessage',frame:attach.frame,message:windowId}),true);
    });
  }
  assert.equal(received.length,2);
  assert.deepEqual(received.map(e=>e.message),['one','two']);
  assert.equal(received[1].editor,editors[1]);
  assert.equal(await scope('two',()=>rpc.handle({op:'rendererMessage',frame:'frame-one',message:0})),false);
  assert.equal(await channel.postMessage('a',editors[1]),true);
  assert.deepEqual(sent,[{type:'notebookRenderer',windowId:'two',frame:'frame-two',message:'a'}]);
  assert.equal(await channel.postMessage('both'),true);
  assert.equal(sent.length,3);
  subscription.dispose();
  await scope('one',()=>rpc.handle({op:'rendererMessage',frame:'frame-one',message:1}));
  assert.equal(received.length,2);
  await scope('one',()=>rpc.handle({op:'rendererDetach',frame:'frame-one'}));
  assert.equal(await channel.postMessage('closed',editors[0]),false);
  await host.handleMessage({type:'disposeWorkspaceContext',sidexWindowId:'two'});
  assert.equal(await channel.postMessage('closed'),false);
}));

apiCase(['NotebookDocumentShowOptions.preview','NotebookRendererMessaging.postMessage'],
'Workbench opens preview notebook in requested editor group and returns delivery acknowledgements for matching windows only', async () => {
  const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
  const code = 'class Bridge { ' + source.slice(source.indexOf('private _handleMessage('),source.indexOf('private _onRegisterVirtualDocument('))
    + source.slice(source.indexOf('private async _onShowNotebookDocument('),source.indexOf('private async _onShowTextDocument(')) + ' }';
  const frames = [];
  const handlers = {deliver(frame,message) { frames.push([frame,message]); return true; }};
  const Bridge = new Function('notebookRenderers','URI','columnToEditorGroup',
    new Bun.Transpiler({loader:'ts'}).transformSync(code)+'return Bridge;')(handlers,{parse:uri=>uri},(_a,_b,column)=>column);
  const opened=[],replies=[];
  const ui = Object.assign(new Bridge(),{_tabGroups:{windowId:'a'},_ws:{},_send:m=>replies.push(m.params),
    editorService:{openEditor:(payload,group)=>{opened.push({payload,group});return {};}}});
  const uri='file:///a.ipynb';
  ui._handleMessage({type:'showNotebookDocument',uri,windowId:'a',requestId:1,options:{preview:false,viewColumn:2,preserveFocus:true}});
  await Bun.sleep(1);
  for(const windowId of ['a','b']) ui._handleMessage({type:'notebookRenderer',requestId:2,windowId,frame:'f',message:'m'});
  assert.deepEqual(opened,[{payload:{resource:uri,options:{pinned:true,preserveFocus:true,override:'sidex.ipynb'}},group:1}]);
  assert.deepEqual(frames,[['f','m']]);
  assert.deepEqual(replies,[{requestId:1,value:true},{requestId:2,value:true}]);
});

apiCase(['notebooks.createRendererMessaging'],
'Notebook renderer bundling follows only relative in-extension modules and never executes their code in the worker', () => check(async () => {
  fs.mkdirSync(root+'/extension/lib',{recursive:true});
  fs.writeFileSync(root+'/outside.js','export const leak = "OUTSIDE-MARKER"');
  fs.symlinkSync(root+'/outside.js', root+'/extension/lib/linked.js');
  fs.writeFileSync(root+'/extension/lib/nested.js','export { label } from "../value.mjs";');
  fs.writeFileSync(root+'/extension/value.mjs','export const label = "nested-renderer";');
  fs.writeFileSync(root+'/extension/late.js','export const end = "late-renderer";');
  const sources = {
    ok: 'import { label } from "./lib/nested.js"; globalThis.workerRanRenderer = true; export async function activate(){return label + (await import("./late.js")).end}',
    traversal: 'export * from "../outside.js"',
    symlink: 'export * from "./lib/linked.js"',
    dynamic: 'export function activate() { return import("../outside.js") }',
    absolute: 'import '+JSON.stringify(root+'/outside.js'),
    package: 'import "typescript"',
    native: 'import "node:fs"',
    macro: 'import { label } from "./value.mjs" with {type:"macro"}; export const item = label();',
    remote: 'import "https://example.invalid/renderer.js"',
    network: 'export async function activate(){ await import("https://example.invalid/x.js"); }',
  };
  const notebookRenderer = Object.entries(sources).map(([id,source])=>{
    fs.writeFileSync(root+'/extension/'+id+'.js',source);
    return {id,mimeTypes:['application/x-demo'],entrypoint:'./'+id+'.js',requiresMessaging:'optional'};
  });
  host._extensions.set('fixture.a',{extensionPath:root+'/extension',manifest:{contributes:{notebookRenderer}}});
  const result = await rpc.handle({op:'renderers',mimes:['application/x-demo']});
  assert.deepEqual(result.map(r=>r.id),['ok']);
  assert.match(result[0].source,/nested-renderer/);
  assert.match(result[0].source,/late-renderer/);
  assert(!result[0].source.includes('OUTSIDE-MARKER') && !result[0].source.includes(root));
  assert.equal(globalThis.workerRanRenderer,undefined);
}));
