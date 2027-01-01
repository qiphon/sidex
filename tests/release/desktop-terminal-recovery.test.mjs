import {test} from 'bun:test';
import assert from 'node:assert/strict';
import {prepareBunVscodeShim, cleanupBunVscodeShim} from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function isolated(run) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      globalThis.window = globalThis;
      globalThis.location = new URL('tauri://localhost/');
      globalThis.document = Object.assign(new EventTarget(), { hasFocus: () => true });
      globalThis.addEventListener = globalThis.removeEventListener = () => {};
      globalThis.MouseEvent = class extends Event {};
      await (${run.toString()})().catch(e => { console.error(e); process.exit(1); });
      process.exit(0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 10000 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

test('restore split layout, reconnect live shells only on reload and never replay commands or credentials', () => isolated(async () => {
  const calls = [];
  globalThis.__SIDEX_TAURI__ = true;
  globalThis.__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    invoke: async (command, params) => {
      calls.push([command, params]);
      if (command === 'terminal_spawn') return 71;
      if (command === 'terminal_get_pid') return 1223;
      if (command === 'terminal_reconnect') return true;
      if (command === 'get_default_shell') return '/bin/bash';
      if (command === 'get_env') return {};
      return 1;
    }
  };
  const {TauriTerminalBackend} = await import('./src/vs/workbench/contrib/terminal/browser/tauriTerminalBackend.ts');
  const disk = new Map();
  const storage = { get: key => disk.get(key), store: (key, value) => disk.set(key, value), remove: key => disk.delete(key) };
  const live = new Map();
  globalThis.sessionStorage = {getItem: key => live.get(key), setItem: (key, value) => live.set(key, value), removeItem: key => live.delete(key)};
  const make = () => new TauriTerminalBackend(storage, {getWorkspace: () => ({id:'workspace-A'})}, {getValue: () => 'onExit'});
  const backend = make();
  const create = async (cwd, extra) => {
    const pty = await backend.createProcess({executable:'/bin/bash',...extra}, cwd, 100, 25, '11', {TOKEN:'secret'}, {}, true);
    assert.equal(await pty.start(), undefined);
    return pty;
  };
  const left = await create('/repo');
  const right = await create('/repo/src');
  const task = await create('/repo', {args:['-c','dangerous operation'], isFeatureTerminal:true});
  assert(left.shouldPersist);
  assert(!task.shouldPersist);
  await backend.setTerminalLayoutInfo({
    tabs: [{ isActive:true, activePersistentProcessId:right.id, terminals:[
      {terminal:left.id,relativeSize:0.4},{terminal:right.id,relativeSize:0.6},{terminal:task.id,relativeSize:0.2}
    ] }], background: []
  });
  await backend.persistTerminalState();
  assert(!JSON.stringify([...disk.values()]).includes('secret'));
  assert(!JSON.stringify([...disk.values()]).includes('dangerous'));
  await left.detach();
  await right.detach();
  const reload = make();
  const layout = await reload.getTerminalLayoutInfo();
  assert.equal(layout.tabs[0].activePersistentProcessId, right.id);
  assert.deepEqual(layout.tabs[0].terminals.map(t=>[t.terminal.cwd,t.relativeSize]), [['/repo',0.4],['/repo/src',0.6]]);
  const attached = await reload.attachToProcess(right.id);
  let replayed = false;
  attached.onProcessReplayComplete(() => { replayed = true; });
  await attached.start();
  assert(replayed);
  assert.equal(calls.filter(([name]) => name === 'terminal_spawn').length, 3);
  assert.equal(calls.filter(([name]) => name === 'terminal_reconnect').length, 1);
  live.clear();
  const restarted = make();
  await restarted.getTerminalLayoutInfo();
  const fresh = await restarted.attachToProcess(left.id);
  await fresh.start();
  const spawns = calls.filter(([name]) => name === 'terminal_spawn');
  assert.equal(spawns.length, 4);
  assert.equal(spawns.at(-1)[1].cwd, '/repo');
  assert(!calls.some(([name]) => name === 'terminal_write'));
  await restarted.setTerminalLayoutInfo(undefined);
  assert.equal(await make().getTerminalLayoutInfo(), undefined);
}));

