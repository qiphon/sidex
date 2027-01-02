import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { WebviewInput } from '../../src/vs/workbench/contrib/webviewPanel/browser/webviewEditorInput.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { Event } from '../../src/vs/base/common/event.ts';

test('only the owning window marks a live custom editor dirty and routes save, revert, undo and redo', async () => {
  const src = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = src.slice(src.indexOf('private _handleMessage('), src.indexOf('private _onRegisterVirtualDocument('))
    + src.slice(src.indexOf('private _onCustomDocument('), src.indexOf('private _onCreateWebviewPanel('));
  const { code } = transformSync('class Bridge { ' + methods + ' }', { loader: 'ts' });
  const commands = {};
  const command = id => ({ addImplementation(priority, _, run) {
    assert.ok(priority > 100);
    assert.equal(commands[id], undefined);
    commands[id] = run;
    return { dispose() { delete commands[id]; } };
  } });
  const Bridge = new Function('URI', 'UndoCommand', 'RedoCommand', code + 'return Bridge;')(URI, command('undo'), command('redo'));
  const editor = new WebviewInput({ name: 'Example', viewType: 'example' }, { isFocused: true, dispose() {} },
    { onDidColorThemeChange: Event.None });
  let destination, ok = true;
  const calls = [], changes = [], disposables = [];
  const bridge = Object.assign(new Bridge(), {
    _tabGroups: { windowId: 'one' }, _webviewPanels: new Map([['doc', editor]]), _ws: {},
    editorService: { activeEditor: editor },
    fileDialogService: { async showSaveDialog(opts) { assert.equal(opts.defaultUri.path, '/a.demo'); return destination; } },
    _register(d) { disposables.push(d); },
    async _request(type, params) {
      assert.equal(type, 'workbenchProvider');
      assert.equal(params.op, 'customAction');
      assert.equal(params.key, 'provider');
      assert.equal(params.panelId, 'doc');
      calls.push([params.action, params.destination]);
      return ok;
    }
  });
  const update = extra => bridge._handleMessage({ type: 'customDocument', key: 'provider', windowId: 'one',
    panelId: 'doc', uri: 'file:///a.demo', dirty: true, canUndo: true, canRedo: false, ...extra });
  editor.onDidChangeDirty(() => changes.push(editor.isDirty()));
  update({ windowId: 'other' });
  assert.equal(editor.isReadonly(), true);
  assert.equal(editor.isDirty(), false);
  update();
  update();
  assert.equal(editor.isReadonly(), false);
  assert.deepEqual(changes, [true]);
  bridge.editorService.activeEditor = undefined;
  assert.equal(commands.undo(), false);
  bridge.editorService.activeEditor = editor;
  assert.equal(commands.redo(), false);
  await commands.undo();
  update({ dirty: false, canUndo: false, canRedo: true });
  await commands.redo();
  update();
  assert.equal(await editor.save(1), editor);
  assert.equal(await editor.saveAs(1), undefined);
  destination = URI.file('/b.demo');
  assert.equal(await editor.saveAs(1), editor);
  await editor.revert(1);
  assert.deepEqual(calls, [['undo'], ['redo'], ['save'], ['saveAs', 'file:///b.demo'], ['revert']].map(([a,b]) => [a,b]));
  assert.deepEqual(changes, [true, false, true]);
  ok = false;
  await assert.rejects(editor.save(1));
  assert.equal(editor.isDirty(), true);
  editor.dispose();
  disposables.forEach(d => d.dispose());
});

test('layout revival retains the URI separately from webview-controlled state and rebinds only the owning provider', async () => {
  const compile = (contents, name, bindings) => {
    const {code}=transformSync(contents,{loader:'ts',target:'es2022'});
    return new Function(...Object.keys(bindings),code+';return '+name)(...Object.values(bindings));
  };
  const dir='src/vs/workbench/contrib/';
  const serializer=readFileSync(dir+'webviewPanel/browser/webviewEditorInputSerializer.ts','utf8');
  const Serializer=compile('class Serializer { '+serializer.slice(serializer.indexOf('public canSerialize('), serializer.indexOf('export function reviveWebviewExtensionDescription')), 'Serializer',
    {reviveWebviewExtensionDescription(){},reviveWebviewIconPath(){},reviveState:s=>s,restoreWebviewOptions:x=>x,restoreWebviewContentOptions:x=>x});
  const s=Object.assign(new Serializer(),{_webviewWorkbenchService:{shouldPersist:()=>true,openRevivedWebview:opts=>({...opts,webview:opts.webviewInitInfo})}});
  const original={viewType:'test.editor',getName:()=>'a',webview:{state:'{"uri":"file:///wrong"}',options:{}},
    extensionCustomEditor:{uri:'file:///right',owner:'demo.a'}};
  const restored=s.deserialize(null,s.serialize(original));
  assert.deepEqual(restored.extensionCustomEditor,original.extensionCustomEditor);
  const provider=readFileSync(dir+'extensions/browser/workbenchProviders.ts','utf8');
  const Bridge=compile('class Bridge { '+provider.slice(provider.indexOf('accept(event: ProviderEvent)'),provider.indexOf("case 'chatProgress':"))+'} } }','Bridge',
    {IWebviewWorkbenchService:'webviews',generateUuid:()=>'id'});
  let resolver, request, bound, synced;
  const b=Object.assign(new Bridge(),{
    records:new Map(),instantiation:{invokeFunction:fn=>fn({get:()=>({registerResolver(r){resolver=r;return {dispose(){}};}})})},
    request:async p=>request=p,bindPanel:(id,panel)=>{bound=[id,panel];return ()=>{synced=request?.panelId;};}
  });
  b.accept({kind:'customEditor',id:'test.editor',owner:'demo.a',key:'provider'});
  assert.equal(resolver.canResolve({...restored,extensionCustomEditor:{owner:'demo.b',uri:'file:///wrong'}}),false);
  assert.equal(resolver.canResolve(restored),true);
  await resolver.resolveWebview(restored,{isCancellationRequested:false});
  assert.deepEqual(bound,['revived.id',restored]);
  assert.equal(synced,'revived.id');
  assert.deepEqual(request,{op:'openCustomEditor',key:'provider',panelId:'revived.id',uri:'file:///right'});
});

test('webview content policy respects the extension allowlist and opt-in privileges', () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private _webviewContentOptions('), source.indexOf('private _onCreateWebviewPanel('));
  const {code} = transformSync('class Bridge { '+methods+' }',{loader:'ts'});
  const Bridge = new Function('URI',code+'return Bridge;')(URI);
  const get = opts => new Bridge()._webviewContentOptions(opts);
  assert.equal(get({}).allowScripts,false);
  assert.deepEqual(get({}).localResourceRoots,[]);
  const policy=get({enableScripts:true,enableForms:false,enableCommandUris:['foo'],
    localResourceRoots:[URI.file('/allowed').toJSON()], portMapping:[{webviewPort:30,extensionHostPort:40}]});
  assert.equal(policy.allowForms,false);
  assert.equal(policy.localResourceRoots[0].path,'/allowed');
  assert.deepEqual(policy.enableCommandUris,['foo']);
  assert.equal(policy.portMapping[0].webviewPort,30);
});
