'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildSync } = require('esbuild');

// Load just the PTY adapter without starting the rest of the workbench.
// Supply fake native events to control their order with respect to spawn.
const file = path.resolve(__dirname, '../../../src/vs/workbench/contrib/terminal/browser/tauriTerminalBackend.ts');
const source = fs.readFileSync(file, 'utf8').split('class TauriTerminalBackend extends')[0];
const bundle = buildSync({
  stdin: {
    contents: source + `
      export function taskPty(invoke, listen) {
        _invoke = invoke;
        _listen = listen;
        return new TauriPty({ type: 'Task', executable: 'test' }, '/tmp', 80, 25);
      }`,
    resolveDir: path.dirname(file),
    loader: 'ts',
  },
  bundle: true, format: 'cjs', platform: 'node', write: false,
});
const adapter = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(adapter, adapter.exports, require);

function start() {
  const events = [];
  const handlers = new Map();
  let resolveSpawn;
  const spawned = new Promise(resolve => { resolveSpawn = resolve; });
  let begin;
  const spawning = new Promise(resolve => { begin = resolve; });
  const pty = adapter.exports.taskPty(async (name, args) => {
    if (name === 'terminal_spawn') {
      assert.equal(args.task, true);
      begin();
      return spawned;
    }
    if (name === 'terminal_kill') events.push(['kill', args.terminalId]);
  }, async (name, handler) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  });
  pty.onProcessReady(event => events.push(['ready', event.pid]));
  pty.onProcessData(data => events.push(['data', data]));
  pty.onProcessExit(code => events.push(['exit', code]));
  return { events, handlers, spawning, pty, running: pty.start(), resolveSpawn };
}

test('the PTY buffers an early exit and ignores unrelated data', async () => {
  const { events, handlers, spawning, pty, running, resolveSpawn } = start();
  await spawning;
  handlers.get('terminal-data')({ payload: { terminal_id: 4, data: 'unrelated' } });
  handlers.get('terminal-data')({ payload: { terminal_id: 5, data: 'ok' } });
  handlers.get('terminal-exit')({ payload: { terminal_id: 5, exit_code: 7 } });
  resolveSpawn({ id: 5, pid: 731 });
  await running;
  pty.dispose();
  assert.deepEqual(events, [['ready', 731], ['data', 'ok'], ['exit', 7]]);
  assert.equal(handlers.size, 0);
});

test('shutdown while spawning kills the late process without announcing readiness', async () => {
  const { events, handlers, spawning, pty, running, resolveSpawn } = start();
  await spawning;
  pty.shutdown(true);
  resolveSpawn({ id: 5, pid: 731 });
  await running;
  pty.dispose();
  assert.deepEqual(events, [['kill', 5]]);
  assert.equal(handlers.size, 0);
});
