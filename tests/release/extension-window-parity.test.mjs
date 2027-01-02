import { apiCase } from '../vscode-api/case.mjs';
import { probe } from '../vscode-api/probe.mjs';

apiCase(['SecretStorage.get','SecretStorage.store','SecretStorage.delete','SecretStorage.keys','SecretStorage.onDidChange',
  'ExtensionContext.environmentVariableCollection'], 'native secret requests stay off the workbench socket, honor profile and never acknowledge a failed write', () => probe(async () => {
  const messages = [], changes = [], publicEvents = [];
  host.on('event', msg => publicEvents.push(msg));
  host._nativeSecret = async payload => {
    messages.push(payload);
    if (payload.key === 'fail') throw Error('locked');
    return { get: 'value', keys: ['token'], delete: true }[payload.operation];
  };
  const ext = context('Demo.Test');
  ext.environmentVariableCollection.replace('DEMO_VAR', 'test');
  a.equal(context('Demo.Test').environmentVariableCollection.get('DEMO_VAR').value, 'test');
  ext.secrets.onDidChange(e => changes.push(e));
  await ext.secrets.store('token', 'private-value');
  a.equal(await context('Demo.Test').secrets.get('token'), 'value');
  a.deepEqual(await ext.secrets.keys(), ['token']);
  await a.rejects(ext.secrets.store('fail', 'private-value'), /locked/);
  init({profileId:'another',isDefaultProfile:false});
  await ext.secrets.delete('token');
  a.deepEqual(changes, [{key:'token'},{key:'token'}]);
  a.deepEqual(messages.map(m=>m.operation), ['set','get','keys','set','delete']);
  a.equal(messages[0].extension,'demo.test');
  a.equal(messages[0].profile,null);
  a.equal(messages.at(-1).profile,'another');
  a.ok(!JSON.stringify(publicEvents).includes('private-value'));
}));

apiCase(['WebviewPanel.onDidChangeViewState','WebviewPanelOnDidChangeViewStateEvent.webviewPanel',
  'WebviewPanel.iconPath','WebviewPanel.options','WebviewPanel.active','WebviewPanel.visible',
  'WebviewPanelOptions.enableFindWidget','WebviewPanelOptions.retainContextWhenHidden',
  'Webview.options','Webview.cspSource','WebviewOptions.enableScripts','WebviewOptions.enableForms',
  'WebviewOptions.enableCommandUris','WebviewOptions.localResourceRoots','WebviewOptions.portMapping',
  'WebviewPortMapping.webviewPort','WebviewPortMapping.extensionHostPort'],
'panel visibility, active state and options change only in its own window and dispose cleanly', () => probe(() => {
  const opts = { enableFindWidget:true, retainContextWhenHidden:true, enableScripts:false, enableForms:true,
    enableCommandUris:['test.link'], localResourceRoots:[v.Uri.file(root)], portMapping:[{webviewPort:30,extensionHostPort:40}] };
  const events=[], messages=[];
  host.on('event',e=>messages.push(e));
  const p=v.window.createWebviewPanel('test.p','test',2,opts);
  const update=(w,n)=>host.handleMessage({type:'webviewPanelState',sidexWindowId:w,params:{panelId:p._panelId,active:false,visible:false,viewColumn:n}});
  a.equal(p.options.enableFindWidget,true);
  a.equal(p.options.retainContextWhenHidden,true);
  p.iconPath=v.Uri.file(root);
  a.equal(p.iconPath.fsPath,root);
  a.match(p.webview.cspSource,/vscode/);
  a.deepEqual(p.webview.options.portMapping,opts.portMapping);
  a.deepEqual(p.webview.options.localResourceRoots,opts.localResourceRoots);
  a.deepEqual(p.webview.options.enableCommandUris,opts.enableCommandUris);
  a.equal(p.webview.options.enableForms,true);
  const sub=p.onDidChangeViewState(e=>events.push([e.webviewPanel,e.webviewPanel.active,e.webviewPanel.visible,e.webviewPanel.viewColumn]));
  update('two',4);a.equal(p.active,true);
  update('one',3);update('one',3);
  a.deepEqual(events,[[p,false,false,3]]);
  p.webview.options={enableScripts:true};
  a.equal(messages.at(-1).type,'webviewOptions');
  a.equal(messages.at(-1).options.enableScripts,true);
  a.equal(p.webview.options.enableForms,undefined);
  sub.dispose();update('one',4);a.equal(events.length,1);
  p.dispose();update('one',5);a.equal(p.viewColumn,4);
}));

