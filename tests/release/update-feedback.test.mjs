import { RuntimeErrors } from '../../src/runtime-errors.ts';
import assert from "node:assert/strict";
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync('src/vs/workbench/services/update/browser/updateService.ts', 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true,
} });
const types = ['uninitialized', 'idle', 'disabled', 'checking for updates', 'available for download',
  'downloading', 'downloaded', 'updating', 'ready', 'overwriting', 'restarting'];
const StateType = Object.fromEntries(types.map(t => [t.replace(/(^| )\w/g, s => s.trim().toUpperCase()), t]));
function harness(check, missing = false, storage, channel, workbench = {}) {
  const handlers = new Map();
  const responses = [];
  const messages = [];
  const diagnostics = [];
  const runtimeErrors = new RuntimeErrors(data => diagnostics.push(data));
  let emit;
  const record = message => { messages.push(message); return { close() {} }; };
  const fake = {
    Severity: { Warning: 2 }, IWorkingCopyService() {}, IStorageService() {}, WillSaveStateReason: { SHUTDOWN: 1 },
    getVersion: async () => '2.0.0',
    Emitter: class { fire() {} }, INotificationService() {}, IConfigurationService() {}, registerSingleton() {}, InstantiationType: {},
    StateType, State: { Uninitialized: { type: 'uninitialized' }, Idle: () => ({ type: 'idle' }) }, UpdateType: {},
    listen: async (name, handler) => {
      handlers.set(name, handler);
      if (name === 'sidex://update/state-change') emit = state => handler({ payload: state });
    },
    invoke: async (cmd, args) => cmd === 'update_window_ready' ? responses.push(args) : cmd === 'update_state' ? { type: 'idle' } : check(emit, args)
  };
  const exports = {};
  new Function('exports', 'globalThis', 'require', outputText)(exports, { localStorage: storage, document: workbench.document }, id => {
    if (missing && id.startsWith('@tauri-apps')) { throw Error('missing'); }
    return id.endsWith("runtime-errors.js") ? { runtimeErrors } : fake;
  });
  const service = new exports.SidexUpdateService({ status: record, prompt: (_, message) => record(message), info: record, error: record, warn: record },
    { getValue: key => key === 'update.downloadChannel' ? channel : undefined }, workbench, workbench);
  const prepare = payload => handlers.get('sidex://update/prepare')({ payload });
  return { service, messages, diagnostics, prepare, responses };
}
for (const explicit of [false, true]) {
  test('check shows start and every result, explicit=' + explicit, async () => {
    for (const type of types) {
      const { service, messages } = harness(() => ({ type, update: { version: '2' }, notAvailable: true, canInstall: false }));
      await service.checkForUpdates(explicit);
      expect(messages[0]).toContain('正在检查');
      if (type !== 'checking for updates') { expect(messages.at(-1)).not.toBe(messages[0]); }
      if (type === 'idle') { expect(messages.at(-1)).toContain('没有可用更新'); }
    }
  });
  test('invalid responses, missing bridge and failures are visible, explicit=' + explicit, async () => {
    for (const value of [null, { type: 'unknown' }, { type: 'idle', error: 'offline' }, Error('offline'), 'missing']) {
      const { service, messages } = harness(() => { if (value instanceof Error) { throw value; } return value; }, value === 'missing');
      await service.checkForUpdates(explicit);
      expect(messages.at(-1)).toMatch(/失败|不可用|无法|异常/);
    }
  });
}
test('native progress and repeated checks remain visible without duplicate results', async () => {
  const { service, messages } = harness(emit => {
    emit({ type: 'downloading', downloadedBytes: 5, totalBytes: 10 });
    const result = { type: 'ready', update: { version: '2' } };
    emit(result);
    return result;
  });
  await service.checkForUpdates(true);
  await service.checkForUpdates(true);
  expect(messages.filter(m => m.includes('50%'))).toHaveLength(2);
  expect(messages.filter(m => m.includes('重启'))).toHaveLength(2);
});

