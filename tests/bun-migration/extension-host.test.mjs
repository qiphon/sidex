import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { fixture, runtimes, deadline } from './helpers.mjs';

// Exercise the actual SideX server -> WebSocket -> fork -> host -> extension
// chain using isolated, unchanged CommonJS and ESM extension packages.
for (const runtime of runtimes) {
  test(`${runtime.name}: real extension host loads CJS and ESM, invokes commands, and keeps API identity`, { skip: !runtime.available, timeout: 35000 }, async t => {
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
          // Keep an active handle to ensure an orphan host would not exit by itself.
          const timer=setInterval(()=>{},1000);
          exports.deactivate=()=>{clearInterval(timer);require('fs').writeFileSync(require('path').join(__dirname,'deactivated'),'ok');};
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
      socket = new WebSocket(`ws://127.0.0.1:${port}/`);
      const messages = [];
      const waiters = new Set();
      socket.addEventListener('message', event => {
        const msg=JSON.parse(event.data); messages.push(msg);
        for(const w of [...waiters]) if(w.predicate(msg)){waiters.delete(w);w.resolve(msg);}
      });
      const receive = (predicate,label) => {
        const existing=messages.find(predicate);
        return existing ? Promise.resolve(existing) : deadline(new Promise(resolve=>waiters.add({predicate,resolve})),label,7000);
      };
      await deadline(new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});}),'WebSocket connect');
      let id=0;
      const rpc = (type,params={}) => {
        const requestId=++id;
        const response=receive(m=>m.id===requestId,`RPC ${type}`);
        socket.send(JSON.stringify({id:requestId,type,params}));
        return response;
      };
      await t.test('WebSocket handshake and discovery',async()=>{
        assert.equal((await receive(m=>m.type==='sidex:handshake','handshake')).extensionCount,entries.length);
      });
      await t.test('initialize request',async()=>assert.ok((await rpc('initialize',{workspaceFolders:[]})).result.capabilities.includes('commands')));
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
      await t.test('host disposes plugins when its supervisor exits abruptly',async()=>{
        const shim=(await rpc('executeCommand',{command:'fixture.shimRoot'})).result;
        if(runtime.name==='bun') assert.ok(shim&&fs.existsSync(shim));
        const exited=once(child,'exit');
        child.kill('SIGKILL');
        await deadline(exited,'supervisor exit');
        const marker=path.join(path.dirname(cjs),'deactivated');
        const expires=Date.now()+5000;
        while(!fs.existsSync(marker)&&Date.now()<expires) await new Promise(resolve=>setTimeout(resolve,25));
        assert.equal(fs.readFileSync(marker,'utf8'),'ok');
        if(runtime.name==='bun'){
          while(fs.existsSync(shim)&&Date.now()<expires) await new Promise(resolve=>setTimeout(resolve,25));
          assert.equal(fs.existsSync(shim),false,'private shim directory should be removed');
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
