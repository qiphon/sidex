import { apiCase } from '../vscode-api/case.mjs';
import { probe } from '../vscode-api/probe.mjs';

apiCase(['CompletionItemLabel.label','CompletionItemLabel.detail','CompletionItemLabel.description','CompletionItem.label',
  'CompletionItem.tags','CompletionItem.detail','CompletionItem.documentation','CompletionItem.sortText','CompletionItem.filterText',
  'CompletionItem.preselect','CompletionItem.commitCharacters','CompletionItem.keepWhitespace','CompletionItem.textEdit',
  'CompletionItem.additionalTextEdits','CompletionItem.command','CompletionList.items','CompletionList.isIncomplete',
  'CompletionContext.triggerKind','CompletionContext.triggerCharacter','Command.title','Command.command','Command.tooltip','Command.arguments',
  'MarkdownString.baseUri','DocumentFilter.language','DocumentFilter.scheme','DocumentFilter.pattern'],
'structured completions preserve markdown base, deprecated tag, all insertion fields and action across the desktop wire', () => probe(async () => {
  const uri=v.Uri.file(root+'/file.ts').toString(),position=new v.Position(0,1);
  send('documentOpened',{uri,languageId:'typescript',text:'a',version:1});
  const label={label:'alpha',detail:'(s)',description:'origin'};
  const item=new v.CompletionItem(label,v.CompletionItemKind.Method);
  const doc=new v.MarkdownString('[details](./info.md)');
  doc.baseUri=v.Uri.file(root+'/index.md');
  const command={title:'Act',command:'fixture.act',arguments:[1],tooltip:'hint'};
  Object.assign(item,{documentation:doc,detail:'detail',tags:[v.CompletionItemTag.Deprecated],
    textEdit:v.TextEdit.insert(position,'lpha'),additionalTextEdits:[v.TextEdit.insert(new v.Position(0,0),'import ')],
    filterText:'al',sortText:'aa',preselect:true,commitCharacters:[';'],keepWhitespace:true,command});
  const filter={language:'typescript',scheme:'file',pattern:'**/*.ts'};
  const model=v.workspace.textDocuments.find(d=>d.uri.toString()===uri);
  a.equal(v.languages.match(filter,model),10);
  for(const pair of [{language:'javascript'},{scheme:'http'},{pattern:'**/*.js'}]) a.equal(v.languages.match({...filter,...pair},model),0);
  const contextSeen=[];
  v.languages.registerCompletionItemProvider(filter,{provideCompletionItems(d,pos,t,ctx){
    contextSeen.push(ctx);
    return new v.CompletionList([item],true);
  }},'.');
  const list=await new Promise(resolve=>{
    host.on('event',event=>{if(event.id===44)resolve(JSON.parse(JSON.stringify(event.result)));});
    host.handleMessage({id:44,type:'provideCompletionItems',params:{uri,position,languageId:'typescript',triggerKind:1,triggerCharacter:'.'}});
  });
  a.deepEqual(contextSeen,[{triggerKind:1,triggerCharacter:'.'}]);
  a.equal(list.isIncomplete,true);a.equal(list.items.length,1);
  const src=fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts','utf8');
  const ranges=src.slice(src.indexOf('function toVscRange('),src.indexOf('function isSyncedModelScheme('));
  const methods=src.slice(src.indexOf('private _normalizeCompletionItems('),src.indexOf('private _convertLocation('));
  const code=new Bun.Transpiler({loader:'ts'}).transformSync(ranges+'\nclass Bridge {'+methods+'}');
  const client=new Function('CompletionItemInsertTextRule','URI',code+'return new Bridge();')({KeepWhitespace:1},(await import('./src/vs/base/common/uri.ts')).URI);
  const [actual]=client._normalizeCompletionItems(list.items);
  a.deepEqual(actual.label,label);
  a.equal(actual.detail,'detail');a.deepEqual(actual.tags,[1]);
  a.equal(actual.documentation.value,doc.value);a.equal(actual.documentation.baseUri.path,doc.baseUri.path);
  a.equal(actual.insertText,'lpha');a.equal(actual.range.startColumn,2);
  a.equal(actual.additionalTextEdits[0].text,'import ');
  a.deepEqual(actual.command,{id:'fixture.act',title:'Act',arguments:[1],tooltip:'hint'});
  a.equal(actual.insertTextRules,1);a.equal(actual.preselect,true);
  a.equal(actual.sortText,'aa');a.equal(actual.filterText,'al');a.deepEqual(actual.commitCharacters,[';']);
}));

