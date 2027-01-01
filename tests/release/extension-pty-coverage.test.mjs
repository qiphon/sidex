import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function probe(fn) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync(
      [
        process.execPath,
        '-e',
        `
      import assert from 'node:assert/strict';
      const host = require('./src-tauri/extension-host/host.cjs');
      const v = require('vscode');
      const events = [];
      host._activeWindowId = 'win';
      const call = async (action, data = {}) => {
        const response = await host.handleMessage({id: 9, type: 'extensionExecution', params: {action, windowId: 'win', ...data}});
        if (response.error) throw new Error(response.error);
        return JSON.parse(JSON.stringify(response.result ?? null));
      };
      host.on('event', msg => {
        events.push(JSON.parse(JSON.stringify(msg)));
        if (msg.requestId) host.handleMessage({type:'messageResponse', params: {requestId: msg.requestId, value: true}});
      });
      try { await (${fn})(v, call, events, assert, host); process.exit(0); }
      catch(e) { console.error(e.stack); process.exit(1); }
    `
      ],
      { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root }, timeout: 5000 }
    );
    assert.equal(child.exitCode, 0, child.stderr.toString());
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}

test('CustomExecution runs a resolved task through MainThreadTask and the existing terminal channel', () =>
  probe(async (v, call, events, assert, host) => {
    globalThis.MouseEvent ??= class extends EventTarget {};
    const { ExtensionExecutionBridge } = await import('./src/vs/workbench/contrib/extensions/browser/extensionExecutionBridge.ts');
    const { DesktopTerminalBridge } = await import('./src/vs/workbench/contrib/extensions/browser/desktopTerminalBridge.ts');
    const { Emitter, Event } = await import('./src/vs/base/common/event.ts');
    const { TaskEvent, TaskEventKind } = await import('./src/vs/workbench/contrib/tasks/common/tasks.ts');
    const changes = new Emitter();
    let provider;
    const taskService = {
      onDidStateChange: changes.event,
      registerTaskProvider(value) { provider = value; return { dispose() {} }; }
    };
    const rpc = ({ action, ...msg }) => call(action, msg);
    const bridge = new ExtensionExecutionBridge(
      { windowId: 'win', send: rpc, request: rpc },
      { createInstance: (ctor, ctx) => ctor.name === 'MainThreadTask'
        ? new ctor(ctx, taskService, { getWorkspace: () => ({ folders: [] }) }, { resolveAsync: async () => ({type:'demo', root:'/repo'}) })
        : { dispose() {} } },
      { onWillExecuteCommand: Event.None }, console, { getViewModel: () => ({}) }
    );
    const terminals = { instances: [], onDidCreateInstance: Event.None, onDidChangeActiveInstance: Event.None };
    const desktop = new DesktopTerminalBridge(terminals, 'win', msg =>
      host.handleMessage({ type: 'terminalEvent', params: { ...msg, windowId: 'win' } }));
    host.on('event', e => {
      if (e.type === 'extensionExecution') bridge.accept(JSON.parse(JSON.stringify(e)));
      if (e.type.startsWith('terminalPty')) desktop.ptyMessage(e);
    });
    const write = new v.EventEmitter();
    const close = new v.EventEmitter();
    const log = [];
    const task = new v.Task({ type: 'demo', root: '${workspaceFolder}' }, v.TaskScope.Workspace, 'build', 'demo',
      new v.CustomExecution(async def => {
        log.push(def.root);
        return {
          onDidWrite: write.event, onDidClose: close.event,
          open(size) { log.push(size.columns); write.fire('ready'); },
          setDimensions(size) { log.push(size.rows); },
          handleInput(data) { log.push(data); close.fire(42); },
          close() { log.push('closed'); }
        };
      }));
    const reg = v.tasks.registerTaskProvider('demo', { provideTasks: () => [task] });
    const [workbenchTask] = (await provider.provideTasks({})).tasks;
    assert.ok(workbenchTask, 'CustomExecution tasks must not be filtered at discovery');
    const pty = DesktopTerminalBridge.createTaskPty(terminals, 12, 100, 24);
    pty.onProcessData(value => log.push(value));
    pty.onProcessExit(code => log.push(code));
    await pty.start();
    changes.fire(TaskEvent.start(workbenchTask, 12, new Map()));
    await Bun.sleep(10);
    assert.strictEqual(v.tasks.taskExecutions[0].task.execution, task.execution);
    pty.resize(120, 40);
    pty.input('x');
    assert.deepEqual(log, ['/repo', 100, 'ready', 40, 'x', 42]);
    write.fire('late');
    assert.equal(log.at(-1), 42);
    changes.fire(TaskEvent.general(TaskEventKind.End, workbenchTask));
    await Bun.sleep(5);
    assert.deepEqual(v.tasks.taskExecutions, []);
    reg.dispose();
    desktop.dispose();
    bridge.dispose();
  }));

