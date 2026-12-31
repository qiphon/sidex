import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
import { readModelPreferences } from '../../src/vs/workbench/contrib/sidexChat/browser/modelPreferences.ts';

const source = fs.readFileSync('src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts','utf8');

function extractServerInfoMethod(input) {
  const normalized=input.replace(/\r\n?/g,'\n');
  const start=normalized.indexOf('private _doFetchServerInfo(');
  const end=normalized.indexOf('\n}\n\nexport function contextWindowForModel',start);
  assert.ok(start >= 0 && end > start,'expected to find the complete _doFetchServerInfo method');
  return normalized.slice(start,end);
}

test('chat model test harness extracts the service method from Windows CRLF sources',()=>{
  const windowsSource=source.replace(/\r?\n/g,'\r\n');
  const method=extractServerInfoMethod(windowsSource);
  assert.ok(method.includes('private _doFetchServerInfo('));
  assert.ok(!method.includes('export function contextWindowForModel'));
});

function harness(models, fetchModels = async()=>({ok:true,json:async()=>models}), settings) {
  const method=extractServerInfoMethod(source);
  const code=ts.transpileModule(`class SidexChatService { static DEFAULT_MODEL='anthropic/old'; static MODEL_STORAGE_KEY='model'; ${method} }`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const storage={getItem:()=> 'anthropic/old',setItem:()=>{}};
  const desktop = settings ? { __TAURI_INTERNALS__: { invoke: async (_, {section}) => settings[section] ?? null } } : {};
  const Chat=new Function('readModelPreferences','fetch','localStorage','contextWindowForModel','globalThis',`${code}; return SidexChatService;`)(readModelPreferences,fetchModels,storage,()=>128000,desktop);
  const chat=new Chat(); chat._serverUrl='ws://127.0.0.1:7433'; chat._serverModel='anthropic/old'; chat._availableModels=[]; chat._modelRequestGeneration=0;
  let publish;
  const notified=new Promise(resolve=>publish=resolve);
  chat._onDidChangeModels={fire:items=>publish({items,selected:chat._serverModel})};
  return {chat,notified};
}

test('Disable All clears live and custom chat models, and re-enabling only restores the selected model', async () => {
  const settings = { 'sidex.models.custom': [{ id: 'custom/test', name: 'Custom' }] };
  const {chat} = harness([{id:'openrouter/live',name:'Live',provider:'openrouter'}], undefined, settings);
  await chat._doFetchServerInfo();
  assert.deepEqual(chat._availableModels.map(m => m.id), ['openrouter/live', 'custom/test']);
  settings['sidex.models.enabled'] = [];
  await chat._doFetchServerInfo();
  assert.deepEqual(chat._availableModels, []);
  assert.equal(chat._serverModel, '');
  settings['sidex.models.enabled'] = JSON.stringify(['custom/test']);
  await chat._doFetchServerInfo();
  assert.deepEqual(chat._availableModels.map(m => m.id), ['custom/test']);
  assert.equal(chat._serverModel, 'custom/test');
});
test('model refresh selects a live model before notifying the chat UI',async()=>{
  const {chat,notified}=harness([{id:'openai/test-model',name:'Test',provider:'openai'}]);
  chat._doFetchServerInfo();
  const state=await notified;
  assert.equal(state.selected,'openai/test-model');
  assert.equal(state.items[0].id,state.selected);
});
test('an empty live catalog clears stale selection rather than sending to an old provider',async()=>{
  const {chat,notified}=harness([]); chat._doFetchServerInfo();
  const result=await notified;
  assert.equal(result.selected,'');
});

test('live server model endpoint never advertises the static pricing catalog after discovery fails',()=>{
  const handler=fs.readFileSync('sidexai/sidex-server/internal/api/handler.go','utf8');
  const reachable=handler.slice(handler.indexOf('func reachableModels()'),handler.indexOf('func (h *Handler) ListTools('));
  assert.match(reachable,/ai\.ListRemoteModels/);
  assert.doesNotMatch(reachable,/cost\.ListModels\(/);
});

test('model settings imports the dropdown factory used when choosing a provider',()=>{
  const settings=fs.readFileSync('src/vs/workbench/contrib/sidexChat/browser/settings/sections/modelsSection.ts','utf8');
  assert.match(settings,/import\s+\{[^}]*\bcreateCustomDropdown\b[^}]*\}\s+from\s+['"]\.\.\/sidexSettingsStyles\.js['"]/);
});

test('account model import does not report hardcoded models as discovered',()=>{
  const settings=fs.readFileSync('src/vs/workbench/contrib/sidexChat/browser/settings/sections/modelsSection.ts','utf8');
  assert.equal(settings.includes('FALLBACK_ACCOUNT_MODELS'),false);
});

test('late model response from the old server cannot overwrite the refreshed model',async()=>{
  const requests=[];
  const {chat}=harness([],()=>new Promise(resolve=>requests.push(resolve)));
  const first=chat._doFetchServerInfo();
  const second=chat._doFetchServerInfo();
  requests[1]({ok:true,json:async()=>[{id:'openai/new',name:'New',provider:'openai'}]});
  await second;
  requests[0]({ok:true,json:async()=>[{id:'anthropic/old',name:'Old',provider:'anthropic'}]});
  await first;
  assert.equal(chat._serverModel,'openai/new');
});

test('chat view initially adopts already-fetched available models and clears stale labels',()=>{
  const view=fs.readFileSync('src/vs/workbench/contrib/sidexChat/browser/sidexChatView.ts','utf8');
  assert.ok(view.includes('this._input.setAvailableModels(this.chatService.availableModels)'));
  assert.ok(view.includes('this.chatService.availableModels.some(m => m.id === this.chatService.serverModel)'));
});

test('chat model footer also updates the active dropdown option when selection changes',()=>{
  const input=fs.readFileSync('src/vs/workbench/contrib/sidexChat/browser/components/input/chatInput.ts','utf8');
  const setter=input.slice(input.indexOf('\n\tsetModel(model:'),input.indexOf('\n\tgetModel()'));
  assert.match(setter,/classList\.toggle\('active'/);
  assert.match(setter,/No model available/);
});

test('new chats prefer the saved enabled default over a stale picker, and keep manual choices while active', async () => {
  const models = ['openai/a','openai/b','openai/c'].map(id => ({id, name:id, provider:'openai'}));
  const settings = { 'sidex.models.enabled':['openai/b','openai/a'], 'sidex.general.defaultModel':'"openai/a"' };
  const {chat} = harness(models, undefined, settings);
  chat._serverModel = 'openai/b';
  await chat._doFetchServerInfo();
  assert.equal(chat._serverModel, 'openai/a');
  chat._messages = [{role:'user'}];
  chat._serverModel = 'openai/b';
  await chat._doFetchServerInfo();
  assert.equal(chat._serverModel, 'openai/b');
  settings['sidex.models.enabled'] = ['openai/a'];
  await chat._doFetchServerInfo();
  assert.equal(chat._serverModel, 'openai/a');
});

test('unavailable or disabled defaults fall back in enabled order and read legacy general preferences', async () => {
  const models = ['p/a','p/b','p/disabled'].map(id => ({id, name:id, provider:'p'}));
  const settings = { 'sidex.models.enabled':['p/missing','p/b','p/a'], 'sidex.general.defaultModel':'p/disabled' };
  const {chat} = harness(models, undefined, settings);
  await chat._doFetchServerInfo();
  assert.equal(chat._serverModel, 'p/b');
  delete settings['sidex.general.defaultModel'];
  settings['sidex.general'] = {defaultModel:'p/a'};
  await chat._doFetchServerInfo();
  assert.equal(chat._serverModel, 'p/a');
});

test('native model recovery asks only enabled, unlocked saved providers and intersects live IDs with user choices', async () => {
  const { readEnabledProviderModels } = await import('../../src/vs/workbench/contrib/sidexChat/browser/modelPreferences.ts');
  const requested = [];
  const invoke = async (cmd, args) => {
    if (cmd === 'providers_status') {
      const active = {source:'settings',enabled:true,configured:true,requiresUnlock:false};
      return [
        {...active,id:'openai'}, {...active,id:'locked',requiresUnlock:true},
        {...active,id:'off',enabled:false}, {...active,id:'missing',configured:false},
        {...active,id:'unrelated'}, {...active,id:'other',source:'env'}
      ];
    }
    assert.equal(cmd, 'providers_list_models');
    requested.push(args.provider);
    return [{id:'openai/active', name:'Active'}, {id:'openai/disabled'}, {id:'off/model'}];
  };
  const selection = ['openai/active','openai/stale','locked/model','off/model','missing/model','other/model'];
  assert.deepEqual(await readEnabledProviderModels(invoke, selection), [{id:'openai/active',name:'Active',provider:'openai'}]);
  assert.deepEqual(requested, ['openai']);
  assert.deepEqual(await readEnabledProviderModels(async () => { throw new Error('unavailable'); }, selection), []);
  assert.deepEqual(await readEnabledProviderModels(invoke, []), []);
  assert.deepEqual(requested, ['openai']);
});
