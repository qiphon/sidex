import { test } from 'bun:test';

// Isolate the workbench extension point handlers and desktop globals from other tests.
function workbench(body, desktop = true, platform = process.platform) {
  const child = Bun.spawnSync([process.execPath, '-e', `
    import assert from 'node:assert/strict';
    globalThis.window = globalThis;
    globalThis.location = new URL('tauri://localhost/');
    globalThis.document = Object.assign(new EventTarget(), { hasFocus: () => true });
    globalThis.addEventListener = globalThis.removeEventListener = () => {};
    globalThis.MouseEvent = class extends Event {};
    globalThis.vscode = { process: { platform: ${JSON.stringify(platform)}, env: {}, cwd: () => '/' } };
    const calls = [];
    const listeners = new Map();
    globalThis.__SIDEX_TAURI__ = ${desktop};
    if (globalThis.__SIDEX_TAURI__) globalThis.__TAURI__ = {
      core: { invoke: async (cmd, options) => { calls.push({cmd, options}); return 7; } },
      event: { listen: async (name, cb) => { listeners.set(name, cb); return () => listeners.delete(name); } }
    };
    const { URI } = await import('./src/vs/base/common/uri.ts');
    const { AbstractVariableResolverService } = await import('./src/vs/workbench/services/configurationResolver/common/variableResolver.ts');
    const { AdapterManager } = await import('./src/vs/workbench/contrib/debug/browser/debugAdapterManager.ts');
    const { Debugger } = await import('./src/vs/workbench/contrib/debug/common/debugger.ts');
    const { debuggersExtPoint, breakpointsExtPoint } = await import('./src/vs/workbench/contrib/debug/common/debugSchemas.ts');
    const keys = { shellExecutionSupported: false, virtualWorkspace: false };
    const context = { contextMatchesRules: expr => expr.evaluate({ getValue: key => keys[key] }) };
    const terminal = {
      async createTerminal({config}) { this.config = config; return this.instance = {}; },
      setActiveInstance(instance) { assert.equal(instance, this.instance); },
      async revealTerminal(instance) { assert.equal(instance, this.instance); this.visible = true; }
    };
    const manager = Object.assign(Object.create(AdapterManager.prototype), {
      instantiationService: {
        createInstance(C, ...args) {
          return C === Debugger ? new C(...args, {}, {}, {}, {}, {}, context, {}) : new C(...args, context);
        },
        invokeFunction: fn => fn({ get: () => terminal })
      },
      configurationService: { getValue: key => key === 'debug' ? {} : undefined },
      configurationResolverService: new AbstractVariableResolverService({}),
      fileService: { async stat() { return { isDirectory: false }; } },
      extensionService: { extensions: [] },
      debuggerWhenKeys: new Set(), debuggers: [], debugAdapterFactories: new Map(),
      debuggersAvailable: { set(value) { this.value = value; } },
      _onDidDebuggersExtPointRead: { fire() {} }, updateDebugAdapterSchema() {}
    });
    manager.registerListeners();
    const when = '!virtualWorkspace && shellExecutionSupported';
    function contribution(id, type, condition = when) {
      const description = { identifier: { value: id }, extensionLocation: URI.file('/extension dir/' + id) };
      manager.extensionService.extensions.push(description);
      return { description, value: [{ type, label: type, when: condition }] };
    }
    const python = contribution('ms-python.python', 'python');
    const debugpy = contribution('ms-python.debugpy', 'debugpy');
    ${body}
    process.exit(0);
  `], { timeout: 15000 });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString() || 'workbench timed out');
}

test('desktop enables both Python types and breakpoints while retaining virtual workspace restrictions', () => {
  workbench(`
    debuggersExtPoint.acceptUsers([python, debugpy, contribution('vendor.other', 'other')]);
    breakpointsExtPoint.acceptUsers([{description: python.description, value: [{language:'python', when}]}]);
    const model = { getLanguageId: () => 'python' };
    assert.ok(manager.getEnabledDebugger('python'));
    assert.ok(manager.getEnabledDebugger('debugpy'));
    assert.ok(manager.debuggersAvailable.value);
    assert.ok(manager.canSetBreakpointsIn(model));
    assert.equal(manager.getEnabledDebugger('other'), undefined);
    assert.equal(python.value[0].when, when);
    keys.virtualWorkspace = true;
    assert.equal(manager.hasEnabledDebuggers(), false);
    assert.equal(manager.canSetBreakpointsIn(model), false);
    keys.virtualWorkspace = false;
    debuggersExtPoint.acceptUsers([]);
    assert.equal(manager.hasEnabledDebuggers(), false);
  `);
});