test('CustomExecution handles late terminal creation, failed callbacks and cancellation in the owning window', () =>
  probe(async (v, call, events, assert, host) => {
    const delayed = Promise.withResolvers();
    let closed = 0;
    const custom = new v.CustomExecution(async () => delayed.promise);
    const task = new v.Task({ type: 'demo' }, v.TaskScope.Workspace, 'custom', 'demo', custom);
    const execution = await v.tasks.executeTask(task);
    const sent = events.find(e => e.action === 'executeTask');
    assert.equal(sent.task.execution.customExecution, 'customExecution');
    const id = sent.id;
    const open = terminal => host.handleMessage({type:'terminalEvent', params: {
      windowId:'win', terminalId:'task-win-' + terminal, action:'open', columns:90, rows:30
    }});
    const first = call('taskEvent', { kind:'start', id, terminalId: 8, task:sent.task });
    await open(8);
    execution.terminate();
    await call('taskEvent', { kind:'end', id });
    delayed.resolve({ onDidWrite: new v.EventEmitter().event, open() { throw Error('already closed'); }, close() { closed++; } });
    await first;
    assert.equal(closed, 1);
    const second = new v.Task({type:'demo'}, v.TaskScope.Workspace, 'other', 'demo',
      new v.CustomExecution(async () => { throw Error('failure'); }));
    await v.tasks.executeTask(second);
    const retry = events.findLast(e => e.action === 'executeTask');
    await call('taskEvent', { kind:'start', id:retry.id, terminalId: 9, task:retry.task });
    await open(9);
    const exits = events.filter(e => e.type === 'terminalPtyExit' && e.terminalId === 'task-win-9');
    assert.equal(exits.length, 1);
    assert.equal(exits[0].code, 1);
    assert.equal(exits[0].windowId, 'win');
  }));

test('coverage summaries and lazy branch and per-test details survive test completion until disposal', () =>
  probe(async (v, call, events, assert) => {
    const c = v.tests.createTestController('demo', 'Demo');
    const item = c.createTestItem('id', 'test');
    c.items.add(item);
    const pos = new v.Position(3, 2);
    const statement = new v.StatementCoverage(2, pos, [new v.BranchCoverage(0, new v.Range(3,2,3,6), 'other')]);
    const report = v.FileCoverage.fromDetails(v.Uri.file('/src/a.ts'), [statement]);
    report.includesTests = [item];
    let disposed = 0, run;
    const p = c.createRunProfile('Cover', v.TestRunProfileKind.Coverage, request => {
      run = c.createTestRun(request);
      run.onDidDispose(() => disposed++);
      run.passed(item, 8);
      run.addCoverage(report);
      run.end();
    });
    p.loadDetailedCoverage = (r, file, token) => {
      assert.equal(r, run);
      assert.equal(file, report);
      assert.equal(token.isCancellationRequested, false);
      return [statement];
    };
    p.loadDetailedCoverageForTest = (r, file, t) => {
      assert.equal(t, item);
      return [new v.DeclarationCoverage('function', true, pos)];
    };
    const [tree] = await call('snapshot');
    await call('runTests', { handle:tree.handle, runId:'r', include:['demo'], profileId:tree.profiles[0].profileId });
    assert.equal(disposed, 0);
    const { coverage } = events.find(e => e.action === 'testCoverage');
    assert.deepEqual(coverage.statement, { covered: 1, total: 1 });
    assert.deepEqual(coverage.branch, { covered: 0, total: 1 });
    assert.deepEqual(coverage.testIds, ['demo\0id']);
    const details = args => call('coverageDetails', {coverageId:coverage.id, ...args});
    assert.deepEqual(await details({windowId:'other'}), []);
    const [line] = await details();
    assert.deepEqual(line.location, { lineNumber:4, column:3 });
    assert.deepEqual(line.branches, [{count:0, label:'other', location:{startLineNumber:4,startColumn:3,endLineNumber:4,endColumn:7}}]);
    assert.equal((await details({testId:'demo\0id'}))[0].name, 'function');
    await call('disposeTestRun', {runId:'r'});
    assert.equal(disposed, 1);
    assert.deepEqual(await details(), []);
    c.dispose();
  }));

