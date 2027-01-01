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

test('extension shell and process tasks are discoverable, executable and end once', () =>
  probe(async (v, call, events, assert) => {
    const task = new v.Task(
      { type: 'demo' },
      v.TaskScope.Workspace,
      'build',
      'Demo',
      new v.ShellExecution('echo', ['ok'], { cwd: '/tmp' }),
      ['$tsc']
    );
    const provider = v.tasks.registerTaskProvider('demo', { provideTasks: () => [task] });
    assert.equal(events[0].action, 'taskProvider');
    const handle = events[0].handle;
    const list = await call('provideTasks', { handle });
    assert.equal(list[0].execution.command, 'echo');
    assert.deepEqual(list[0].execution.args, ['ok']);
    const seen = [];
    v.tasks.onDidEndTaskProcess(e => seen.push(e.exitCode));
    v.tasks.onDidEndTask(e => seen.push(e.execution.task.name));
    const ex = await v.tasks.executeTask(task);
    const msg = events.find(e => e.action === 'executeTask');
    assert.equal(msg.windowId, 'win');
    assert.equal(msg.task.execution.options.cwd, '/tmp');
    ex.terminate();
    assert.equal(events.at(-1).action, 'terminateTask');
    await call('taskEvent', { id: msg.id, kind: 'processEnded', exitCode: 7 });
    await call('taskEvent', { id: msg.id, kind: 'end' });
    await call('taskEvent', { id: msg.id, kind: 'end' });
    assert.deepEqual(seen, [7, 'build']);
    assert.deepEqual(v.tasks.taskExecutions, []);
    provider.dispose();
    assert.equal(events.at(-1).action, 'unregister');
    await assert.rejects(call('provideTasks', { handle }));
  }));

test('debug factories resolve dynamically and focus follows actual sessions', () =>
  probe(async (v, call, events, assert, host) => {
    const reg = v.debug.registerDebugAdapterDescriptorFactory('demo', {
      createDebugAdapterDescriptor: s => new v.DebugAdapterExecutable('bin', [s.configuration.program])
    });
    const session = { id: 'a', name: 'A', type: 'demo', configuration: { program: 'demo.ts' } };
    assert.equal(events[0]?.action, 'debugFactory');
    const handle = events[0].handle;
    const descriptor = await call('debugDescriptor', { session, handle });
    assert.deepEqual(descriptor.args, ['demo.ts']);
    const seen = [];
    v.debug.onDidStartDebugSession(s => seen.push(s.id));
    v.debug.onDidTerminateDebugSession(s => seen.push(s.id));
    await call('debugSession', { kind: 'start', session });
    await host.handleMessage({ id: 2, type: 'debugFocus', params: { session, threadId: 3 } });
    assert.equal(v.debug.activeDebugSession.id, 'a');
    assert.equal(v.debug.activeDebugSession.configuration.program, 'demo.ts');
    await call('debugSession', { kind: 'end', session });
    assert.equal(v.debug.activeDebugSession, undefined);
    assert.deepEqual(seen, ['a', 'a']);
    reg.dispose();
    await assert.rejects(call('debugDescriptor', { session, handle }));
  }));

test('testing controller provides hierarchical items and reports failures, cancellation and disposal', () =>
  probe(async (v, call, events, assert) => {
    const c = v.tests.createTestController('test', 'Tests');
    const suite = c.createTestItem('s', 'suite');
    const child = c.createTestItem('item', 'nested', v.Uri.file('/repo/a.py'));
    suite.children.add(child);
    c.items.add(suite);
    const p = c.createRunProfile(
      'Run',
      v.TestRunProfileKind.Run,
      async (request, token) => {
        assert.equal(request.include[0], child);
        const run = c.createTestRun(request);
        run.started(child);
        run.appendOutput('out', undefined, child);
        run.failed(child, new v.TestMessage('bad'), 8);
        token.onCancellationRequested(() => run.end());
      },
      true
    );
    const snapshot = await call('snapshot');
    const tree = snapshot.find(r => r.action === 'testController');
    assert.equal(tree.items[1].label, 'nested');
    const id = tree.items[1].id;
    const run = call('runTests', {
      handle: tree.handle,
      runId: 'run',
      profileId: tree.profiles[0].profileId,
      include: [id]
    });
    await Bun.sleep(10);
    assert.equal(events.find(e => e.action === 'testState' && e.duration === 8)?.messages[0].message, 'bad');
    assert.ok(events.some(e => e.action === 'testOutput' && e.output === 'out'));
    await call('cancelTests', { runId: 'run' });
    await run;
    assert.equal(events.filter(e => e.action === 'testEnd').length, 1);
    p.dispose();
    c.dispose();
    assert.deepEqual(await call('snapshot'), []);
  }));

