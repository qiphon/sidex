import { expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

function fixture() {
  const host = new EventEmitter();
  host._extensions = new Map();
  const events = [];
  host.on('event', msg => events.push(JSON.parse(JSON.stringify(msg))));
  class Emitter {
    listeners = new Set();
    event = fn => {
      this.listeners.add(fn);
      return { dispose: () => this.listeners.delete(fn) };
    };
    fire(v) {
      for (const fn of this.listeners) fn(v);
    }
    dispose() {
      this.listeners.clear();
    }
  }
  const api = {
    scm: {},
    comments: {},
    CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
    notebooks: {},
    authentication: {},
    lm: {},
    EventEmitter: Emitter,
    LanguageModelTextPart: class {
      constructor(value) {
        this.value = value;
      }
    },
    CancellationTokenSource: class {
      token = { isCancellationRequested: false };
      cancel() {
        this.token.isCancellationRequested = true;
      }
      dispose() {}
    }
  };
  const rpc = require('../../src-tauri/extension-host/workbench-providers.cjs').install(api, host);
  return { api, events, rpc, host };
}
test('third party SCM and review thread updates reach the workbench; disposal clears snapshots', async () => {
  const { api, events, rpc } = fixture();
  const sc = api.scm.createSourceControl('demo', 'Demo', 'file:///demo');
  const group = sc.createResourceGroup('changes', 'Changes');
  group.resourceStates = [{ resourceUri: 'file:///demo/test.ts' }];
  const controller = api.comments.createCommentController('demo', 'Review');
  const thread = controller.createCommentThread('file:///demo/test.ts', { start: { line: 4 } }, [
    { body: { value: 'review this' }, author: { name: 'a' } }
  ]);
  await Promise.resolve();
  expect(events.at(-1).type).toBe('workbenchProvider');
  const scm = rpc.snapshot().find(x => x.kind === 'scm');
  expect(scm.groups[0].items[0].uri).toBe('file:///demo/test.ts');
  await rpc.handle({ op: 'input', key: scm.key, value: 'ready' });
  expect(sc.inputBox.value).toBe('ready');
  expect(thread.collapsibleState).toBe(api.CommentThreadCollapsibleState.Collapsed);
  expect(JSON.stringify(rpc.snapshot())).toContain('review this');
  thread.dispose();
  controller.dispose();
  sc.dispose();
  expect(rpc.snapshot()).toEqual([]);
});
test('authentication provider sessions queried on demand, never in registration snapshots', async () => {
  const { api, rpc, events } = fixture();
  const reg = api.authentication.registerAuthenticationProvider('login', 'Example', {
    getSessions: async () => [{ accessToken: 'sensitive', id: '1', account: { id: 'a', label: 'x' } }]
  });
  const { key } = rpc.snapshot()[0];
  expect((await rpc.handle({ key, op: 'sessions' }))[0].accessToken).toBe('sensitive');
  expect(JSON.stringify(events)).not.toContain('sensitive');
  reg.dispose();
  await expect(rpc.handle({ key, op: 'sessions' })).rejects.toThrow();
});
test('kernel execution updates outputs and streams items, interrupt cancels and controller can be disposed', async () => {
  const { api, rpc } = fixture();
  const ctrl = api.notebooks.createNotebookController('a', 'jupyter-notebook', 'Demo');
  const cell = { outputs: [], index: 0, notebook: { uri: 'file:///example.ipynb' } };
  const exec = ctrl.createNotebookCellExecution(cell);
  exec.executionOrder = 2;
  exec.start(5);
  const output = { items: [{ mime: 'text/plain', data: new Uint8Array([65]) }] };
  await exec.replaceOutput(output);
  await exec.appendOutputItems([{ mime: 'text/plain', data: new Uint8Array([66]) }], output);
  expect(cell.outputs[0].items).toHaveLength(2);
  await exec.clearOutput();
  expect(cell.outputs).toEqual([]);
  await rpc.handle({ key: rpc.snapshot()[0].key, op: 'interrupt', uri: 'file:///example.ipynb' });
  expect(exec.token.isCancellationRequested).toBe(true);
  ctrl.dispose();
  expect(rpc.snapshot()).toEqual([]);
});
test('extensions get filtered models and iterable chat responses via workbench without secrets', async () => {
  const { api, rpc, host } = fixture();
  host.on('event', event => {
    if (event.kind === 'modelRequest')
      rpc.handle({
        op: 'modelResponse',
        id: event.id,
        value: event.messages ? 'hi' : [{ id: 'vendor/test', provider: 'vendor', name: 'Test' }]
      });
  });
  expect(await api.lm.selectChatModels({ vendor: 'other' })).toEqual([]);
  const [model] = await api.lm.selectChatModels({ vendor: 'vendor' });
  const result = await model.sendRequest([{ role: 1, content: [{ value: 'hello' }] }]);
  expect(await Array.fromAsync(result.text)).toEqual(['hi']);
  expect((await Array.fromAsync(result.stream))[0].value).toBe('hi');
});
test('real worker and frontend dispatch the same provider protocol and notebook editor', () => {
  expect(readFileSync('src-tauri/extension-host/host.cjs', 'utf8')).toContain('workbench-providers.cjs');
  expect(
    readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8')
  ).toContain("case 'workbenchProvider'");
  expect(readFileSync('src/vs/workbench/workbench.common.main.ts', 'utf8')).toContain('notebook.contribution.js');
});
test('untrusted extensions cannot silently obtain another authentication provider token', async () => {
  const { api, host, events, rpc } = fixture();
  let caller = 'auth.extension';
  host._activationContext = { getStore: () => ({ id: caller }) };
  const reg = api.authentication.registerAuthenticationProvider('account', 'Account', {
    getSessions: async () => [{ accessToken: 'secret', id: 'session', account: { id: 'a', label: 'user' } }]
  });
  expect((await api.authentication.getSession('account', [])).accessToken).toBe('secret');
  caller = 'client.extension';
  expect(await api.authentication.getSession('account', [], { silent: true })).toBeUndefined();
  host.on('event', event => {
    if (event.kind === 'authRequest') rpc.handle({ op: 'modelResponse', id: event.id, value: false });
  });
  expect(await api.authentication.getSession('account', ['profile'])).toBeUndefined();
  expect(events.some(e => e.kind === 'authRequest' && e.caller === caller)).toBe(true);
  expect(JSON.stringify(events)).not.toContain('secret');
  reg.dispose();
});
test('model permission identifies the extension making the call, even on a cached model', async () => {
  const { api, host, rpc, events } = fixture();
  let caller = 'first';
  host._activationContext = { getStore: () => ({ id: caller }) };
  host.on('event', e => rpc.handle({ op: 'modelResponse', id: e.id, value: e.messages ? 'ok' : [{ id: 'test' }] }));
  await api.lm.selectChatModels();
  caller = 'second';
  await api.lm.languageModels[0].sendRequest([]);
  expect(events.at(-1).caller).toBe('second');
});
test('a kernel throwing or ignoring interrupt cannot block the next execution', async () => {
  const { api, host, rpc } = fixture();
  const uri = 'file:///demo.ipynb';
  const notebook = { uri, cellAt: () => cell };
  const cell = { kind: 2, notebook, index: 0, outputs: [] };
  host._openWorkbenchNotebook = async () => notebook;
  const ctrl = api.notebooks.createNotebookController('kernel', 'jupyter-notebook', 'Demo');
  const key = rpc.snapshot()[0].key;
  const run = () => rpc.handle({ key, op: 'run', uri, index: 0 });
  ctrl.executeHandler = () => {
    ctrl.createNotebookCellExecution(cell);
    throw Error('test failure');
  };
  await expect(run()).rejects.toThrow('test failure');
  ctrl.executeHandler = () => ctrl.createNotebookCellExecution(cell).end(true);
  expect((await run()).success).toBe(true);
  let started;
  const executing = new Promise(resolve => {
    started = resolve;
  });
  ctrl.executeHandler = () => {
    ctrl.createNotebookCellExecution(cell);
    started();
    return new Promise(() => {});
  };
  const result = run().catch(e => e.message);
  await executing;
  await rpc.handle({ key, op: 'interrupt', uri });
  expect(await Promise.race([result, Bun.sleep(500).then(() => 'timeout')])).toMatch(/interrupt/i);
  ctrl.executeHandler = () => ctrl.createNotebookCellExecution(cell).end(true);
  expect((await run()).success).toBe(true);
  ctrl.dispose();
});
test('typing an SCM message does not rebroadcast the entire file tree on every keystroke', async () => {
  const { api, rpc, events } = fixture();
  const sc = api.scm.createSourceControl('demo', 'Demo', 'file:///example');
  sc.createResourceGroup('changes', 'Changes').resourceStates = [{ resourceUri: 'file:///example/large.ts' }];
  await Promise.resolve();
  const seen = [];
  sc.onInputBoxValueChange(v => seen.push(v));
  const key = events[0].key;
  events.length = 0;
  await rpc.handle({ op: 'input', key, value: 'W' });
  await rpc.handle({ op: 'input', key, value: 'WI' });
  expect(seen).toEqual(['W', 'WI']);
  expect(events.some(e => e.groups)).toBe(false);
  expect(rpc.snapshot()[0].input.value).toBe('WI');
  sc.inputBox.value = 'replacement';
  await Promise.resolve();
  expect(events.at(-1).input.value).toBe('replacement');
});
