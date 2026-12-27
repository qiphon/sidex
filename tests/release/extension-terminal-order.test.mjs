import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { test } from 'bun:test';
import { transformSync } from 'esbuild';
import { SequencerByKey } from '../../src/vs/base/common/async.ts';

// Run the actual WebSocket dispatcher without creating the desktop workbench.
const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
const dispatch = source.slice(source.indexOf('private _handleMessage('), source.indexOf('private _onExecuteWorkbenchCommand('));
const terminals = source.slice(source.indexOf('private _extTerminals'), source.indexOf('private async _onStartDebugging('));
const { code } = transformSync(`class Bridge { ${dispatch} ${terminals} }`, { loader: 'ts' });
const Bridge = new Function('SequencerByKey', code + 'return Bridge;')(SequencerByKey);

function fixture() {
  const calls = [];
  const ready = Promise.withResolvers();
  const written = Promise.withResolvers();
  const bridge = new Bridge();
  bridge._store = { isDisposed: false };
  bridge.logService = { warn: () => calls.push('warning') };
  bridge.terminalGroupService = { showPanel: focus => calls.push(['show', focus]) };
  bridge.terminalService = {
    setActiveInstance: instance => calls.push(['active', instance.name]),
    async createTerminal({ config: { name } }) {
      if (name === 'Python') await ready.promise;
      let closed;
      return {
        name,
        onDisposed(listener) { closed = listener; },
        async sendText(text, newline) {
          calls.push([name, text, newline]);
          if (text === 'source .venv/bin/activate') await written.promise;
        },
        dispose() { calls.push(['dispose', name]); closed?.(); }
      };
    }
  };
  const send = (type, fields, terminalId = 'py') => bridge._handleMessage({ type, terminalId, ...fields });
  send('createTerminal', { name: 'Python', hideFromUser: true });
  return { bridge, calls, ready, written, send };
}

test('Python terminal activation, execution and disposal stay ordered while another terminal opens', async () => {
  const { send, calls, ready, written } = fixture();
  send('terminalShow', { preserveFocus: true });
  send('terminalSendText', { text: 'source .venv/bin/activate', addNewLine: true });
  send('terminalSendText', { text: 'python app.py', addNewLine: false });
  send('terminalDispose');
  send('createTerminal', { name: 'Other', hideFromUser: true }, 'other');
  send('terminalSendText', { text: 'pwd', addNewLine: true }, 'other');
  await setImmediate();
  assert.deepEqual(calls, [['Other', 'pwd', true]]);
  ready.resolve();
  await setImmediate();
  assert.deepEqual(calls.slice(1), [['active', 'Python'], ['show', false], ['Python', 'source .venv/bin/activate', true]]);
  written.resolve();
  await setImmediate();
  assert.deepEqual(calls.slice(4), [['Python', 'python app.py', false], ['dispose', 'Python']]);
});

test('a terminal created after shutdown is disposed without running pending commands', async () => {
  const { bridge, ready, send, calls } = fixture();
  send('terminalSendText', { text: 'python app.py', addNewLine: true });
  await setImmediate();
  bridge._store.isDisposed = true;
  ready.resolve();
  await setImmediate();
  assert.deepEqual(calls, [['dispose', 'Python']]);
});

test('failed Python terminal creation drops stale input and allows retry', async () => {
  const { send, ready, calls } = fixture();
  send('terminalSendText', { text: 'stale', addNewLine: true });
  await setImmediate();
  ready.reject(new Error('shell unavailable'));
  send('createTerminal', { name: 'Retry', hideFromUser: true });
  send('terminalSendText', { text: 'python app.py', addNewLine: true });
  await setImmediate();
  assert.deepEqual(calls, ['warning', ['Retry', 'python app.py', true]]);
});

for (const virtual of [false, true]) {
  test(`Tauri exposes shell commands only for local workspaces (virtual=${virtual})`, () => {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      globalThis.window = globalThis;
      globalThis.location = new URL('tauri://localhost/');
      globalThis.document = Object.assign(new EventTarget(), { hasFocus: () => true });
      globalThis.addEventListener = globalThis.removeEventListener = () => {};
      globalThis.MouseEvent = class extends Event {};
      let spawn, backend;
      globalThis.__TAURI_INTERNALS__ = {
        transformCallback: () => 1,
        invoke: async (command, args) => {
          if (command === 'terminal_spawn') spawn = args;
          return 1;
        }
      };
      const { TauriTerminalBackendContribution } = await import('./src/vs/workbench/contrib/terminal/browser/tauriTerminalBackend.ts');
      const { AbstractTaskService } = await import('./src/vs/workbench/contrib/tasks/browser/abstractTaskService.ts');
      const keys = {};
      const tasks = Object.assign(Object.create(AbstractTaskService.prototype), {
        _contextKeyService: {
          createKey: key => ({ set: value => keys[key] = value }),
          getContextKeyValue: key => keys[key],
        },
        _onDidRegisterSupportedExecutions: { fire() {} },
        _onDidRegisterAllSupportedExecutions: { fire() {} }
      });
      const start = () => new TauriTerminalBackendContribution({},
        { didRegisterBackend(value) { backend = value; } },
        { registerProcessSupport(value) { keys.terminal = value; } },
        { getValue: () => 'shell' }, tasks);
      start();
      assert.equal(backend, undefined);
      assert.deepEqual(keys, {});
      globalThis.__SIDEX_TAURI__ = true;
      start();
      // The workbench initializes context keys after BlockStartup contributions.
      keys.virtualWorkspace = ${virtual} ? 'memfs' : '';
      await backend.whenReady;
      const shell = '/bin/sh';
      const args = ['-c', 'python app.py'];
      const pty = await backend.createProcess({ executable: shell, args }, '/project', 80, 24);
      assert.equal(await pty.start(), undefined);
      assert.deepEqual([spawn.shell, spawn.args, spawn.cwd], [shell, args, '/project']);
      assert.equal(keys.terminal, true);
      assert.equal(keys.shellExecutionSupported, ${!virtual});
      assert.equal(keys.processExecutionSupported, undefined);
      assert.equal(keys.customExecutionSupported, undefined);
      process.exit(0);
    `], { timeout: 10000 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  }, 10000);
}
