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
function harness(check, missing = false, storage) {
  const messages = [];
  let emit;
  const record = message => { messages.push(message); return { close() {} }; };
  const fake = {
    getVersion: async () => '2.0.0',
    Emitter: class { fire() {} }, INotificationService() {}, registerSingleton() {}, InstantiationType: {},
    StateType, State: { Uninitialized: { type: 'uninitialized' }, Idle: () => ({ type: 'idle' }) }, UpdateType: {},
    listen: async (_, handler) => { emit = state => handler({ payload: state }); },
    invoke: async cmd => cmd === 'update_state' ? { type: 'idle' } : check(emit)
  };
  const exports = {};
  new Function('exports', 'globalThis', 'require', outputText)(exports, { localStorage: storage }, id => {
    if (missing && id.startsWith('@tauri-apps')) { throw Error('missing'); }
    return fake;
  });
  const service = new exports.SidexUpdateService({ status: record, info: record, error: record, warn: record });
  return { service, messages };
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
