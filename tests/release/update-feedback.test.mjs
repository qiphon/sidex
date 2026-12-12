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
function harness(check, missing = false) {
  const messages = [];
  let emit;
  const record = message => { messages.push(message); return { close() {} }; };
  const fake = {
    Emitter: class { fire() {} }, INotificationService() {}, registerSingleton() {}, InstantiationType: {},
    StateType, State: { Uninitialized: { type: 'uninitialized' }, Idle: () => ({ type: 'idle' }) }, UpdateType: {},
    listen: async (_, handler) => { emit = state => handler({ payload: state }); },
    invoke: async cmd => cmd === 'update_state' ? { type: 'idle' } : check(emit)
  };
  const exports = {};
  new Function('exports', 'require', outputText)(exports, id => {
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