test('web and unrelated extensions retain their original debugger requirements', () => {
  workbench(`
    debuggersExtPoint.acceptUsers([python, debugpy]);
    assert.equal(manager.hasEnabledDebuggers(), false);
    assert.equal(manager.getEnabledDebugger('python'), undefined);
    assert.equal(manager.createDebugAdapter({configuration:{type:'python'}}), undefined);
  `, false);
  workbench(`
    debuggersExtPoint.acceptUsers([contribution('vendor.other','python'),contribution('ms-python.debugpy','debugpy', 'anotherRequirement && shellExecutionSupported')]);
    assert.equal(manager.getEnabledDebugger('python'), undefined);
    assert.equal(manager.getEnabledDebugger('debugpy'), undefined);
  `);
});

test('legacy python uses the installed debugpy bundle via IPC and preserves interpreter paths and DAP framing', () => {
  workbench(`
    debuggersExtPoint.acceptUsers([python, debugpy]);
    const configuration = {type:'python', request:'launch', python:['/my venv/python', '-X', 'utf8']};
    const adapter = manager.createDebugAdapter({configuration});
    assert.ok(adapter);
    await adapter.startSession();
    assert.equal(calls[0].cmd, 'debug_spawn_adapter');
    assert.equal(calls[0].options.executable, '/my venv/python');
    assert.deepEqual(calls[0].options.args, [URI.file('/extension dir/ms-python.debugpy/bundled/libs/debugpy/adapter').fsPath]);
    adapter.sendMessage({type:'request',command:'initialize',seq:1});
    assert.equal(calls[1].cmd, 'debug_send');
    assert.match(calls[1].options.data, /^Content-Length: /);
    await adapter.stopSession();
    assert.equal(listeners.size, 0);
    assert.equal(calls.at(-1).cmd, 'debug_kill');
  `);
});

test('debugpy supports an explicit adapter interpreter and python can use an interpreter-installed module', () => {
  workbench(`
    debuggersExtPoint.acceptUsers([python, debugpy]);
    const adapter = manager.createDebugAdapter({configuration:{type:'debugpy', debugAdapterPython:'/adapter',python:'/target'}});
    await adapter.startSession();
    assert.equal(calls[0].options.executable, '/adapter');
    await adapter.stopSession();
    manager.extensionService.extensions = [python.description];
    const fallback = manager.createDebugAdapter({configuration:{type:'python',pythonPath:'/legacy'}});
    await fallback.startSession();
    assert.equal(calls.at(-1).options.executable, '/legacy');
    assert.deepEqual(calls.at(-1).options.args, ['-m', 'debugpy.adapter']);
    await fallback.stopSession();
  `);
});

test('debugpy launches the integrated terminal with literal argv, cwd and environment', () => {
  workbench(`
    debuggersExtPoint.acceptUsers([debugpy]);
    const args = ['/my venv/python', '/dir with spaces/launcher', '123', '--', 'main.py', 'a & b'];
    const env = { TEST: '1' };
    await manager.runInTerminal('debugpy', { kind:'integrated', args, cwd:'/project', env }, 'session');
    assert.ok(terminal.visible);
    assert.equal(terminal.config.executable, args[0]);
    assert.deepEqual(terminal.config.args, args.slice(1));
    assert.equal(terminal.config.cwd, '/project');
    assert.deepEqual(terminal.config.env, env);
  `);
});

test('the manifest default does not force a missing python alias, and launch settings take precedence', () => {
  workbench(`
    debuggersExtPoint.acceptUsers([python]);
    const folder = { uri: URI.file('/workspace') };
    const config = { type: 'python', request: 'launch', program: 'hello.py' };
    const resolve = c => manager.substituteVariables('python', folder, c);
    manager.configurationService.inspect = () => ({value:'python', defaultValue:'python'});
    manager.configurationService.getValue = () => 'python';
    const defaults = await resolve(config);
    assert.equal(defaults.python, undefined);
    assert.equal(defaults.cwd, folder.uri.fsPath);
    assert.equal(config.cwd, undefined);
    manager.configurationService.inspect = () => ({value:'/user/python', userValue:'/user/python'});
    assert.equal((await resolve(config)).python, '/user/python');
    assert.equal((await resolve({...config, pythonPath:'/legacy'})).python, undefined);
    assert.equal((await resolve({...config, python:'/custom'})).python, '/custom');
    assert.equal((await resolve({...config, cwd:'/custom'})).cwd, '/custom');
    assert.equal((await resolve({...config, request:'attach'})).cwd, undefined);
  `);
});

