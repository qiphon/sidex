import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { URI } from '../../src/vs/base/common/uri.ts';
import { fixture, runtimes, deadline } from './helpers.mjs';

// Exercise the actual SideX server -> WebSocket -> fork -> host -> extension
// chain using isolated, unchanged CommonJS and ESM extension packages.
function hostIsRunning(pid) {
  if (process.platform === 'win32') {
    const result = spawnSync('tasklist.exe', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return result.stdout.split(/\r?\n/).some(line => new RegExp(`^"[^"]+","${pid}",`).test(line));
  }
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
  assert.ok(result.status === 0 || result.status === 1, result.stderr || String(result.error));
  return result.status === 0 && result.stdout.trim().length > 0 && !result.stdout.trim().startsWith('Z');
}

for (const runtime of runtimes) for (const shutdownMode of ['graceful', 'forced']) {
  test(`${runtime.name}: real extension host loads CJS and ESM, invokes commands, and keeps API identity (${shutdownMode})`, { skip: !runtime.available, timeout: 35000 }, async t => {
    const f = fixture('sidex-bun-host-');
    let child, socket, lines;
    let stderr = '';
    try {
      const hostDir = path.join(f.root, 'extension-host');
      fs.mkdirSync(hostDir);
      for (const name of fs.readdirSync('src-tauri/extension-host').filter(name => name.endsWith('.cjs'))) {
        fs.copyFileSync(path.join('src-tauri/extension-host', name), path.join(hostDir, name));
      }
      const cjs = f.write('plugins/cjs/entry.cjs', `
        const vscode = require('vscode');
        exports.activate = (context) => {
          context.subscriptions.push(vscode.commands.registerCommand('fixture.cjs', value => ({value, runtime: process.versions.bun ? 'bun' : 'node', api: vscode===require('vscode')})));
          context.subscriptions.push(vscode.commands.registerCommand('fixture.shimRoot', () => process.env.SIDEX_BUN_SHIM_DIR || ''));
          context.subscriptions.push(vscode.commands.registerCommand('fixture.hostPid', () => process.pid));
          context.subscriptions.push(vscode.commands.registerCommand('fixture.block', () => {
            Bun.sleepSync(3800);
            return process.pid;
          }));
          context.subscriptions.push(vscode.commands.registerCommand('office.gitHistory.view', () => ({
            pid: process.pid, folder: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
          })));
          // Keep an active handle to ensure an orphan host would not exit by itself.
          const timer=setInterval(()=>{},1000);
          exports.deactivate=async()=>{clearInterval(timer);await new Promise(resolve=>setTimeout(resolve,50));require('fs').writeFileSync(require('path').join(__dirname,'deactivated'),'ok');};
        };
      `);
      const esm = f.write('plugins/esm/entry.mjs', `
        import vscode, { commands, window, workspace } from 'vscode';
        import * as all from 'vscode';
        const dynamic = await import('vscode');
        export function activate(context) {
          context.subscriptions.push(commands.registerCommand('fixture.esm', value => ({
            value, runtime: process.versions.bun ? 'bun' : 'node',
            api: vscode.commands===commands && all.window===window && dynamic.workspace===workspace
          })));
        }
      `);
      for (const [name, main] of [['cjs',cjs],['esm',esm]]) {
        f.write(`plugins/${name}/package.json`, JSON.stringify({ name, publisher:'fixture', version:'1.0.0', main:path.basename(main), activationEvents:['*'] }));
        // A conflicting local package must not override SideX's injected API.
        f.write(`plugins/${name}/node_modules/vscode/package.json`, JSON.stringify({name:'vscode', main:'index.cjs'}));
        f.write(`plugins/${name}/node_modules/vscode/index.cjs`, 'module.exports={wrong:true};');
      }
      const entries = [cjs,esm];
      if (runtime.name === 'bun') {
        // Bun supports plugin-local tsconfig aliases. The vscode compatibility
        // mapping must not replace that configuration globally.
        const alias = f.write('plugins/alias/entry.mjs', `
          import vscode, { commands } from 'vscode';
          import { value } from '@plugin/helper';
          export function activate(context) {
            context.subscriptions.push(commands.registerCommand('fixture.alias', () => [value, vscode.commands===commands]));
          }
        `);
        f.write('plugins/alias/helper.mjs', 'export const value=42;');
        f.write('plugins/alias/tsconfig.json', JSON.stringify({compilerOptions:{baseUrl:'.',paths:{'@plugin/*':['./*']}}}));
        f.write('plugins/alias/package.json', JSON.stringify({name:'alias',publisher:'fixture',version:'1.0.0',main:'entry.mjs',activationEvents:['*']}));
        entries.push(alias);
      }
      const extensions = entries.map(main => ({
        identifier:{id:`fixture.${path.basename(path.dirname(main))}`},
        extensionLocation:{scheme:'file',path:path.dirname(main)},
        packageJson:{main:path.basename(main), contributes:{commands:[{command:`fixture.${path.basename(path.dirname(main))}`}]}},
      }));
      const init = f.write('init.json', JSON.stringify({extensions}));
      child = spawn(runtime.binary,[...runtime.args,path.join(hostDir,'server.cjs')],{
        cwd:f.root, stdio:['pipe','pipe','pipe'],
        env:{...process.env, SIDEX_INIT_DATA_FILE:init, SIDEX_EXTENSIONS_DIR:path.join(f.root,'plugins'),SIDEX_USER_DATA_DIR:path.join(f.root,'data'),SIDEX_GLOBAL_STORAGE_DIR:path.join(f.root,'global'),SIDEX_EXTENSION_SEARCH_PATHS:JSON.stringify([path.join(f.root,'plugins')])},
      });
      child.stderr.on('data', chunk => { stderr += chunk; });
      lines = readline.createInterface({input:child.stdout});
      const [line] = await deadline(once(lines,'line'),'server port');
      const {port} = JSON.parse(line);
      const endpoint = `ws://127.0.0.1:${port}/`;
      const messages = [];
      const waiters = new Set();
      const connect = async () => {
        socket = new WebSocket(endpoint);
        socket.addEventListener('message', event => {
          const msg=JSON.parse(event.data); messages.push(msg);
          for(const w of [...waiters]) if(w.predicate(msg)){waiters.delete(w);w.resolve(msg);}
        });
        await deadline(new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});}),'WebSocket connect');
      };
      const receive = (predicate,label) => {
        const existing=messages.find(predicate);
        return existing ? Promise.resolve(existing) : deadline(new Promise(resolve=>waiters.add({predicate,resolve})),label,7000);
      };
      await connect();
      let id=0;
      const rpc = (type,params={}) => {
        const requestId=++id;
        const response=receive(m=>m.id===requestId,`RPC ${type}`);
        socket.send(JSON.stringify({id:requestId,type,params}));
        return response;
      };
      await t.test('WebSocket handshake and discovery',async()=>{
        const handshake = await receive(m=>m.type==='sidex:handshake','handshake');
        assert.equal(handshake.extensionCount,entries.length);
        assert.deepEqual(handshake.extensions.find(ext=>ext.id==='fixture.cjs').commands,['fixture.cjs']);
      });
      await t.test('initialize request',async()=>assert.ok((await rpc('initialize',{workspaceFolders:[]})).result.capabilities.includes('commands')));
      await t.test('extension worker acknowledges readiness with its actual state', async () => {
        const reply = await rpc('getExtensionState');
        assert.equal(reply.error, undefined);
        assert.ok(Array.isArray(reply.result?.commands));
        assert.ok(Array.isArray(reply.result?.webviewViewProviders));
      });
      await t.test('ping',async()=>assert.equal((await rpc('ping')).type,'pong'));
      for(const kind of ['cjs','esm']){
        await t.test(`${kind} activation`,async()=>assert.ok(await receive(m=>m.type==='extensionActivated'&&m.extensionId===`fixture.${kind}`,`${kind} activated`)));
        await t.test(`${kind} command and shim identity`,async()=>{
          const reply=await rpc('executeCommand',{command:`fixture.${kind}`,args:['中文🚀']});
          assert.deepEqual(reply.result,{value:'中文🚀',runtime:runtime.name,api:true},JSON.stringify(reply));
        });
      }
      await t.test('parallel IPC request IDs and large Unicode payload',async()=>{
        const payload='🚀测试'.repeat(20000);
        const replies=await Promise.all([rpc('executeCommand',{command:'fixture.cjs',args:[payload]}),rpc('executeCommand',{command:'fixture.esm',args:['second']})]);
        assert.equal(replies[0].result?.value,payload);
        assert.equal(replies[1].result?.value,'second');
      });
      await t.test('deactivate extension',async()=>assert.equal((await rpc('deactivateExtension',{extensionId:'fixture.esm'})).result?.deactivated,true));
      if(runtime.name==='bun') {
        await t.test('Bun plugin-local aliases and shared vscode fallback',async()=>{
          await receive(m=>m.type==='extensionActivated'&&m.extensionId==='fixture.alias','alias activated');
          assert.deepEqual((await rpc('executeCommand',{command:'fixture.alias'})).result,[42,true]);
        });
      }
      assert.equal(messages.filter(m=>m.error).length,0);
      if (shutdownMode === 'graceful') {
        await t.test('a synchronous extension stall does not kill the worker before queued heartbeats run', { timeout: 12000 }, async () => {
          const pid = (await rpc('executeCommand', { command: 'fixture.hostPid' })).result;
          await Bun.sleep(350);
          assert.equal((await rpc('executeCommand', { command: 'fixture.block' })).result, pid);
          await Bun.sleep(700);
          const reply = await rpc('executeCommand', { command: 'office.gitHistory.view' });
          assert.equal(reply.result?.pid, pid, JSON.stringify(reply));
        });
      } else {
        await t.test('worker loss disconnects every window and a fresh handshake restores Git History', { timeout: 12000 }, async () => {
          const pid = (await rpc('executeCommand', { command: 'fixture.hostPid' })).result;
          assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== child.pid);
          const other = new WebSocket(endpoint);
          try {
            await deadline(once(other, 'message'), 'second window handshake');
            const closed = Promise.all([once(socket, 'close'), once(other, 'close')]);
            process.kill(pid, 'SIGKILL');
            const events = await deadline(closed, 'both windows notified of worker exit', 3000);
            assert.deepEqual(events.map(([event]) => event.code), [4001, 4001]);
          } finally { other.close(); }
          messages.length = 0;
          await connect();
          await receive(m => m.type === 'sidex:handshake', 'replacement handshake');
          await rpc('initialize', { workspaceFolders: [f.root] });
          await rpc('getExtensionState');
          await receive(m => m.type === 'extensionActivated' && m.extensionId === 'fixture.cjs', 'reactivation');
          const history = await rpc('executeCommand', { command: 'office.gitHistory.view' });
          // VS Code's fsPath lowercases Windows drive letters, even when realpath returns an uppercase drive.
          assert.equal(history.result?.folder, URI.file(f.root).fsPath, JSON.stringify(history));
          assert.notEqual(history.result.pid, pid);
        });
      }
      await t.test(`${shutdownMode} supervisor shutdown terminates the actual plugin host`,async()=>{
        const shim=(await rpc('executeCommand',{command:'fixture.shimRoot'})).result;
        if(runtime.name==='bun') assert.ok(shim&&fs.existsSync(shim));
        const pid=(await rpc('executeCommand',{command:'fixture.hostPid'})).result;
        assert.ok(Number.isSafeInteger(pid)&&pid>0&&pid!==child.pid);
        assert.equal(hostIsRunning(pid),true,'plugin host must be running before shutdown');
        const exited=once(child,'exit');
        if(shutdownMode==='graceful') child.stdin.end();
        else child.kill('SIGKILL');
        const [exitCode] = await deadline(exited,'supervisor exit');
        if(shutdownMode==='graceful') assert.equal(exitCode,0,'supervisor should exit successfully after cleanup');
        const expires=Date.now()+5000;
        while(hostIsRunning(pid)&&Date.now()<expires) await new Promise(resolve=>setTimeout(resolve,100));
        assert.equal(hostIsRunning(pid),false,'plugin host must not remain running');
        if(shutdownMode==='graceful') {
          assert.equal(fs.readFileSync(path.join(path.dirname(cjs),'deactivated'),'utf8'),'ok','normal shutdown must await plugin deactivation');
          if(runtime.name==='bun') assert.equal(fs.existsSync(shim),false,'private shim directory should be removed');
        } else if(runtime.name==='bun'&&fs.existsSync(shim)) {
          // A force-killed process cannot promise JS cleanup. Remove only the
          // private test artifact after independently verifying host exit.
          fs.rmSync(shim,{recursive:true,force:true,maxRetries:10,retryDelay:100});
        }
      });
    } catch (error) {
      throw new Error(`${error.message}\nHost stderr:\n${stderr}`,{cause:error});
    } finally {
      if(socket?.readyState===WebSocket.OPEN) socket.close();
      lines?.close();
      if(child && child.exitCode===null && child.signalCode===null){
        child.stdin.end();
        await deadline(once(child,'exit'),'host shutdown',5000).catch(()=>child.kill());
      }
      f.dispose();
    }
  });
}