test('workbench coverage requests preserve controller state, profile defaults and disposal', () =>
  probe(async (v, call, events, assert, host) => {
    globalThis.MouseEvent ??= class extends EventTarget {};
    const { ExtensionTestBridge } = await import('./src/vs/workbench/contrib/extensions/browser/extensionTestBridge.ts');
    const { Event, Emitter } = await import('./src/vs/base/common/event.ts');
    const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
    const { LiveTestResult } = await import('./src/vs/workbench/contrib/testing/common/testResult.ts');
    const { observableValue } = await import('./src/vs/base/common/observable.ts');
    const { URI } = await import('./src/vs/base/common/uri.ts');
    const onResults = new Emitter();
    let controller, profile, proxy;
    const disposable = { dispose() {} };
    const result = Object.assign(Object.create(LiveTestResult.prototype), {
      id:'r',
      tasks: [],
      addTask(task) { this.tasks.push({...task, coverage: observableValue('test', undefined)}); },
      markTaskComplete() {},
      addTestChainToRun() {}
    });
    const rpc = ({action, ...args}) => call(action, args);
    const bridge = new ExtensionTestBridge({
      createInstance(ctor, ctx) {
        proxy = ctx.getProxy();
        return new ctor(ctx,
          { asCanonicalUri: uri => uri, extUri: { ignorePathCasing: () => false } },
          { registerExtHost: () => disposable, onDidCancelTestRun: Event.None, publishDiff() {},
            registerTestController(id, value) { controller = value; return disposable; } },
          { onDidChange: Event.None, addProfile(c, p) { profile = p; }, updateProfile() {}, removeProfile() {} },
          { getResult: () => result, onResultsChanged: onResults.event });
      }
    }, { windowId:'win', send:rpc }, rpc);
    host.on('event', msg => {
      if (msg.type !== 'extensionExecution') return;
      const event = JSON.parse(JSON.stringify(msg));
      if (msg.action === 'testController') bridge.update(event);
      else bridge.event(event);
    });
    const c = v.tests.createTestController('c', 'coverage');
    const uri = v.Uri.file('/lib/test.ts');
    const item = c.createTestItem('case', 'case', uri);
    c.items.add(item);
    let removed = false;
    const changes = [];
    const p = c.createRunProfile('Coverage', v.TestRunProfileKind.Coverage, req => {
      const run = c.createTestRun(req);
      run.onDidDispose(() => { removed = true; });
      run.addCoverage(new v.FileCoverage(uri, new v.TestCoverageCount(1, 2), undefined, undefined, [item]));
      run.end();
    });
    p.loadDetailedCoverage = () => [new v.StatementCoverage(true, new v.Position(2, 2))];
    p.onDidChangeDefault(value => changes.push(value));
    await Bun.sleep(5);
    const profileId = profile.profileId;
    await proxy.$setDefaultRunProfiles({ c: [profileId] });
    assert.deepEqual(changes, [true]);
    const [response] = await controller.runTests([{ controllerId:'c', runId:'r', profileId, testIds:['c'] }], CancellationToken.None);
    assert.ok(!response.error, response.error);
    const report = result.tasks[0].coverage.get().getUri(URI.file(uri.fsPath));
    assert.equal(report.statement.covered, 1);
    assert.equal((await report.details(CancellationToken.None))[0].location.lineNumber, 3);
    assert.equal(removed, false);
    onResults.fire({removed:[result]});
    await Bun.sleep(5);
    assert.equal(removed, true);
    bridge.dispose();
  }));