apiCase(['ThemeColor.id','ThemeIcon.File','ThemeIcon.Folder','ThemeIcon.id','ThemeIcon.color',
  'WorkspaceEditEntryMetadata.description','WorkspaceEditEntryMetadata.iconPath','WorkspaceEditMetadata.isRefactoring',
  'FormattingOptions.insertSpaces','FormattingOptions.[index]'],
'workspace edit metadata survives transport and selected formatter receives extra options', () => probe(async () => {
  a.equal(v.ThemeIcon.File.id,'file');a.equal(v.ThemeIcon.Folder.id,'folder');
  const iconPath=new v.ThemeIcon('code',new v.ThemeColor('editor.foreground'));
  a.equal(iconPath.color.id,'editor.foreground');
  const uri=v.Uri.file(root+'/x.ts'),edit=new v.WorkspaceEdit();
  send('documentOpened',{uri:uri.toString(),languageId:'typescript',version:1,text:'a'});
  const metadata={label:'Edit',description:'rename local',iconPath,needsConfirmation:true};
  edit.insert(uri,new v.Position(0,0),'let ',metadata);
  let msg;
  host.on('event',e=>{if(e.type==='applyEdit'){msg=JSON.parse(JSON.stringify(e));send('messageResponse',{requestId:e.requestId,value:true});}});
  a.equal(await v.workspace.applyEdit(edit,{isRefactoring:true}),true);
  a.equal(msg.edits[0].metadata.description,'rename local');
  a.deepEqual(msg.edits[0].metadata.iconPath,{id:'code',color:{id:'editor.foreground'}});
  a.equal(msg.isRefactoring,true);
  let received;
  v.languages.registerDocumentFormattingEditProvider('typescript',{provideDocumentFormattingEdits(_d,opts){received=opts;return [];}});
  const [{providerId}]=send('getProviderCapabilities').result.formatting;
  const options={tabSize:3,insertSpaces:false,trimTrailingWhitespace:true,style:'custom'};
  await new Promise(resolve=>{
    host.on('event',e=>{if(e.id===17)resolve()});
    const r=host.handleMessage({id:17,type:'provideFormatting',params:{uri:uri.toString(),languageId:'typescript',options,providerId}});
    if(r)resolve(r);
  });
  a.deepEqual(received,options);
}));

apiCase(['TabInputTextDiff.original','TabInputTextDiff.modified','TabInputCustom.uri','TabInputCustom.viewType','TabInputWebview.viewType'],
  'tab updates distinguish both sides of a diff and independent custom and webview inputs', () => probe(()=>{
  const tabs=[{kind:'textDiff',original:'file:///a',modified:'file:///b'},{kind:'custom',viewType:'fixture',uri:'file:///c'},{kind:'webview',viewType:'view'}];
  send('tabGroupsChanged',{windowId:'one',focused:true,active:true,groups:[{id:1,isActive:true,viewColumn:1,tabs:tabs.map((input,id)=>({id,input}))}]});
  const [diff,custom,webview]=v.window.tabGroups.activeTabGroup.tabs.map(tab=>tab.input);
  a.equal(diff.original.path,'/a');a.equal(diff.modified.path,'/b');a.equal(custom.uri.path,'/c');
  a.equal(custom.viewType,'fixture');a.equal(webview.viewType,'view');
}));

apiCase(['LanguageModelToolCallPart.callId','LanguageModelToolCallPart.name','LanguageModelToolCallPart.input',
  'LanguageModelToolResultPart.callId','LanguageModelToolResultPart.content','LanguageModelPromptTsxPart.value',
  'LanguageModelToolInvocationOptions.toolInvocationToken','LanguageModelToolInvocationOptions.input',
  'LanguageModelToolInformation.name','LanguageModelToolInformation.description','LanguageModelToolInformation.inputSchema',
  'LanguageModelToolInformation.tags','LanguageModelToolInvocationPrepareOptions.input',
  'LanguageModelToolConfirmationMessages.title','LanguageModelToolConfirmationMessages.message','PreparedToolInvocation.invocationMessage',
  'PreparedToolInvocation.confirmationMessages'],
'tool invocation publishes progress after approval, preserving call and opaque token identity', () => probe(async ()=>{
  const owner='test.example',name='fixture.echo',schema={type:'object',required:['text']};
  host._extensions.set(owner,{manifest:{contributes:{languageModelTools:[{name,modelDescription:'echo',inputSchema:schema,tags:['test']}]}}});
  const info=v.lm.tools.find(t=>t.name===name);
  a.deepEqual(info,{name,description:'echo',inputSchema:schema,tags:['test']});
  const events=[];
  host.on('event',e=>{
    events.push(e);
    if(e.kind==='toolRequest')void host._workbench.handle({op:'modelResponse',id:e.id,value:true});
  });
  const call=new v.LanguageModelToolCallPart('call',name,{text:'input'}), marker={};
  await host._activationContext.run({id:owner},async()=>{
    let prepared;
    v.lm.registerTool(name,{
      prepareInvocation({input}){prepared=input;return {invocationMessage:new v.MarkdownString('Testing echo'),
        confirmationMessages:{title:'Allow?',message:new v.MarkdownString('Run one call')}};},
      invoke(options){
        a.equal(options.toolInvocationToken,marker);
        a.deepEqual(options.input,{text:'input'});
        return new v.LanguageModelToolResult([new v.LanguageModelPromptTsxPart(options.input)]);
      }
    });
    const outcome=await v.lm.invokeTool(call.name,{input:call.input,toolInvocationToken:marker});
    const part=new v.LanguageModelToolResultPart(call.callId,outcome.content);
    a.equal(part.callId,'call');a.deepEqual(part.content[0].value,{text:'input'});a.deepEqual(prepared,call.input);
  });
  a.equal(events.find(e=>e.kind==='toolRequest').detail,'Allow?\nRun one call');
  a.ok(events.some(e=>JSON.stringify(e).includes('Testing echo')));
}));

