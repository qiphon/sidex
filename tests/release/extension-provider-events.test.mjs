import { apiCase } from '../vscode-api/case.mjs';
import { probe } from '../vscode-api/probe.mjs';

apiCase(['CodeLensProvider.onDidChangeCodeLenses','InlineValuesProvider.onDidChangeInlineValues',
  'DocumentSemanticTokensProvider.onDidChangeSemanticTokens','DocumentRangeSemanticTokensProvider.onDidChangeSemanticTokens',
  'InlayHintsProvider.onDidChangeInlayHints','FoldingRangeProvider.onDidChangeFoldingRanges'],
  'provider refresh signals reach only matching live consumers across worker and desktop', () => probe(async () => {
  const dir='./src/vs/workbench/contrib/extensions/browser/';
  const {LanguageProviderChanges,registerDesktopLanguageProvider} = await import(dir+'desktopLanguageProviders.ts');
  const src=fs.readFileSync(dir+'tauriExtensionHost.contribution.ts','utf8');
  const part=name=>{const i=src.indexOf('private '+name+'(');return src.slice(i,src.indexOf('\n\t}',i)+3);};
  const code=new Bun.Transpiler({loader:'ts'}).transformSync('class Bridge {'+part('_registerProviderKind')+part('_handleMessage')+'}');
  const Bridge=new Function('registerDesktopLanguageProvider',code+'return Bridge;')(registerDesktopLanguageProvider);
  const bridge=new Bridge();
  const changes=[], local=[];
  bridge._providerChanges=new LanguageProviderChanges();
  bridge.languageFeatures=new Proxy({}, {get:(_,field)=>({register:(_,p)=>{
    const on=p.onDidChange ?? p.onDidChangeInlineValues ?? p.onDidChangeInlayHints;
    a.equal(typeof on,'function',field);
    return on(value=>{if(['codeLensProvider','foldingRangeProvider'].includes(field))a.equal(value,p);local.push(field);});
  }})});
  host.on('event',e=>{if(e.type==='languageProviderChanged'){changes.push(e.kind);bridge._handleMessage(structuredClone(e));}});
  const rows=[
    ['CodeLens','CodeLenses','codeLens','codeLensProvider'],
    ['InlineValues','InlineValues','inlineValues','inlineValuesProvider'],
    ['DocumentSemanticTokens','SemanticTokens','semanticTokens','documentSemanticTokensProvider'],
    ['DocumentRangeSemanticTokens','SemanticTokens','semanticTokensRange','documentRangeSemanticTokensProvider'],
    ['InlayHints','InlayHints','inlayHint','inlayHintsProvider'],
    ['FoldingRange','FoldingRanges','foldingRange','foldingRangeProvider']
  ];
  for(const [method,event,kind,field] of rows) {
    const emitter=new v.EventEmitter();
    const registration=v.languages['register'+method+'Provider']('python',{['onDidChange'+event]:emitter.event},
      new v.SemanticTokensLegend(['function'],[]));
    const caps=send('getProviderCapabilities').result;
    const desktop=[];
    bridge._registerProviderKind({[kind]:caps[kind]},desktop);
    emitter.fire();
    a.deepEqual(changes.splice(0),[kind]);a.deepEqual(local.splice(0),[field]);
    desktop.forEach(d=>d.dispose());
    emitter.fire();a.deepEqual(local,[]);changes.length=0;
    registration.dispose();emitter.fire();a.deepEqual(changes,[]);
  }
  bridge._providerChanges.dispose();
}));

apiCase(['WorkspaceTimelineProvider.onDidChangeWorkspaceTimeline','TimelineOptions.cursor','TimelineOptions.limit'],
  'workspace timeline invalidation expires item handles and preserves cursor boundaries', () => probe(async () => {
  const changed=new v.EventEmitter(), rpc=host._workbench;
  const sub=v.workspace.registerWorkspaceTimelineProvider('work','Workspace',{
    onDidChangeWorkspaceTimeline:changed.event,
    provideWorkspaceTimeline(options){
      a.equal(options.cursor,'page');a.equal(options.limit,100);
      return {items:[new v.TimelineItem(v.Uri.file(root+'/example'),42)]};
    }
  });
  const [{key}]=rpc.snapshot().filter(e=>e.kind==='timeline');
  const page=await rpc.handle({op:'timeline',key,cursor:'page'});
  changed.fire();
  await a.rejects(rpc.handle({op:'timelineOpen',key,handle:page.items[0].handle}),/changed/);
  sub.dispose();changed.fire();a.equal(rpc.snapshot().some(e=>e.key===key),false);
}));