for (const platform of ['darwin', 'linux', 'win32']) {
  test(`debugpy launches a workspace-relative virtual environment on ${platform}`, () => {
    workbench(`
      debuggersExtPoint.acceptUsers([debugpy]);
      const folder = { uri: URI.file('${platform === 'win32' ? 'C:' : ''}/Work/My Project') };
      const env = URI.joinPath(folder.uri, '.venv');
      const interpreter = URI.joinPath(env, '${platform === 'win32' ? 'Scripts' : 'bin'}', '${platform === 'win32' ? 'python.exe' : 'python'}');
      manager.fileService.stat = async uri => ({ isDirectory: uri.fsPath === env.fsPath });
      for (const value of ['\${workspaceFolder}/.venv', '.venv']) {
        manager.configurationService.inspect = () => ({ value, workspaceFolderValue: value });
        const config = { type: 'debugpy', request: 'launch', program: 'main.py' };
        const configuration = await manager.substituteVariables('debugpy', folder, config);
        assert.equal(configuration.python, interpreter.fsPath);
        assert.equal(config.python, undefined);
        const adapter = manager.createDebugAdapter({ configuration });
        await adapter.startSession();
        assert.equal(calls.at(-1).options.executable, interpreter.fsPath);
        await adapter.stopSession();
      }
    `, true, platform);
  });
}

test('explicit Python launch paths bypass the default and bare commands still use PATH', () => {
  workbench(`
    debuggersExtPoint.acceptUsers([python]);
    const folder = { uri: URI.file('/workspace') };
    const resolve = config => manager.substituteVariables('python', folder, { type: 'python', request: 'launch', ...config });
    const value = '\${workspaceFolder}/.venv';
    manager.configurationService.inspect = () => ({ value, workspaceValue: value });
    manager.fileService.stat = async () => ({ isDirectory: true });
    assert.deepEqual((await resolve({ python: ['/custom', '-X', 'utf8'] })).python, ['/custom', '-X', 'utf8']);
    assert.equal((await resolve({ pythonPath: '/legacy' })).python, undefined);
    manager.configurationService.inspect = () => ({ value: 'python3', userValue: 'python3' });
    assert.equal((await resolve({})).python, 'python3');
  `);
});

test('desktop refuses shell expansion and external terminal requests without executing them', () => {
  workbench(`
    debuggersExtPoint.acceptUsers([debugpy]);
    for (const request of [{kind:'external'}, {argsCanBeInterpretedByShell:true}]) {
      await assert.rejects(manager.runInTerminal('debugpy', {...request, args:['python', 'a & b']}, 'test'), /integratedTerminal/);
    }
    assert.equal(terminal.config, undefined);
  `);
});

test('native interpreter launch failures reach the debug dialog as an Error with the original reason', () => {
  workbench(`
    debuggersExtPoint.acceptUsers([python]);
    const adapter = manager.createDebugAdapter({configuration:{type:'python', python:'/missing/python'}});
    globalThis.__TAURI__.core.invoke = async () => { throw 'Failed to spawn debug adapter: No such file'; };
    await assert.rejects(adapter.startSession(), error => error instanceof Error && error.message.includes('No such file'));
    assert.equal(listeners.size, 0);
  `);
});

test('debugging uses the active Python extension selection before the initial default path', () => {
  workbench(`
    const { CommandsRegistry } = await import('./src/vs/platform/commands/common/commands.ts');
    debuggersExtPoint.acceptUsers([python, debugpy]);
    const folder = { uri: URI.file('/work/my project') };
    const active = URI.joinPath(folder.uri, '.venv', 'bin', 'python').fsPath;
    const resolve = config => manager.substituteVariables('debugpy', folder, { type: 'debugpy', request: 'launch', ...config });
    manager.configurationService.inspect = () => ({ value: 'python3', userValue: 'python3' });
    const command = CommandsRegistry.registerCommand('python.interpreterPath', () => {});
    const requests = [];
    manager.commandService = { async executeCommand(name, args) {
      requests.push([name, args]);
      return '"' + active + '"';
    } };
    assert.equal((await resolve({})).python, active);
    assert.equal((await resolve({ python: '/explicit' })).python, '/explicit');
    assert.equal((await resolve({ pythonPath: '/legacy' })).python, undefined);
    assert.deepEqual(requests, [['python.interpreterPath', { workspaceFolder: folder.uri.fsPath, type: 'debugpy' }]]);
    manager.commandService.executeCommand = async () => { throw new Error('host disconnected'); };
    assert.equal((await resolve({})).python, 'python3');
    manager.commandService.executeCommand = async () => 'python';
    assert.equal((await resolve({})).python, 'python3');
    command.dispose();
  `, true, 'linux');
});
