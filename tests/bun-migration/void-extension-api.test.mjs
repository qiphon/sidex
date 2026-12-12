import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fixture } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { prepareBunVscodeShim, cleanupBunVscodeShim } = require('../../src-tauri/extension-host/bun-vscode-shim.cjs');
const shim = prepareBunVscodeShim();
const previousShim = process.env.SIDEX_BUN_SHIM_DIR;
process.env.SIDEX_BUN_SHIM_DIR = shim.root;
const host = require('../../src-tauri/extension-host/host.cjs');
if (previousShim === undefined) delete process.env.SIDEX_BUN_SHIM_DIR;
else process.env.SIDEX_BUN_SHIM_DIR = previousShim;
afterAll(() => cleanupBunVscodeShim(shim.root));
const api = globalThis.__sidex_vscode_shim__;

// Void reference 6703a7d1: extHostExtensionService.ts, extHostCommands.ts,
// and vscode-api-tests singlefolder-tests/state.test.ts.
function loadExtension(f, name, entry, manifest = {}) {
  const main = f.write(name + '/entry.cjs', entry);
  f.write(name + '/package.json', JSON.stringify({
    name, publisher: 'parity', version: '1.0.0', main: 'entry.cjs',
    activationEvents: ['onCommand:parity.lazy'], ...manifest,
  }));
  const reply = host.handleMessage({ type: 'loadExtension', params: { extensionPath: path.dirname(main) } });
  assert.equal(reply.error, undefined);
  return reply.result.extensionId;
}

test('extension metadata stays live and explicit activation shares one invocation', async () => {
  const f = fixture('sidex-void-extension-');
  try {
    const id = loadExtension(f, 'Consumer', `
      let calls = 0;
      exports.activate = async context => ({ calls: ++calls, context });
    `);
    const extension = api.extensions.getExtension(id.toUpperCase());
    const listed = api.extensions.all.find(item => item.id === id);
    assert.ok(extension);
    assert.equal(extension.id, id);
    assert.equal(extension.isActive, false);
    assert.equal(extension.exports, undefined);
    assert.equal(api.extensions.getExtension('parity.absent'), undefined);
    const [first, second] = await Promise.all([extension.activate(), listed.activate()]);
    assert.equal(first.calls, 1);
    assert.equal(first, second);
    assert.equal(extension.isActive, true);
    assert.equal(listed.exports, first);
    assert.equal(first.context.extension.exports, first);
  } finally {
    f.dispose();
  }
});

test('extension activation respects private exports and propagates repeat failures', async () => {
  const f = fixture('sidex-void-extension-');
  try {
    const privateId = loadExtension(f, 'private-api', 'exports.activate = () => ({ private: true });', { api: 'none' });
    const extension = api.extensions.getExtension(privateId);
    assert.equal(await extension.activate(), undefined);
    assert.equal(extension.isActive, true);
    assert.equal(extension.exports, undefined);

    const brokenId = loadExtension(f, 'broken', 'exports.activate = () => { throw new Error("fixture activation failed"); };');
    const broken = api.extensions.getExtension(brokenId);
    await assert.rejects(broken.activate(), /fixture activation failed/);
    await assert.rejects(broken.activate(), /fixture activation failed/);
    assert.equal(broken.isActive, false);
  } finally {
    f.dispose();
  }
});

test('command registration rejects invalid and duplicate IDs and disposes only once', async () => {
  const commands = api.commands;
  const id = 'parity.lifecycle';
  const privateId = '_parity.internal';
  const receiver = { prefix: '命令' };
  const events = [];
  const onEvent = event => { if (event.commandId === id) events.push(event.type); };
  host.on('event', onEvent);
  let internal, first, replacement;
  try {
    first = commands.registerCommand(id, function (arg) { return this.prefix + arg; }, receiver);
    internal = commands.registerCommand(privateId, () => true);
    assert.throws(() => commands.registerCommand('   ', () => {}), /invalid id/i);
    assert.throws(() => commands.registerCommand(id, () => {}), /already exists/i);
    assert.equal(await commands.executeCommand(id, '🚀'), '命令🚀');
    assert.ok((await commands.getCommands()).includes(privateId));
    assert.ok(!(await commands.getCommands(true)).includes(privateId));
    first.dispose();
    assert.ok(!(await commands.getCommands()).includes(id));
    replacement = commands.registerCommand(id, () => 'replacement');
    first.dispose();
    assert.equal(await commands.executeCommand(id), 'replacement');
    replacement.dispose();
    assert.deepEqual(events, ['commandRegistered', 'commandUnregistered', 'commandRegistered', 'commandUnregistered']);
  } finally {
    host.removeListener('event', onEvent);
    first?.dispose();
    replacement?.dispose();
    internal?.dispose();
  }
});

test('workspace and global mementos preserve JSON values and delete undefined keys', async () => {
  const f = fixture('sidex-void-extension-');
  try {
    const id = loadExtension(f, 'state', 'exports.activate = context => context;');
    await host._activateExtension(id);
    const { globalState, workspaceState } = api.extensions.getExtension(id).exports;
    for (const state of [globalState, workspaceState]) {
      assert.deepEqual(state.keys(), []);
      assert.equal(state.get('value', 'fallback'), 'fallback');
      await state.update('value', null);
      assert.equal(state.get('value', 'fallback'), null);
      const value = { date: new Date('2026-01-01T00:00:00Z'), pattern: /parity/ };
      await state.update('value', value);
      value.date.setUTCFullYear(2027);
      assert.deepEqual(state.get('value'), { date: '2026-01-01T00:00:00.000Z', pattern: {} });
      const cycle = {};
      cycle.self = cycle;
      assert.throws(() => state.update('value', cycle), /circular|cyclic/i);
      await state.update('value', undefined);
      assert.deepEqual(state.keys(), []);
      assert.equal(state.get('value', 'fallback'), 'fallback');
    }
    await globalState.update('isolated', true);
    assert.equal(workspaceState.get('isolated'), undefined);
  } finally {
    f.dispose();
  }
});

test('deactivation awaits the module hook and disposes subscriptions once', async () => {
  const f = fixture('sidex-void-extension-');
  try {
    const id = loadExtension(f, 'deactivate', `
      const calls = [];
      exports.activate = context => {
        context.subscriptions.push(globalThis.__sidex_vscode_shim__.commands.registerCommand('parity.cleanup', () => true));
        context.subscriptions.push({ dispose: () => calls.push('disposed') });
        return { calls };
      };
      exports.deactivate = async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        calls.push('deactivated');
      };
    `);
    const extension = api.extensions.getExtension(id);
    const exported = await extension.activate();
    assert.equal(await api.commands.executeCommand('parity.cleanup'), true);
    const deactivate = () => host.handleMessage({ type: 'deactivateExtension', params: { extensionId: id } });
    const replies = await Promise.all([deactivate(), deactivate()]);
    for (const reply of replies) assert.equal(reply.result?.deactivated, true);
    assert.ok(exported.calls.includes('deactivated'));
    assert.equal(exported.calls.filter(call => call === 'deactivated').length, 1);
    assert.equal(exported.calls.filter(call => call === 'disposed').length, 1);
    assert.equal(extension.isActive, false);
    assert.equal(extension.exports, undefined);
    assert.ok(!(await api.commands.getCommands()).includes('parity.cleanup'));
  } finally {
    f.dispose();
  }
});