apiCase(['TextEditor.visibleRanges','TextEditor.viewColumn','window.onDidChangeTextEditorSelection',
  'window.onDidChangeTextEditorVisibleRanges','TextEditorSelectionChangeEvent.textEditor','TextEditorSelectionChangeEvent.selections',
  'TextEditorSelectionChangeEvent.kind','TextEditorVisibleRangesChangeEvent.textEditor','TextEditorVisibleRangesChangeEvent.visibleRanges'],
'selection and visible range events identify the correct split and reflect current editor state', () => probe(() => {
  const uri=v.Uri.file(root+'/x.ts').toString();
  send('documentOpened',{uri,languageId:'typescript',version:1,text:'abc'});
  send('editorsDelta',{addedEditors:[{id:'left',documentUri:uri,viewColumn:1},{id:'right',documentUri:uri,viewColumn:2}],newActiveEditor:'left'});
  const changes=[];
  const subs=[v.window.onDidChangeTextEditorSelection(e=>changes.push(e)),v.window.onDidChangeTextEditorVisibleRanges(e=>changes.push(e))];
  const start={line:0,character:1}, end={line:0,character:3};
  const publish=()=>send('editorPropertiesChanged',{editorId:'right',selections:{source:'mouse',selections:[{anchor:start,active:end}]},visibleRanges:[{start,end}]});
  publish();
  a.equal(changes[0].textEditor,changes[1].textEditor);
  a.equal(changes[0].textEditor.viewColumn,2);
  a.equal(changes[0].kind,v.TextEditorSelectionChangeKind.Mouse);
  a.equal(changes[0].selections[0].active.character,3);
  a.deepEqual(changes[1].visibleRanges,changes[1].textEditor.visibleRanges);
  a.equal(changes[1].visibleRanges[0].start.character,1);
  subs.forEach(s=>s.dispose());publish();a.equal(changes.length,2);
}));

apiCase(['version','env.appName','env.appRoot','env.appHost','env.language','env.machineId','env.sessionId',
  'env.isNewAppInstall','env.remoteName','env.shell','env.uiKind','env.onDidChangeShell','l10n.bundle','l10n.uri'],
'desktop metadata and resolved shell update without exposing machine information or duplicate events', () => probe(() => {
  a.match(v.version,/^\d+\.\d+\.\d+/);
  const env=v.env;
  a.equal(env.appName,'SideX');a.equal(env.appHost,'desktop');a.ok(path.isAbsolute(env.appRoot));
  a.equal(env.uiKind,v.UIKind.Desktop);
  a.ok(env.language);
  a.equal(env.remoteName,undefined);
  a.equal(typeof env.isNewAppInstall,'boolean');
  a.notEqual(env.machineId,env.sessionId);
  a.equal(v.l10n.bundle,undefined);a.equal(v.l10n.uri,undefined);
  const changes=[];
  const sub=env.onDidChangeShell(s=>changes.push(s));
  const update=shell=>send('defaultShellChanged',{shell});
  update('/test/default');update('/test/default');
  a.equal(env.shell,'/test/default');a.deepEqual(changes,['/test/default']);
  sub.dispose();update('/test/other');a.equal(changes.length,1);
}));