apiCase(['TelemetryLoggerOptions.ignoreBuiltInCommonProperties','TelemetryLoggerOptions.ignoreUnhandledErrors',
  'TelemetryLoggerOptions.additionalCommonProperties','TelemetryLogger.onDidChangeEnableStates','env.onDidChangeTelemetryEnabled'],
'telemetry stays disabled under all logger options and never fires an enable notification', () => probe(()=>{
  const events=[];
  const listener=v.env.onDidChangeTelemetryEnabled(e=>events.push(e));
  for(const value of [true,false]){
    const log=v.env.createTelemetryLogger({sendEventData:e=>events.push(e),sendErrorData:e=>events.push(e)}, {
      ignoreBuiltInCommonProperties:value,ignoreUnhandledErrors:value,additionalCommonProperties:{id:'local'}
    });
    const sub=log.onDidChangeEnableStates(e=>events.push(e));
    log.logUsage('test');log.logError(Error('test'));a.equal(log.isUsageEnabled,false);
    log.dispose();sub.dispose();
  }
  listener.dispose();a.deepEqual(events,[]);
}));

const constructors = names => names.split(/\s+/).map(name => name + '.constructor');

apiCase(constructors('ThemeColor ThemeIcon CancellationError Disposable CustomExecution'),
  'Theme tokens, cancellation identity, one-shot cleanup and custom task callback survive construction', () => probe(async () => {
    const icon = new v.ThemeIcon('check', new v.ThemeColor('testing.iconPassed'));
    a.equal(icon.id, 'check');
    a.equal(icon.color.id, 'testing.iconPassed');
    const cancelled = new v.CancellationError();
    a.ok(cancelled instanceof Error);
    a.equal(cancelled.name, 'Canceled');
    let disposed = 0;
    const disposable = new v.Disposable(() => disposed++);
    disposable.dispose();
    disposable.dispose();
    a.equal(disposed, 1);
    const terminal = { open() {}, close() {}, onDidWrite: new v.EventEmitter().event };
    const task = new v.CustomExecution(async definition => {
      a.equal(definition.type, 'custom');
      return terminal;
    });
    a.equal(await task.callback({ type: 'custom' }), terminal);
  }));