test('extension pseudoterminals exchange input, resize and output without launching the default shell', () => isolated(async () => {
  const host = require('./src-tauri/extension-host/host.cjs');
  process.removeAllListeners('uncaughtException');
  const vs = require('vscode');
  const messages = [];
  host.on('event', e => messages.push(e));
  const writes = new vs.EventEmitter();
  const close = new vs.EventEmitter();
  const seen = [];
  const terminal = vs.window.createTerminal({name:'REPL',pty:{
    onDidWrite:writes.event, onDidClose:close.event,
    open(size) {seen.push(['open',size.columns,size.rows]);writes.fire('ready');},
    handleInput(data) {seen.push(['input',data]);},
    setDimensions(size) {seen.push(['resize',size.columns,size.rows]);},
    close() {seen.push(['close']);}
  }});
  const create = messages.find(e => e.type === 'createTerminal');
  assert.equal(create.customPty, true);
  const send = (action,args={}) => host.handleMessage({type:'terminalEvent',params:{action,terminalId:create.terminalId,...args}});
  await send('open',{columns:80,rows:24});
  await send('input',{data:'x'});
  await send('resize',{columns:90,rows:30});
  assert.deepEqual(seen,[['open',80,24],['input','x'],['resize',90,30]]);
  assert(messages.some(e => e.type === 'terminalPtyData' && e.data === 'ready'));
  close.fire(3);
  assert(messages.some(e=>e.type==='terminalPtyExit' && e.code===3));
  await send('closed',{code:3});
  assert.equal(terminal.exitStatus.code,3);
  assert(!vs.window.terminals.includes(terminal));
}));

test('shell integration uses the same execution from start to end and closes its async output stream', () => isolated(async () => {
  const host = require('./src-tauri/extension-host/host.cjs');
  process.removeAllListeners('uncaughtException');
  const vs = require('vscode');
  const send = (action, args={}) => host.handleMessage({type:'terminalEvent',params:{action,terminalId:'local-A',...args}});
  let started, ended, read;
  vs.window.onDidStartTerminalShellExecution(e=>{ started=e;read=Array.fromAsync(e.execution.read()); });
  vs.window.onDidEndTerminalShellExecution(e=>ended=e);
  await send('created',{name:'bash',pid:7});
  await send('integration',{cwd:'/repo'});
  await send('start',{command:'pwd',cwd:'/repo'});
  assert.equal(started.execution.commandLine.value,'pwd');
  assert.equal(started.execution.cwd.fsPath,'/repo');
  await send('data',{data:'/repo\r\n'});
  await send('end',{code:0});
  assert.equal(started.execution,ended.execution);
  assert.equal(ended.exitCode,0);
  assert.deepEqual(await read,['/repo\r\n']);
  await send('closed',{code:0});
  assert.equal(vs.window.terminals.length,0);
}));

test('interactive Bash and Zsh shell integration handles login profiles without overriding custom arguments', () => isolated(async () => {
  globalThis.__SIDEX_TAURI__ = true;
  const spawns = [];
  globalThis.__TAURI_INTERNALS__ = {
    transformCallback: () => 1, invoke: async (command, params) => {
      if (command === 'get_shell_integration_dir') return '/resources/shell-integration';
      if (command === 'setup_zsh_dotdir') return '/data/zsh-integration';
      if (command === 'terminal_spawn') spawns.push(params);
      return 1;
    }
  };
  const {TauriTerminalBackend} = await import('./src/vs/workbench/contrib/terminal/browser/tauriTerminalBackend.ts');
  const backend = new TauriTerminalBackend();
  for (const [executable, args] of [['/bin/bash',['-l']],['/bin/zsh',['-l']],['/bin/bash',['-c','echo test']]]) {
    const pty = await backend.createProcess({executable,args}, '/repo', 80, 30, '11', {HOME:'/home/demo'}, {
      shellIntegration:{enabled:true,nonce:'test'}
    }, false);
    assert.equal(await pty.start(),undefined);
  }
  assert.deepEqual(spawns[0].args,['--init-file','/resources/shell-integration/shellIntegration-bash.sh']);
  assert.equal(spawns[0].env.VSCODE_SHELL_LOGIN,'1');
  assert.equal(spawns[0].env.VSCODE_NONCE,'test');
  assert.equal(spawns[1].env.USER_ZDOTDIR,'/home/demo');
  assert.equal(spawns[1].env.ZDOTDIR,'/data/zsh-integration');
  assert.deepEqual(spawns[2].args,['-c','echo test']);
  assert.equal(spawns[2].env.VSCODE_INJECTION,undefined);
}));