apiCase(['window.registerCustomEditorProvider','CustomEditorProvider.backupCustomDocument','CustomDocument.uri',
 'CustomDocumentEditEvent.document','CustomDocumentEditEvent.label','CustomDocumentContentChangeEvent.document',
 'CustomDocumentOpenContext.untitledDocumentData'],
'reopening a saved editor layout in another worker restores the backup into the existing panel', () => probe(async () => {
  const emitter=new v.EventEmitter();let doc;
  await host._activationContext.run({id:'test.owner'},()=>v.window.registerCustomEditorProvider('ext.binary',{
    onDidChangeCustomDocument:emitter.event,
    openCustomDocument(uri,ctx){ a.deepEqual([...ctx.untitledDocumentData],[1,2]);return doc={uri,dispose(){}};},
    resolveCustomEditor(){},
    backupCustomDocument(d,{destination}){fs.writeFileSync(destination.fsPath,'edits');return {id:destination.fsPath,delete(){}};}
  }));
  const [{key}]=await host._workbench.handle({op:'customEditors'});
  await host._workbench.handle({op:'openCustomEditor',key,uri:'untitled:sample',untitledDocumentData:[1,2]});
  a.equal(doc.uri.path,'sample');
  const events=[];host.on('event',e=>events.push(e));
  emitter.fire({document:doc});
  emitter.fire({document:doc,label:'Import',undo(){},redo(){}});
  a.equal(events.at(-1).undoLabel,'Import');
  await Bun.sleep(1200);
  await host._contextStorage.flush();
}, async () => {
  const events=[];host.on('event',e=>events.push(e));
  let current;
  await host._activationContext.run({id:'test.owner'},()=>v.window.registerCustomEditorProvider('ext.binary',{
    onDidChangeCustomDocument:new v.EventEmitter().event,
    openCustomDocument(uri,ctx){a.equal(fs.readFileSync(ctx.backupId,'utf8'),'edits');return {uri,dispose(){}};},
    resolveCustomEditor(d,panel){current=panel;}
  }));
  const [{key}]=await host._workbench.handle({op:'customEditors'});
  await host._workbench.handle({op:'openCustomEditor',key,uri:'untitled:sample',panelId:'revived.existing'});
  a.equal(current._panelId,'revived.existing');
  a.equal(events.some(e=>e.type==='createWebviewPanel'),false);
  a.equal(events.find(e=>e.type==='customDocument').dirty,true);
}));

apiCase(['l10n.bundle','l10n.uri','l10n.t','l10n.t#2','l10n.t#3','env.language'],
  'extension locale bundles use comment-qualified keys, stay scoped to the caller and fall back to source text', () => probe(async () => {
  init({appLanguage:'zh-cn'});
  fs.mkdirSync(path.join(extensionPath,'locale'),{recursive:true});
  const pkg={publisher:'demo',name:'example',version:'1.0.0',main:'./index.cjs',l10n:'./locale'};
  fs.writeFileSync(path.join(extensionPath,'package.json'), JSON.stringify(pkg));
  const file=path.join(extensionPath,'locale','bundle.l10n.zh-cn.json');
  fs.writeFileSync(file,JSON.stringify({'Open {0}':'打开 {0}','Save {name}/button':'保存 {name}','New {name}':'新建 {name}'}));
  fs.writeFileSync(path.join(extensionPath,'index.cjs'),[
    "const {l10n,env}=require('vscode');",
    "exports.activate=()=>[env.language,l10n.bundle?.['Open {0}'],l10n.uri?.fsPath,l10n.t('Open {0}','a'),",
    "l10n.t({message:'Save {name}',args:{name:'b'},comment:['button']}),l10n.t('New {name}',{name:'c'}),l10n.t('Missing {0}',1)]"
  ].join('\n'));
  await send('loadExtension',{extensionPath});
  const values=await v.extensions.getExtension('demo.example').activate();
  a.deepEqual(values,['zh-cn','打开 {0}',file,'打开 a','保存 b','新建 c','Missing 1']);
  a.equal(v.l10n.uri,undefined);
  a.equal(v.l10n.t('Open {0}','a'),'Open a');
}));
