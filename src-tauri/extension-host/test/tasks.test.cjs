'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { buildSync } = require('esbuild');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-tasks-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
for (const file of fs.readdirSync(path.join(__dirname, '..')).filter(name => name.endsWith('.cjs'))) {
  fs.copyFileSync(path.join(__dirname, '..', file), path.join(dir, file));
}
const workbench = path.join(dir, 'tasks-bridge.cjs');
buildSync({
  entryPoints: [path.resolve(__dirname, '../../../src/vs/workbench/contrib/extensions/browser/tauriTasks.ts')],
  bundle: true, outfile: workbench, platform: 'node', format: 'cjs',
});
const { TauriTasks } = require(workbench);
const host = require(path.join(dir, 'host.cjs'));
const api = require('vscode');

// Exercise the bridge using real child processes instead of a desktop PTY.
function fixture(t) {
  const events = [];
  const providers = new Map();
  const output = [];
  const trust = { isWorkspaceTrusted: () => true, onDidChangeTrust: () => ({ dispose() {} }) };
  const services = {
    async createTerminal({ config }) {
      const child = spawn(config.executable, config.args, { cwd: config.cwd, env: { ...process.env, ...config.env } });
      const exit = new api.EventEmitter();
      child.stdout.on('data', data => output.push(data.toString()));
      child.once('error', e => exit.fire({ message: e.message }));
      child.once('close', code => exit.fire(code));
      return {
        processId: child.pid, onExit: exit.event, onDisposed: new api.EventEmitter().event,
        onProcessIdReady: new api.EventEmitter().event, dispose: () => child.kill(),
      };
    },
    setActiveInstance() {},
    async showPanel() {},
    getWorkspace: () => ({ folders: [] }),
    registerTaskProvider(provider, type) {
      providers.set(type, provider);
      return { dispose: () => providers.delete(type) };
    },
    getChannel: () => ({ append: data => output.push(data) }),
    async showChannel() {},
  };
  const send = (type, params) => {
    const message = { type, params };
    host.emit('inbound', message);
    return host.handleMessage(message);
  };
  send('workspaceTrustChanged', { isTrusted: true });
  const bridge = new TauriTasks(services, services, trust, services, services, services,
    async (type, params) => JSON.parse(JSON.stringify((await send(type, params)).result)),
    (executionId, exitCode) => send('taskExit', { executionId, exitCode }));
  const receive = event => {
    const msg = JSON.parse(JSON.stringify(event));
    if (msg.type === 'registerTaskProvider') bridge.register(msg.taskType);
    if (msg.type === 'unregisterTaskProvider') bridge.unregister(msg.taskType);
    if (msg.type === 'taskOutput') bridge.append(msg.name, msg.data, msg.reveal);
    if (msg.type === 'terminateTask') bridge.terminate(msg.executionId);
    if (msg.type === 'executeTask') {
      const respond = value => send('messageResponse', { requestId: msg.requestId, value });
      bridge.execute(msg).then(result => respond({ result }), error => respond({ error: error.message }));
    }
  };
  host.on('event', receive);
  const listeners = [];
  const done = new Promise(resolve => {
    listeners.push(api.tasks.onDidStartTask(() => events.push('start')),
      api.tasks.onDidStartTaskProcess(e => events.push(e.processId)),
      api.tasks.onDidEndTaskProcess(e => events.push(e.exitCode)),
      api.tasks.onDidEndTask(() => { events.push('end'); resolve(); }));
  });
  t.after(() => {
    bridge.dispose();
    host.off('event', receive);
    listeners.forEach(l => l.dispose());
  });
  return { events, providers, output, trust, done, send };
}

function task(execution) {
  return new api.Task({ type: 'probe' }, api.TaskScope.Workspace, 'test', 'probe', execution);
}

test('process task returns the PID, output, and full exit code', async t => {
  const { done, events, output } = fixture(t);
  await api.tasks.executeTask(task(new api.ProcessExecution(process.execPath, ['-e', 'console.log("ready"); process.exitCode=7'])));
  await done;
  assert.ok(events[1] > 0);
  assert.deepEqual(events, ['start', events[1], 7, 'end']);
  assert.equal(output.join('').trim(), 'ready');
  assert.equal(api.tasks.taskExecutions.length, 0);
});

test('shell arguments are not interpolated and providers are disposed', { skip: process.platform === 'win32' }, async t => {
  const { providers, output, done } = fixture(t);
  const literal = "a b' $HOME";
  const shell = task(new api.ShellExecution('printf', ['%s', literal]));
  const registration = api.tasks.registerTaskProvider('probe', { provideTasks: () => [shell] });
  const tasks = await providers.get('probe').provideTasks();
  assert.equal(tasks.tasks[0].command.name, 'printf');
  registration.dispose();
  assert.equal(providers.has('probe'), false);
  await api.tasks.executeTask(shell);
  await done;
  assert.equal(output.join(''), literal);
});

test('termination clears the execution and both sides enforce trust', async t => {
  const { trust, send, done } = fixture(t);
  const processTask = task(new api.ProcessExecution(process.execPath, ['-e', 'setTimeout(()=>{}, 10000)']));
  send('workspaceTrustChanged', { isTrusted: false });
  await assert.rejects(api.tasks.executeTask(processTask), /trusted workspace/);
  send('workspaceTrustChanged', { isTrusted: true });
  trust.isWorkspaceTrusted = () => false;
  await assert.rejects(api.tasks.executeTask(processTask), /trusted workspace/);
  trust.isWorkspaceTrusted = () => true;
  const execution = await api.tasks.executeTask(processTask);
  execution.terminate();
  await done;
  assert.equal(api.tasks.taskExecutions.length, 0);
});

test('custom executions forward output and close without inventing a process', async t => {
  const { done, output, events } = fixture(t);
  const write = new api.EventEmitter();
  const close = new api.EventEmitter();
  await api.tasks.executeTask(task(new api.CustomExecution(async () => ({
    onDidWrite: write.event, onDidClose: close.event,
    open() { write.fire('hello'); close.fire(0); },
  }))));
  await done;
  assert.deepEqual(events, ['start', 'end']);
  assert.deepEqual(output, ['hello']);
});

test('trust revocation closes an active custom terminal even without an onDidClose event', async t => {
  const { events, send, done, output } = fixture(t);
  const write = new api.EventEmitter();
  let closed = 0;
  const execution = await api.tasks.executeTask(task(new api.CustomExecution(async () => ({
    onDidWrite: write.event, open() { write.fire('started'); }, close() { closed++; },
  }))));
  await send('workspaceTrustChanged', { isTrusted: false });
  await done;
  execution.terminate();
  write.fire('late output');
  assert.equal(closed, 1);
  assert.deepEqual(events, ['start', 'end']);
  assert.deepEqual(output, ['started']);
  assert.equal(api.tasks.taskExecutions.length, 0);
});

test('trust lost during custom terminal creation prevents delayed open', async t => {
  const { events, send } = fixture(t);
  let ready, closed = 0;
  const pending = api.tasks.executeTask(task(new api.CustomExecution(() => new Promise(resolve => { ready = resolve; }))));
  await send('workspaceTrustChanged', { isTrusted: false });
  await send('workspaceTrustChanged', { isTrusted: true });
  ready({ open() { assert.fail('late open'); }, close() { closed++; } });
  await assert.rejects(pending, /cancelled before launch/);
  assert.deepEqual(events, []);
  assert.equal(closed, 1);
  assert.equal(api.tasks.taskExecutions.length, 0);
});
