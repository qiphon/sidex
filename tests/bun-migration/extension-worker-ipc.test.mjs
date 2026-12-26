import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fixture, deadline, stopChild } from './helpers.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Run the production worker with the supervisor's JSON IPC transport.
// No TCP server or desktop process is required for this layer.
test('workspaceContains waits for nested markers, then activates CJS and ESM dependencies over IPC', {timeout: 18000}, async () => {
  const f = fixture('sidex-worker-');
  const shim = prepareBunVscodeShim();
  let child, heartbeat;
  try {
    const extension = (name, main, code, extra) => {
      f.write(name + '/package.json', JSON.stringify({publisher:'sample', name, version:'1.0.0', main, ...extra}));
      const entry = f.write(name + '/' + main, code);
      return {extensionLocation:{scheme:'file',path:path.dirname(entry)}};
    };
    const extensions = [
      extension('consumer','index.mjs',`
        import {commands, extensions} from 'vscode';
        export function activate(context) {
          const dependency = extensions.getExtension('Sample.Base');
          context.subscriptions.push(commands.registerCommand('sample.inspect', () => dependency.exports.answer));
        }
      `, {activationEvents:['workspaceContains:**/{metro,vite}.config.{ts,js}'],extensionDependencies:['sample.base']}),
      extension('base','index.cjs', 'exports.activate = () => ({answer:42});', {activationEvents:['onLanguage:unused']}),
    ];
    const first = path.dirname(f.write('initial/metroXconfigYjs', ''));
    f.write('added/project/app/vite.config.ts', '');
    const added = path.join(f.root, 'added');
    const init = f.write('init.json', JSON.stringify({extensions}));
    child = fork(path.resolve('src-tauri/extension-host/host.cjs'), ['--type=extensionHost'], {
      cwd:f.root, execArgv:['--no-install'], serialization:'json', silent:true,
      env:{...process.env, SIDEX_EXTENSION_HOST:'true', SIDEX_INIT_DATA_FILE:init, SIDEX_SUPERVISOR_PID:String(process.pid),
        SIDEX_BUN_SHIM_DIR:shim.root, NODE_PATH:shim.modules, SIDEX_USER_DATA_DIR:f.root, SIDEX_GLOBAL_STORAGE_DIR:f.root},
    });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    heartbeat = setInterval(() => { if (child.connected) child.send({type:'sidex:supervisor-heartbeat'}); }, 250);
    const activations = [];
    const pending = new Map();
    let sequence = 0;
    const ready = Promise.withResolvers();
    const activated = Promise.withResolvers();
    child.on('message', msg => {
      if (msg.type === 'VSCODE_EXTHOST_IPC_READY') ready.resolve();
      const reply = msg.reply ?? msg.event;
      if (reply?.type === 'extensionActivated') {
        activations.push(reply.extensionId);
        if (reply.extensionId === 'sample.consumer') activated.resolve();
      }
      if (pending.has(reply?.id)) {
        pending.get(reply.id)(reply);
        pending.delete(reply.id);
      }
    });
    const rpc = async (type,params) => {
      const id = ++sequence;
      const response = new Promise(resolve => pending.set(id, resolve));
      child.send({id,type,params});
      const reply = await deadline(response, type, 3500);
      assert.equal(reply.error, undefined, stderr);
      return reply.result;
    };
    await deadline(ready.promise, 'worker ready', 4500);
    await rpc('getExtensionState', {});
    await rpc('initialize', {workspaceFolders:[first]});
    await rpc('editorsDelta', {newActiveEditor:null});
    const startup = await rpc('activateExtension', {extensionId:'sample.consumer',startup:true});
    assert.equal(startup.deferred, true);
    assert.deepEqual(activations, []);
    await rpc('initialize', {workspaceFolders:[first,added]});
    await deadline(activated.promise, 'workspace activation', 4000);
    assert.deepEqual(activations, ['sample.base','sample.consumer']);
    assert.equal(await rpc('executeCommand', {command:'sample.inspect',args:[]}), 42);
    const exit = once(child, 'exit');
    child.send({type:'sidex:supervisor-shutdown'});
    assert.equal((await deadline(exit, 'worker shutdown', 3500))[0], 0, stderr);
  } finally {
    clearInterval(heartbeat);
    if (child) await stopChild(child);
    cleanupBunVscodeShim(shim.root);
    f.dispose();
  }
});
