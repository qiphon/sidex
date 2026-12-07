import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';

const hostSource = () => fs.readFileSync('src-tauri/extension-host/host.cjs', 'utf8');
const editorSource = () => fs.readFileSync('src/vs/editor/contrib/gotoSymbol/browser/goToSymbol.ts', 'utf8');
const contributionSource = () => fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
const range = (line, end = line) => ({ start: { line, character: 2 }, end: { line: end, character: 5 } });

test('extension bridge preserves definition links, target selection and origin ranges', () => {
  const source = hostSource();
  const code = source.slice(source.indexOf('function serializeLocation('), source.indexOf('function serializeDocumentSymbol('));
  const serialize = new Function(`${code}; return serializeLocation;`)();
  const targetUri = { toString: () => 'file:///project/target.ts' };
  const link = {targetUri, targetRange:range(10,15), targetSelectionRange:range(11), originSelectionRange:range(2)};
  assert.deepEqual(serialize(link), {uri:'file:///project/target.ts', range:link.targetRange, targetSelectionRange:link.targetSelectionRange, originSelectionRange:link.originSelectionRange});
  assert.deepEqual(serialize({uri:targetUri,range:range(1)}), {uri:'file:///project/target.ts',range:range(1)});
  assert.equal(serialize({targetUri}), null);
});

test('extension host retains valid results across single locations, link arrays and rejected providers', async () => {
  const source=hostSource();
  const method=source.slice(source.indexOf('  _invokeProviders(kind,'),source.indexOf('  _matchSelector(selector, doc)'));
  const serializer=source.slice(source.indexOf('function serializeLocation('),source.indexOf('function serializeDocumentSymbol('));
  const Host=new Function('VscPosition','noopEvent',`${serializer}\nclass Host { ${method} }; return Host;`)(class { constructor(line,character){this.line=line;this.character=character;} },()=>{});
  const host=new Host();
  const uri='file:///project/source.ts';
  host._textDocuments=new Map([[uri,{}]]);
  host._makeDocumentProxy=()=>({}); host._matchSelector=()=>true;
  const loc={uri:'file:///a.ts',range:range(1)};
  const link={targetUri:'file:///b.ts',targetRange:range(2)};
  host._providers={definition:[
    {provider:{provideDefinition:()=>loc}},
    {provider:{provideDefinition:()=>Promise.reject(new Error('extension failed'))}},
    {provider:{provideDefinition:()=>[null,link,{uri:'file:///invalid.ts'}]}},
  ]};
  const message=await new Promise(resolve=>{host.emit=(_event,value)=>resolve(value);host._invokeProviders('definition',1,{uri,position:{line:0,character:0}});});
  assert.deepEqual(message,{id:1,result:[loc,{uri:'file:///b.ts',range:link.targetRange}]});
});