test('restart applies the verified artifact before exiting', async () => {
  const source = await Bun.file('src-tauri/src/commands/updater.rs').text();
  const restart = source.slice(source.indexOf('fn update_quit_and_install'));
  assert.match(restart, /apply_update\(\)[\s\S]*?\?[\s\S]*?relaunch\([\s\S]*?app\.exit/);
});

test('restart resolves the installation before asking other windows to close and reuses it for relaunch', async () => {
  const native = await Bun.file('src-tauri/src/commands/updater.rs').text();
  const restart = native.slice(native.indexOf('fn update_quit_and_install'));
  assert.match(restart, /let install_root = manager\.install_root\(\).*?\?;.*?\.begin\(\).*?wait_for_windows/s);
  assert.match(restart, /wait_for_windows.*?apply_update\(\).*?relaunch\(install_root\)/s);
  assert.doesNotMatch(restart, /current_exe\(/);
});

test('failed installation leaves a visible reason', async () => {
  const { service, messages } = harness(() => { throw Error('invalid signature'); });
  await service.quitAndInstall();
  expect(messages.at(-1)).toContain('invalid signature');
});

test('next startup reports installed or unexpected version once', async () => {
  for (const expected of ['2.0.0', '2.0.1']) {
    const data = new Map();
    const storage = {
      setItem: (key, value) => data.set(key, value),
      getItem: key => data.get(key),
      removeItem: key => data.delete(key),
    };
    const first = harness(emit => {
      const ready = { type: 'ready', update: { version: expected } };
      emit(ready);
      return ready;
    }, false, storage);
    await first.service.checkForUpdates(true);
    await first.service.quitAndInstall();
    expect(data.size).toBe(1);
    const next = harness(() => {}, false, storage);
    await Bun.sleep(0);
    expect(next.messages.at(-1)).toContain(expected === '2.0.0' ? '已升级到' : '预期版本');
    expect(data.size).toBe(0);
  }
});

test('Actions menu checks once without changing the default Release channel', async () => {
  const requests = [];
  const { service, messages } = harness((_, args) => {
    requests.push(args);
    return { type: 'idle', notAvailable: true };
  });
  await service.checkForUpdates(true, 'actions');
  expect(messages[0]).toContain('Actions');
  await service.checkForUpdates(false);
  expect(requests).toEqual([{ explicit: true, channel: 'actions' }, { explicit: false, channel: 'release' }]);
});

test('automatic and manual checks respect the configured download channel', async () => {
  for (const channel of ['release', 'actions', 'unknown']) {
    const requests = [];
    const { service } = harness((_, args) => { requests.push(args.channel); return { type: 'idle' }; }, false, undefined, channel);
    await service.checkForUpdates(false);
    await service.checkForUpdates(true);
    expect(requests).toEqual(Array(2).fill(channel === 'actions' ? 'actions' : 'release'));
  }
});

test('native and workbench menus resolve to the same one-off Actions command', async () => {
  expect(await Bun.file('src-tauri/src/lib.rs').text()).toContain('"check_actions_updates"');
  expect(await Bun.file('src/main.ts').text()).toContain("check_actions_updates: 'sidex.update.checkActions'");
  expect(await Bun.file('src/vs/workbench/browser/parts/titlebar/titlebarPart.ts').text()).toContain("'sidex.update.checkActions'");
  const contribution = await Bun.file('src/vs/workbench/contrib/sidexUpdate/browser/sidexUpdate.contribution.ts').text();
  expect(contribution).toContain("id: 'sidex.update.checkActions'");
  expect(contribution).toContain("checkForUpdates(true, 'actions')");
  expect(contribution).toContain("'update.downloadChannel'");
});

test('explicit download from idle respects Actions and does not fall back to Release', async () => {
  const requests = [];
  const { service } = harness((_, args) => { requests.push(args); throw Error('offline'); }, false, undefined, 'actions');
  await Bun.sleep(0);
  await service.downloadUpdate(true);
  expect(requests).toEqual([{ explicit: true, channel: 'actions' }]);
});

test('channel picker persists a user choice but neither cancellation nor a one-off check', async () => {
  const actions = new Map();
  const changes = [];
  const checks = [];
  const fake = {
    Action2: class { constructor(desc) { this.desc = desc; } },
    registerAction2: Action => { const item = new Action(); actions.set(item.desc.id, item); },
    MenuId: {}, localize2: (_, title) => title, Disposable: class {}, LifecyclePhase: {},
    ConfigurationScope: {}, ConfigurationTarget: { USER: 'user' }, Extensions: {},
    Registry: { as: () => ({ registerConfiguration() {}, registerWorkbenchContribution() {} }) },
    INotificationService() {}, IUpdateService() {},
  };
  const source = await Bun.file('src/vs/workbench/contrib/sidexUpdate/browser/sidexUpdate.contribution.ts').text();
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, experimentalDecorators: true,
  } });
  new Function('exports', 'require', outputText)({}, () => fake);
  let choice;
  const accessor = { get: () => ({
    getValue: () => 'release', updateValue: (...args) => changes.push(args),
    pick: options => options.find(o => o.id === choice),
    checkForUpdates: (...args) => checks.push(args),
  }) };
  await actions.get('sidex.update.selectChannel').run(accessor);
  await actions.get('sidex.update.checkActions').run(accessor);
  expect(checks).toEqual([[true, 'actions']]);
  expect(changes).toEqual([]);
  choice = 'actions';
  await actions.get('sidex.update.selectChannel').run(accessor);
  expect(changes).toEqual([['update.downloadChannel', 'actions', 'user']]);
});

test('Actions failures are classified without passing the download URL to diagnostics', async () => {
  const { service, diagnostics } = harness(() => { throw Error('HTTP 403 https://example.org/?token=secret'); });
  await service.checkForUpdates(true, 'actions');
  expect(diagnostics).toEqual([{ operation: 'update.actions', reason: 'forbidden' }]);
});

test('restart protects unsaved files, flushes workspace state and releases cancelled windows', async () => {
  for (const mode of ['clean', 'dirty', 'edited-during-flush', 'storage-error']) {
    let blocked = false;
    let flushed = false;
    const workbench = {
      document: {
        body: { append() {} },
        createElement: () => ({
          showModal() { blocked = true; }, remove() { blocked = false; }, addEventListener() {},
        }),
      },
      hasDirty: mode === 'dirty',
      async flush(reason) {
        expect(reason).toBe(1);
        flushed = true;
        if (mode === 'edited-during-flush') this.hasDirty = true;
        if (mode === 'storage-error') throw Error('flush failed');
      },
    };
    const { prepare, responses } = harness(undefined, false, undefined, undefined, workbench);
    await Bun.sleep(0);
    await prepare('run-one');
    expect(flushed).toBe(mode !== 'dirty');
    expect(responses).toEqual([{ id: 'run-one', ready: mode === 'clean' }]);
    expect(blocked).toBe(mode === 'clean');
    await prepare(null);
    expect(blocked).toBe(false);
  }
});