test('the workbench forwards local shell lifecycle events in order and routes custom PTY input by instance', () => isolated(async () => {
  const {Emitter} = await import('./src/vs/base/common/event.ts');
  const {TerminalCapability} = await import('./src/vs/platform/terminal/common/capabilities/capabilities.ts');
  const {DesktopTerminalBridge} = await import('./src/vs/workbench/contrib/extensions/browser/desktopTerminalBridge.ts');
  const commandStarted = new Emitter(), commandEnded = new Emitter(), output = new Emitter(), disposed = new Emitter();
  const noop = () => ({dispose() {}});
  const command = {onCommandExecuted:commandStarted.event, onCommandFinished:commandEnded.event, cwd:'/repo'};
  const instance = {
    instanceId:5, title:'bash', processId:8, shellLaunchConfig:{},
    capabilities: {get: kind => kind === TerminalCapability.CommandDetection ? command : undefined,
      onDidAddCommandDetectionCapability:noop, onDidAddCwdDetectionCapability:noop},
    onProcessIdReady:noop, onDidInputData:noop, onData:output.event, onDisposed:disposed.event, onExit:noop
  };
  const events = [];
  const bridge = new DesktopTerminalBridge({instances:[instance], activeInstance:instance,
    onDidCreateInstance:noop, onDidChangeActiveInstance:noop}, 'W1', event => events.push(event));
  commandStarted.fire({command:'pwd',cwd:'/repo',commandLineConfidence:'high',isTrusted:true});
  output.fire('/repo');
  commandEnded.fire({command:'pwd',exitCode:0});
  disposed.fire(instance);
  assert.deepEqual(events.map(e=>e.action),['created','integration','active','start','data','end','closed']);
  assert.equal(events[3].command,'pwd');
  assert.equal(events[5].code,0);
  const pty = bridge.createPty('extension-id',80,24);
  const written = [];
  pty.onProcessData(text => written.push(text));
  await pty.start();
  pty.input('print');
  pty.resize(110,30);
  bridge.ptyMessage({type:'terminalPtyData',terminalId:'extension-id',data:'ready'});
  assert.deepEqual(written,['ready']);
  assert.deepEqual(events.slice(-3).map(e=>e.action),['open','input','resize']);
  assert(events.slice(-3).every(e=>e.terminalId==='extension-id'));
  pty.shutdown(true);
  bridge.dispose();
}));

test('terminal panel visibility is stored with the workspace before reload even without a shutdown flush', async () => {
  const layout = await Bun.file('src/vs/workbench/browser/layout.ts').text();
  const setter = layout.slice(layout.indexOf('setRuntimeValue<T extends'), layout.indexOf('private isActivityBarHidden()'));
  const js = new Bun.Transpiler({loader:'ts'}).transformSync('class Layout {' + setter + '}');
  const keys = { PANEL_HIDDEN: { name:'panel.hidden', scope:1 }, ZEN_MODE_ACTIVE: { name:'zen' } };
  const Layout = new Function('LayoutStateKeys', 'StorageScope', js + ';return Layout;')(keys, { PROFILE:0, WORKSPACE:1 });
  const instance = new Layout();
  instance.stateCache = new Map();
  instance.getRuntimeValue = key => instance.stateCache.get(key.name);
  const persisted = [];
  instance.saveKeyToStorage = key => persisted.push([key.name, instance.stateCache.get(key.name)]);
  instance.setRuntimeValue(keys.PANEL_HIDDEN, false);
  instance.setRuntimeValue(keys.PANEL_HIDDEN, true);
  instance.stateCache.set('zen', true);
  instance.setRuntimeValue(keys.PANEL_HIDDEN, false);
  assert.deepEqual(persisted, [['panel.hidden',false],['panel.hidden',true]]);
});