test('Bun worker and workbench route shell tasks, test results and inline debug requests through their real main-thread services', () =>
  probe(async (v, call, events, assert, host) => {
    globalThis.MouseEvent ??= class extends EventTarget {};
    const { ExtensionExecutionBridge } =
      await import('./src/vs/workbench/contrib/extensions/browser/extensionExecutionBridge.ts');
    const { Emitter, Event } = await import('./src/vs/base/common/event.ts');
    const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
    const { LiveTestResult } = await import('./src/vs/workbench/contrib/testing/common/testResult.ts');
    let tasks, controller, adapter, profile, taskRun;
    const taskChanges = new Emitter(),
      output = [];
    const test = Object.assign(Object.create(LiveTestResult.prototype), {
      addTask(t) {
        output.push(t.name);
      },
      markTaskComplete() {
        output.push('complete');
      },
      addTestChainToRun(id, chain) {
        output.push(chain.map(c => c.label).join('/'));
      },
      updateState(id, task, state) {
        output.push(state);
      },
      appendOutput(b) {
        output.push(b.toString());
      }
    });
    const disposable = { dispose() {} };
    const debug = {
      getModel: () => ({
        onDidChangeBreakpoints: Event.None,
        getBreakpoints: () => [],
        getFunctionBreakpoints: () => [],
        getDataBreakpoints: () => []
      }),
      onWillNewSession: Event.None,
      onDidNewSession: Event.None,
      onDidEndSession: Event.None,
      getViewModel: () => ({
        onDidFocusSession: Event.None,
        onDidFocusThread: Event.None,
        onDidFocusStackFrame: Event.None
      }),
      getAdapterManager: () => ({
        registerDebugAdapterFactory(types, value) {
          adapter = value;
          return disposable;
        }
      })
    };
    const fake = {
      MainThreadTask: [
        {
          onDidStateChange: taskChanges.event,
          registerTaskProvider(value) {
            tasks = value;
            return {
              dispose() {
                tasks = undefined;
              }
            };
          },
          async run(task) {
            taskRun = task;
          }
        },
        { getWorkspace: () => ({ folders: [] }) },
        {}
      ],
      MainThreadDebugService: [debug, {}],
      MainThreadTesting: [
        { asCanonicalUri: v => v },
        {
          registerExtHost: () => disposable,
          onDidCancelTestRun: Event.None,
          publishDiff() {},
          registerTestController(id, value) {
            controller = value;
            return disposable;
          }
        },
        {
          onDidChange: Event.None,
          addProfile(c, p) {
            profile = p;
          },
          removeProfile() {}
        },
        { getResult: () => test, onResultsChanged: Event.None }
      ]
    };
    const bridge = new ExtensionExecutionBridge(
      {
        windowId: 'win',
        send: ({ action, ...data }) => call(action, data),
        request: ({ action, ...data }) => call(action, data),
        reply() {}
      },
      { createInstance: (ctor, ctx) => new ctor(ctx, ...fake[ctor.name]) },
      { onWillExecuteCommand: Event.None },
      console,
      debug
    );
    host.on('event', e => {
      if (e.type === 'extensionExecution') bridge.accept(JSON.parse(JSON.stringify(e)));
    });
    const task = new v.Task(
      { type: 'local' },
      v.TaskScope.Workspace,
      'demo',
      'Demo',
      new v.ProcessExecution('example', ['a'])
    );
    const p = v.tasks.registerTaskProvider('local', { provideTasks: () => [task] });
    assert.equal((await tasks.provideTasks({})).tasks[0].command.name, 'example');
    await v.tasks.executeTask(task);
    assert.equal(taskRun.command.name, 'example');
    p.dispose();
    assert.equal(tasks, undefined);
    const c = v.tests.createTestController('t', 'Demo');
    const item = c.createTestItem('a', 'case');
    c.items.add(item);
    c.createRunProfile('Run', 1, req => {
      const run = c.createTestRun(req, 'unit');
      run.started(item);
      run.appendOutput('log');
      run.passed(item);
      run.end();
    });
    await Bun.sleep(5);
    const result = await controller.runTests(
      [{ testIds: ['t'], excludeExtIds: [], runId: 'r', controllerId: 't', profileId: profile.profileId }],
      CancellationToken.None
    );
    assert.ok(!result[0].error, result[0].error);
    assert.deepEqual(output, ['unit', 'Demo/case', 2, 'log', 3, 'complete']);
    const reply = new v.EventEmitter();
    let closed = false;
    v.debug.registerDebugAdapterDescriptorFactory('inline', {
      createDebugAdapterDescriptor: () =>
        new v.DebugAdapterInlineImplementation({
          onDidSendMessage: reply.event,
          handleMessage: m => reply.fire({ type: 'event', seq: 1, event: m.command }),
          dispose() {
            closed = true;
          }
        })
    });
    const da = adapter.createDebugAdapter({ getId: () => 's', name: 'Demo', configuration: { type: 'inline' } });
    let received;
    da.onMessage(m => (received = m.event));
    await da.startSession();
    da.sendMessage({ seq: 1, type: 'request', command: 'threads' });
    await Bun.sleep(5);
    assert.equal(received, 'threads');
    await da.stopSession();
    assert.ok(closed);
    bridge.dispose();
  }));