test('renderer handles both location formats and drops malformed entries without losing valid results', () => {
  const source = contributionSource();
  const methods = source.slice(source.indexOf('private _convertLocation('), source.indexOf('private _convertDocumentSymbol('));
  const mapper = source.slice(source.indexOf('function toVscRange('), source.indexOf('function isSyncedModelScheme('));
  const code=ts.transpileModule(`${mapper}\nclass Converter { ${methods} }`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const Converter = new Function('URI', `${code}; return Converter;`)({parse:s=>({scheme:'file',path:s})});
  const result = new Converter()._convertLocations([null, {uri:'',range:range(2)}, {uri:'file:///a.ts'}, {targetUri:'file:///b.ts',targetRange:range(10,12),targetSelectionRange:range(11),originSelectionRange:range(3)}, {uri:'file:///c.ts',range:range(4)}]);
  assert.equal(result.length,2);
  assert.equal(result[0].uri.path,'file:///b.ts');
  assert.equal(result[0].targetSelectionRange.startLineNumber,12);
  assert.equal(result[0].originSelectionRange.startLineNumber,4);
  assert.equal(result[1].range.startLineNumber,5);
});

function navigationHarness() {
  const source=editorSource();
  const code=ts.transpileModule(source.slice(source.indexOf('function shouldIncludeLocationLink('),source.indexOf('export function getDeclarationsAtPosition(')).replace(/export (async )?function getDefinitionsAtPosition/, '$1function getDefinitionsAtPosition'),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const getDefinitionsAtPosition=new Function('coalesce','matchesSomeScheme','Schemas','onUnexpectedExternalError','URI','Range',`${code}; return getDefinitionsAtPosition;`)(a=>a.filter(Boolean),()=>false,{},()=>{}, {isUri:u=>!!u?.scheme},{isIRange:r=>!!r?.startLineNumber});
  const model={uri:{scheme:'file'},getLanguageId:()=> 'typescriptreact'};
  const location={uri:{scheme:'file',path:'/project/definition.ts'},range:{startLineNumber:1,startColumn:1,endLineNumber:1,endColumn:5}};
  const token={isCancellationRequested:false};
  return {getDefinitionsAtPosition,model,location,token};
}

test('native TS definition returns immediately without waiting for a stalled extension provider', async () => {
  const {getDefinitionsAtPosition,model,location,token}=navigationHarness();
  let extensionCalls=0; let release;
  const slow=new Promise(resolve=>release=resolve);
  const providers=[{provideDefinition:()=>{extensionCalls++;return slow;}},{_sideXNativeDefinition:true,provideDefinition:()=>[location]}];
  const pending=getDefinitionsAtPosition({ordered:()=>providers},model,{},false,token);
  const result=await Promise.race([pending,new Promise(resolve=>setTimeout(()=>resolve('timeout'),80))]);
  release([]); await pending;
  assert.deepEqual(result,[location]); assert.equal(extensionCalls,0);
});

test('TS native empty/invalid results fall back, cancellation does not call extensions, other languages keep normal providers', async () => {
  const {getDefinitionsAtPosition,model,location,token}=navigationHarness();
  let extensionCalls=0;
  const extension={provideDefinition:()=>{extensionCalls++;return [location];}};
  const native={_sideXNativeDefinition:true,provideDefinition:()=>[{uri:null,range:null}]};
  const registry={ordered:()=>[extension,native]};
  assert.deepEqual(await getDefinitionsAtPosition(registry,model,{},false,token),[location]);
  assert.equal(extensionCalls,1);
  token.isCancellationRequested=true;
  assert.deepEqual(await getDefinitionsAtPosition(registry,model,{},false,token),[]);
  assert.equal(extensionCalls,1);
  token.isCancellationRequested=false;
  model.getLanguageId=()=> 'vue';
  native.provideDefinition=()=>[location];
  assert.equal((await getDefinitionsAtPosition(registry,model,{},false,token)).length,2);
});

test('type-definition and implementation navigation are registered for both backends', () => {
  const source=fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts','utf8');
  assert.match(source,/this\._registerTsNavigationProviders\(\);\s*if \(this\._nativeTsEnabled\)/);
  const guest=fs.readFileSync('extensions-rust/typescript-language-extension/src/lib.rs','utf8');
  assert.match(guest,/tsserver_request\("typeDefinition"/);
  assert.match(guest,/tsserver_request\("implementation"/);
});

test('initial workspace folders reach native navigation before startup registers providers', () => {
  const source = fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const startup = source.slice(source.indexOf('// Navigation must not wait'), source.indexOf('private async _hotLoadInstalledExtension'));
  assert.match(startup, /await this\._syncWasmWorkspaceFolders\(\)[\s\S]*?this\._registerWasmProviders\(\)[\s\S]*?await bootstrapExtensionPlatform\(\)/);
});

test('cancelled TypeScript definition requests are discarded before queued IPC', () => {
  const source = fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const provider = source.slice(source.indexOf('this.languageFeatures.definitionProvider.register(wasmLanguages'), source.indexOf('this.languageFeatures.referenceProvider.register(wasmLanguages'));
  assert.match(provider, /if \(_token\.isCancellationRequested \|\| model\.isDisposed\(\) \|\| version !== model\.getVersionId\(\)\) \{[\s\S]*?return null;[\s\S]*?await wasmProvideDefinitionAll\(/);
  assert.match(provider, /this\._tsDefinitionRequests\.queue\(provideDefinition\)/);
});

test('definition IPC can resolve native TypeScript before extension bootstrap', () => {
  const source = fs.readFileSync('src-tauri/src/commands/extension_wasm.rs', 'utf8');
  const command = source.slice(source.indexOf('pub async fn wasm_provide_definition_all('), source.indexOf('pub async fn wasm_provide_references_all('));
  assert.match(command, /if is_ts && all_locs\.is_empty\(\) && !typescript_component_loaded/);
  assert.match(command, /resolve_native_tsrs\(&app\)/);
  assert.match(command, /native_navigation\.definition\(/);
});
