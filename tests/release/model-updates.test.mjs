import test from 'node:test';
import assert from 'node:assert/strict';

const day = 24 * 60 * 60 * 1000;
const api = () => import('../../src/vs/workbench/contrib/sidexChat/browser/modelUpdates.ts');

function fixture() {
  const values = new Map();
  const storage = { getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,v) };
  const active = {id:'a', label:'A', configured:true, enabled:true, baseUrl:'https://example.invalid/private-endpoint'};
  const providers = [active, {...active, id:'off',enabled:false}, {...active,id:'unconfigured',configured:false},
    {...active,id:'unused',keyless:true}];
  const calls = [];
  const settings = { 'sidex.models.custom':[ {id:'a/disabled'} ], 'sidex.models.enabled':['a/enabled'] };
  const catalogs = { a:['a/old'] };
  const invoke = async (cmd,args) => {
    if (cmd === 'providers_status') return providers;
    if (cmd === 'accounts_list') return [];
    if (cmd === 'settings_get') return settings[args.section] ?? null;
    assert.equal(cmd,'providers_list_models');
    calls.push(args.provider);
    const list = catalogs[args.provider];
    if (!list) throw Error('unavailable');
    return list.map(id => ({id,name:id}));
  };
  return {values,storage,providers,calls,catalogs,invoke};
}

test('selected provider checks persist a silent baseline and report only new, unregistered IDs after 24h', async () => {
  const {checkForNewModels,pendingModels,dismissModelUpdates} = await api();
  const {invoke,storage,calls,catalogs,values} = fixture();
  assert.equal(await checkForNewModels(invoke,storage,100), 100 + day);
  assert.deepEqual(calls,['a']);
  assert.deepEqual(pendingModels(storage),[]);
  catalogs.a = ['a/new','a/old','a/new','a/disabled','a/enabled'];
  await checkForNewModels(invoke,storage,day+99);
  assert.deepEqual(calls,['a']);
  await checkForNewModels(invoke,storage,day+100);
  assert.deepEqual(calls,['a','a']);
  assert.deepEqual(pendingModels(storage),[{provider:'a',label:'A',ids:['a/new']}]);
  assert.ok(![...values.values()].join('').includes('private-endpoint'));
  dismissModelUpdates(storage);
  await checkForNewModels(invoke,storage,day*2+100);
  assert.deepEqual(pendingModels(storage),[]);
});

test('failed and empty catalogs cannot erase history, and disabled providers stop showing notices', async () => {
  const {checkForNewModels,pendingModels} = await api();
  const {invoke,storage,providers,calls,catalogs} = fixture();
  providers.push({id:'b',label:'B',enabled:true,configured:true});
  catalogs.b = ['b/before'];
  await checkForNewModels(invoke,storage,100);
  delete catalogs.a;
  catalogs.b.push('b/new');
  await checkForNewModels(invoke,storage,day+100);
  assert.deepEqual(pendingModels(storage).map(p => p.ids),[['b/new']]);
  catalogs.a = [];
  await checkForNewModels(invoke,storage,2*day+100);
  providers[4].enabled = false;
  await checkForNewModels(invoke,storage,2*day+101);
  assert.deepEqual(pendingModels(storage),[]);
  catalogs.a = ['a/old','a/new'];
  await checkForNewModels(invoke,storage,3*day+100);
  assert.deepEqual(pendingModels(storage).map(p => p.ids),[['a/new']]);
  assert.equal(calls.filter(c=>c==='b').length,3);
});

test('an initially empty provider can publish its first model and dismissals survive a pending request', async () => {
  const {checkForNewModels,pendingModels,dismissModelUpdates} = await api();
  const {invoke,storage,catalogs} = fixture();
  catalogs.a = [];
  await checkForNewModels(invoke,storage,100);
  catalogs.a.push('a/first');
  await checkForNewModels(invoke,storage,day+100);
  assert.deepEqual(pendingModels(storage).map(p => p.ids),[['a/first']]);
  const delayed = async (cmd,args) => {
    if (cmd === 'providers_list_models') dismissModelUpdates(storage);
    return invoke(cmd,args);
  };
  catalogs.a.push('a/second');
  await checkForNewModels(delayed,storage,day*2+100);
  assert.deepEqual(pendingModels(storage).map(p => p.ids),[['a/second']]);
});

test('switching a custom provider endpoint creates a separate baseline without storing URLs', async () => {
  const {checkForNewModels,pendingModels} = await api();
  const {invoke,storage,catalogs,providers,values,calls} = fixture();
  await checkForNewModels(invoke,storage,100);
  providers[0].baseUrl = 'https://second.invalid/private-token';
  catalogs.a = ['a/another'];
  await checkForNewModels(invoke,storage,200);
  assert.deepEqual(calls,['a','a']);
  assert.deepEqual(pendingModels(storage),[]);
  assert.ok(![...values.values()].join('').includes('private-token'));
  catalogs.a.push('a/added');
  await checkForNewModels(invoke,storage,day+200);
  assert.deepEqual(pendingModels(storage).map(p => p.ids),[['a/added']]);
});

test('a locked provider keeps its catalog without a background authorization or a new daily delay', async () => {
  const {checkForNewModels, pendingModels} = await api();
  const {invoke,storage,providers,calls,catalogs} = fixture();
  await checkForNewModels(invoke,storage,100);
  providers[0].requiresUnlock = true;
  catalogs.a.push('a/new');
  const next = await checkForNewModels(invoke,storage,day+100);
  assert.ok(next > day+100);
  assert.deepEqual(calls,['a']);
  providers[0].requiresUnlock = false;
  await checkForNewModels(invoke,storage,day+101);
  assert.deepEqual(calls,['a','a']);
  assert.deepEqual(pendingModels(storage).map(p => p.ids),[['a/new']]);
});