test('workers replay only live capabilities and cancel provider callbacks on owner removal', () =>
  probe(async (v, call, events, assert, host) => {
    let cancelled = false;
    host._activationContext.run({ id: 'demo.tool' }, () => {
      v.tasks.registerTaskProvider('demo', {
        provideTasks(token) {
          return new Promise(resolve =>
            token.onCancellationRequested(() => {
              cancelled = true;
              resolve([]);
            })
          );
        }
      });
    });
    const entry = (await call('snapshot'))[0];
    assert.equal(entry.owner, 'demo.tool');
    const pending = call('provideTasks', { handle: entry.handle, operationId: 1 });
    host._disposeExtensionRegistrations('demo.tool', {});
    assert.deepEqual(await pending, []);
    assert.equal(cancelled, true);
    assert.deepEqual(await call('snapshot'), []);
  }));

test('workbench breakpoint deltas and configuration resolution are reflected in the extension API', () =>
  probe(async (v, call, events, assert) => {
    const added = [];
    v.debug.onDidChangeBreakpoints(e => added.push(...e.added));
    await call('breakpointDelta', {
      added: [{ type: 'source', id: 'src', uri: v.Uri.file('/project/foo.ts'), line: 5, character: 2 }]
    });
    assert.equal(added[0].location.range.start.line, 5);
    assert.equal(v.debug.breakpoints[0].id, 'src');
    await call('breakpointDelta', { removed: ['src'] });
    assert.equal(v.debug.breakpoints.length, 0);
    v.debug.registerDebugConfigurationProvider('demo', {
      resolveDebugConfiguration(_folder, c) {
        return { ...c, program: 'project/foo.ts' };
      }
    });
    const config = await call('debugConfig', {
      method: 'resolve',
      handle: events.at(-1).handle,
      config: { type: 'demo' }
    });
    assert.equal(config.program, 'project/foo.ts');
  }));

test('cancellation completes a pending test run even when the profile did not await it', () =>
  probe(async (v, call, events, assert) => {
    const c = v.tests.createTestController('t', 'Test');
    let token;
    c.createRunProfile('run', 1, req => {
      token = c.createTestRun(req).token;
    });
    const r = (await call('snapshot'))[0];
    const pending = call('runTests', {
      handle: r.handle,
      runId: 'run',
      profileId: r.profiles[0].profileId,
      include: ['t'],
      operationId: 1
    });
    await Bun.sleep(1);
    c.dispose();
    await pending;
    assert.equal(token.isCancellationRequested, true);
    assert.equal(events.filter(e => e.action === 'testEnd').length, 1);
  }));

test('testing explorer filter attaches to the supplied parent and restores input and history', () =>
  probe(async (v, call, events, assert) => {
    const code = await Bun.file(
      './src/vs/workbench/contrib/codeEditor/browser/suggestEnabledInput/suggestEnabledInput.ts'
    ).text();
    const { code: body } = require('esbuild').transformSync(
      code.slice(code.indexOf('const INPUT_STYLES')).replaceAll('export class', 'class'),
      { loader: 'ts' }
    );
    const { Disposable } = await import('./src/vs/base/common/lifecycle.ts');
    const { Emitter } = await import('./src/vs/base/common/event.ts');
    const Input = new Function('Widget', 'Emitter', body + ';return ContextScopedSuggestEnabledInputWithHistory')(
      Disposable,
      Emitter
    );
    globalThis.HTMLElement = class extends EventTarget {
      setAttribute() {}
      appendChild(child) {
        this.child = child;
      }
    };
    globalThis.document = {
      createElement() {
        return new HTMLElement();
      }
    };
    const parent = new HTMLElement();
    const input = new Input({
      parent,
      history: ['old filter'],
      suggestOptions: { value: '@failed', placeholderText: 'find' }
    });
    assert.equal(typeof input.getHistory, 'function');
    assert.deepEqual(input.getHistory(), ['old filter']);
    assert.equal(parent.child.child.value, '@failed');
    assert.equal(parent.child.child.placeholder, 'find');
    input.addToHistory('new');
    input.getHistory().push('discard');
    assert.deepEqual(input.getHistory(), ['old filter', 'new']);
    input.dispose();
  }));