apiCase(constructors('CodeLens EvaluatableExpression InlineValueText InlineValueVariableLookup InlineValueEvaluatableExpression DocumentHighlight ParameterInformation SignatureInformation CompletionItem CompletionList InlineCompletionList InlineCompletionItem InlayHint FoldingRange CallHierarchyItem TypeHierarchyItem LinkedEditingRanges'),
  'Language constructors preserve offsets, optional arguments, commands and hierarchy selections', () => probe(() => {
    const uri = v.Uri.file('/test.ts'), range = new v.Range(0, 0, 3, 1), name = new v.Range(0, 0, 0, 3);
    const command = { title: 'Show', command: 'demo.show' };
    a.equal(new v.CodeLens(range).isResolved, false);
    a.equal(new v.CodeLens(range, command).command, command);
    a.equal(new v.EvaluatableExpression(name, 'foo').expression, 'foo');
    a.equal(new v.InlineValueText(range, 'foo').text, 'foo');
    a.equal(new v.InlineValueVariableLookup(name, 'foo', false).caseSensitiveLookup, false);
    a.equal(new v.InlineValueEvaluatableExpression(name).range, name);
    a.equal(new v.DocumentHighlight(name, v.DocumentHighlightKind.Write).kind, v.DocumentHighlightKind.Write);
    const signature = new v.SignatureInformation('f(arg)', 'demo');
    a.deepEqual(signature.parameters, []);
    signature.parameters.push(new v.ParameterInformation([2, 5], 'argument'));
    a.equal(signature.label.slice(...signature.parameters[0].label), 'arg');
    const options = new v.CompletionList([new v.CompletionItem('foo', v.CompletionItemKind.Function)], true);
    a.equal(options.isIncomplete, true);
    a.equal(options.items[0].kind, v.CompletionItemKind.Function);
    const inline = new v.InlineCompletionList([new v.InlineCompletionItem('foo', name, command)]);
    a.equal(inline.items[0].range, name);
    a.equal(inline.items[0].command, command);
    a.equal(new v.InlayHint(name.end, 'Number', v.InlayHintKind.Type).position, name.end);
    a.equal(new v.FoldingRange(0, 3, v.FoldingRangeKind.Region).kind, v.FoldingRangeKind.Region);
    for (const Item of [v.CallHierarchyItem, v.TypeHierarchyItem]) {
      const item = new Item(v.SymbolKind.Class, 'Foo', 'detail', uri, range, name);
      a.equal(item.uri, uri);
      a.equal(item.range, range);
      a.equal(item.selectionRange, name);
    }
    const linked = new v.LinkedEditingRanges([name, range], /foo/);
    a.equal(linked.ranges[1], range);
    a.ok(linked.wordPattern.test('foo'));
  }));

apiCase(constructors('TabInputText TabInputTextDiff TabInputCustom TabInputWebview TabInputNotebook TabInputNotebookDiff TabInputTerminal'),
  'Tab inputs distinguish resources from view types, terminal tabs and diff sides', () => probe(() => {
    const left = v.Uri.file('/a'), right = v.Uri.file('/b');
    a.equal(new v.TabInputText(left).uri, left);
    a.equal(new v.TabInputCustom(left, 'sample.custom').viewType, 'sample.custom');
    a.equal(new v.TabInputWebview('sample.web').viewType, 'sample.web');
    a.equal(new v.TabInputNotebook(left, 'book').notebookType, 'book');
    const diff = new v.TabInputNotebookDiff(left, right, 'book');
    a.equal(diff.notebookType, 'book');
    for (const tab of [diff, new v.TabInputTextDiff(left, right)]) {
      a.equal(tab.original, left);
      a.equal(tab.modified, right);
    }
    const terminal = new v.TabInputTerminal();
    a.ok(terminal instanceof v.TabInputTerminal);
    a.ok(!(terminal instanceof v.TabInputText));
  }));

apiCase(constructors('ChatResponseMarkdownPart ChatResponseFileTreePart ChatResponseAnchorPart ChatResponseProgressPart ChatResponseReferencePart ChatResponseCommandButtonPart LanguageModelChatMessage LanguageModelToolCallPart LanguageModelToolResultPart LanguageModelTextPart LanguageModelPromptTsxPart'),
  'Chat constructors wrap text and preserve structured parts, reference icons and matching tool IDs', () => probe(() => {
    const uri = v.Uri.file('/demo'), icon = new v.ThemeIcon('file');
    const markdown = new v.ChatResponseMarkdownPart('**answer**');
    a.ok(markdown.value instanceof v.MarkdownString);
    a.equal(markdown.value.value, '**answer**');
    const tree = new v.ChatResponseFileTreePart([{ name: 'main.ts' }], uri);
    a.equal(tree.baseUri, uri);
    a.equal(tree.value[0].name, 'main.ts');
    a.equal(new v.ChatResponseAnchorPart(uri, 'Jump').title, 'Jump');
    a.equal(new v.ChatResponseProgressPart('Writing').value, 'Writing');
    a.equal(new v.ChatResponseReferencePart(uri, icon).iconPath, icon);
    a.equal(new v.ChatResponseCommandButtonPart({ title: 'Go', command: 'demo.go' }).value.command, 'demo.go');
    const message = new v.LanguageModelChatMessage(v.LanguageModelChatMessageRole.User, 'question', 'author');
    a.ok(message.content[0] instanceof v.LanguageModelTextPart);
    a.equal(message.content[0].value, 'question');
    const call = new v.LanguageModelToolCallPart('id', 'tool', { path: 'main.ts' });
    const result = new v.LanguageModelToolResultPart(call.callId,
      [new v.LanguageModelTextPart('ok'), new v.LanguageModelPromptTsxPart(call.input)]);
    a.equal(result.callId, 'id');
    a.equal(result.content[0].value, 'ok');
    a.equal(result.content[1].value.path, 'main.ts');
  }));