test('extension environment collections merge into desktop terminals, scope by folder and persist only via the workspace service', () =>
  probe(async (v, call, events, assert, host) => {
    globalThis.MouseEvent ??= class extends EventTarget {};
    const { Event } = await import('./src/vs/base/common/event.ts');
    const { DesktopTerminalBridge } = await import('./src/vs/workbench/contrib/extensions/browser/desktopTerminalBridge.ts');
    const { EnvironmentVariableService } = await import('./src/vs/workbench/contrib/terminal/common/environmentVariableService.ts');
    const disk = new Map();
    const storage = {get:key => disk.get(key), store:(key,value) => disk.set(key,value), remove:key => disk.delete(key)};
    const extension = {identifier:{value:'fixture.demo'}};
    const service = () => new EnvironmentVariableService({
      onDidChangeExtensions:Event.None, extensions:[extension], whenInstalledExtensionsRegistered:async () => {}
    }, storage);
    const desktop = service();
    const open = (windowId, snapshot) => {
      host._activeWindowId = windowId;
      host.handleMessage({type:'initialize', params:{
        windowId, workspaceId:'multi', workspaceFolders:['/left','/right'], environmentVariableCollections:snapshot
      }});
    };
    open('win', []);
    const create = id => host._createExtensionContext(id, {extensionPath:process.env.SIDEX_BUN_SHIM_DIR, manifest:{}}).environmentVariableCollection;
    const env = create('fixture.demo');
    const left = v.workspace.workspaceFolders[0];
    const right = v.workspace.workspaceFolders[1];
    host.on('event', msg => {
      if (msg.type === 'terminalEnvironment') DesktopTerminalBridge.acceptEnvironment(desktop, JSON.parse(JSON.stringify(msg)));
    });
    env.prepend('PATH', '/tools:');
    assert.equal(env.get('PATH')?.value, '/tools:');
    const scoped = env.getScoped({workspaceFolder:left});
    scoped.description = new v.MarkdownString('Python\n\nDetails');
    scoped.replace('VIRTUAL_ENV', '/left/.venv');
    env.append('SHELL_ONLY', ':bin', { applyAtShellIntegration:true });
    assert.throws(() => env.append('X', 'bad', {applyAtProcessCreation:false}), /apply/i);
    const keys = [];
    scoped.forEach((variable, mutator, owner) => {
      keys.push(variable);
      assert.equal(owner, scoped);
      assert.equal(mutator.type, v.EnvironmentVariableMutatorType.Replace);
    });
    assert.deepEqual(keys, ['VIRTUAL_ENV']);
    assert.deepEqual([...env].map(([key]) => key), ['PATH', 'SHELL_ONLY']);
    assert.equal(create('fixture.other').get('PATH'), undefined);
    const merged = async folder => {
      const result = {PATH:'/usr/bin'};
      await desktop.mergedCollection.applyToProcessEnvironment(result, {workspaceFolder:folder});
      return result;
    };
    assert.equal((await merged(left)).VIRTUAL_ENV, '/left/.venv');
    assert.equal((await merged(right)).VIRTUAL_ENV, undefined);
    assert.equal((await merged(right)).PATH, '/tools:/usr/bin');
    assert.equal((await merged(left)).SHELL_ONLY, undefined);
    assert.ok((await merged(left)).VSCODE_ENV_APPEND.includes('SHELL_ONLY='));
    desktop._persistCollections();
    const restored = service();
    open('other', []);
    assert.equal(env.get('PATH'), undefined);
    open('restored', JSON.parse(JSON.stringify(DesktopTerminalBridge.environmentSnapshot(restored))));
    assert.equal(scoped.get('VIRTUAL_ENV').value, '/left/.venv');
    assert.equal(scoped.description, 'Python');
    env.persistent = false;
    desktop._persistCollections();
    assert.equal(events.at(-1).windowId, 'restored');
    assert.deepEqual(DesktopTerminalBridge.environmentSnapshot(desktop), []);
    assert.ok(!JSON.stringify([...disk]).includes('/tools:'));
    scoped.clear();
    assert.equal(scoped.get('VIRTUAL_ENV'), undefined);
    assert.equal(env.get('PATH').value, '/tools:');
    env.delete('PATH');
    assert.equal(env.get('PATH'), undefined);
    env.clear();
    assert.equal(desktop.collections.size, 0);
    desktop.dispose();
    restored.dispose();
  }));

test('matching custom tasks in two shared windows keep separate callbacks and use the originating terminal service', () =>
  probe(async (v, call, events, assert, host) => {
    const seen = [];
    const provider = v.tasks.registerTaskProvider('demo', {
      provideTasks() {
        const source = host._contextStorage.windowId;
        return [new v.Task({type:'demo'}, v.TaskScope.Workspace, 'build', 'demo',
          new v.CustomExecution(async () => {
            seen.push(source);
            return { onDidWrite:new v.EventEmitter().event, open() {}, close() {} };
          }))];
      }
    });
    const handle = events[0].handle;
    const [first] = await call('provideTasks', {handle, windowId:'one'});
    const [second] = await call('provideTasks', {handle, windowId:'two'});
    assert.notEqual(first._id, second._id);
    await call('taskEvent', {kind:'start', terminalId:1, windowId:'one', id:first._id, task:first});
    await call('taskEvent', {kind:'start', terminalId:1, windowId:'two', id:second._id, task:second});
    assert.deepEqual(seen, ['one','two']);
    for (const [windowId, task] of [['one', first], ['two', second]]) {
      await call('taskEvent', {kind:'end', windowId, id:task._id});
    }
    provider.dispose();
    assert.deepEqual(v.tasks.taskExecutions, []);
  }));
