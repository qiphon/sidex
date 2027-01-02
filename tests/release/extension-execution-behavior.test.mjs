import assert from 'node:assert/strict';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Use the same vscode import and JSON boundaries as an extension. Each case gets
// a fresh host so pending requests, registrations and window focus cannot leak.
function probe(run) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      const host = require('./src-tauri/extension-host/host.cjs');
      const v = require('vscode');
      host._activeWindowId = 'main';
      const events = [];
      const replies = {};
      const wire = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
      const call = async (action, params = {}) => {
        const result = await host.handleMessage({ type: 'extensionExecution', id: 1, params: wire({ action, windowId: 'main', ...params }) });
        if (result.error) throw new Error(result.error);
        return wire(result.result);
      };
      host.on('event', async message => {
        const event = wire(message);
        events.push(event);
        if (event.requestId != null) {
          const answer = replies[event.action ?? event.type];
          const value = answer ? await answer(event) : true;
          await host.handleMessage({ type: 'messageResponse', params: { requestId: event.requestId, value: wire(value) } });
        }
      });
      try {
        await (${run})({ assert, host, v, events, call, replies });
        process.exit(0);
      } catch (error) { console.error(error.stack); process.exit(1); }
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root }, timeout: 4500 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}

apiCase([
  'Task.constructor', 'Task.constructor#2', 'Task.definition', 'Task.scope', 'Task.name', 'Task.source', 'Task.execution',
  'Task.detail', 'Task.problemMatchers', 'Task.group', 'Task.presentationOptions', 'Task.runOptions',
  'Task.isBackground', 'TaskScope.Global', 'TaskScope.Workspace', 'TaskGroup.id', 'TaskGroup.Build',
  'TaskGroup.Clean', 'TaskGroup.Rebuild', 'TaskGroup.Test', 'TaskGroup.isDefault',
  'ShellExecution.constructor', 'ShellExecution.constructor#2', 'ShellExecution.command', 'ShellExecution.args', 'ShellExecution.options',
  'ShellExecution.commandLine', 'ProcessExecution.constructor', 'ProcessExecution.constructor#2', 'ProcessExecution.process', 'ProcessExecution.args',
  'ProcessExecution.options', 'tasks.registerTaskProvider', 'tasks.fetchTasks', 'TaskProvider.provideTasks',
  'TaskProvider.resolveTask', 'TaskFilter.type', 'TaskFilter.version', 'TaskDefinition.type',
  'TaskPresentationOptions.focus', 'RunOptions.reevaluateOnRerun', 'ProcessExecutionOptions.cwd', 'ShellExecutionOptions.cwd'
], 'task providers retain execution overloads, filters and metadata after a workbench round trip', () =>
  probe(async ({ assert, v, events, call, replies }) => {
    const shell = new v.ShellExecution('echo hello', { cwd: '/old' });
    assert.equal(shell.command, '');
    assert.deepEqual(shell.args, []);
    const process = new v.ProcessExecution('make', { cwd: '/old' });
    assert.deepEqual([process.args, process.options.cwd], [[], '/old']);
    const legacy = new v.Task({ type: 'legacy' }, 'greet', 'example', shell, '$gcc');
    assert.equal(legacy.name, 'greet');
    assert.equal(legacy.source, 'example');
    assert.equal(legacy.scope, undefined);
    assert.equal(legacy.execution.commandLine, 'echo hello');
    assert.equal(legacy.execution.options.cwd, '/old');
    assert.deepEqual(legacy.problemMatchers, ['$gcc']);
    assert.deepEqual([v.TaskScope.Global, v.TaskScope.Workspace], [1, 2]);
    assert.deepEqual([v.TaskGroup.Build, v.TaskGroup.Clean, v.TaskGroup.Rebuild, v.TaskGroup.Test].map(g => g.id),
      ['build', 'clean', 'rebuild', 'test']);
    const task = new v.Task({ type: 'demo' }, v.TaskScope.Workspace, 'build', 'example',
      new v.ShellExecution('echo', ['hello world'], { cwd: '/tmp' }), '$tsc');
    task.detail = 'compile';
    task.group = { id: v.TaskGroup.Build.id, isDefault: false };
    task.presentationOptions = { focus: true };
    task.runOptions = { reevaluateOnRerun: false };
    task.isBackground = true;
    const provider = v.tasks.registerTaskProvider('demo', {
      provideTasks(token) { assert.equal(token.isCancellationRequested, false); return [task]; },
      resolveTask(value, token) {
        assert.equal(token.isCancellationRequested, false);
        assert.equal(value.definition.type, 'demo');
        value.execution = new v.ProcessExecution('bun', ['run', 'check'], { cwd: '/project' });
        return value;
      }
    });
    const { handle } = events.at(-1);
    const [dto] = await call('provideTasks', { handle });
    const resolved = await call('resolveTask', { handle, task: dto });
    replies.fetchTasks = ({ filter }) => {
      assert.deepEqual(filter, { type: 'demo', version: '2.0.0' });
      return [dto, resolved];
    };
    const [first, second] = await v.tasks.fetchTasks({ type: 'demo', version: '2.0.0' });
    assert.ok(first instanceof v.Task && first.execution instanceof v.ShellExecution);
    assert.deepEqual([first.execution.command, first.execution.args, first.execution.options.cwd], ['echo', ['hello world'], '/tmp']);
    assert.deepEqual([first.group.id, first.group.isDefault, first.detail, first.isBackground], ['build', false, 'compile', true]);
    assert.deepEqual(first.presentationOptions, { focus: true });
    assert.deepEqual(first.runOptions, { reevaluateOnRerun: false });
    assert.deepEqual(first.problemMatchers, ['$tsc']);
    assert.ok(second.execution instanceof v.ProcessExecution);
    assert.deepEqual([second.execution.process, second.execution.args, second.execution.options.cwd], ['bun', ['run', 'check'], '/project']);
    provider.dispose();
    await assert.rejects(call('provideTasks', { handle }), /no longer registered/);
  }));

apiCase([
  'tasks.executeTask', 'tasks.taskExecutions', 'tasks.onDidStartTask', 'tasks.onDidEndTask',
  'tasks.onDidStartTaskProcess', 'tasks.onDidEndTaskProcess', 'TaskExecution.task', 'TaskExecution.terminate',
  'TaskStartEvent.execution', 'TaskEndEvent.execution', 'TaskProcessStartEvent.execution',
  'TaskProcessStartEvent.processId', 'TaskProcessEndEvent.execution', 'TaskProcessEndEvent.exitCode'
], 'a task finishing before executeTask replies is never resurrected', () =>
  probe(async ({ assert, v, call, replies, events }) => {
    const seen = [];
    v.tasks.onDidStartTask(e => seen.push(['start', e.execution]));
    v.tasks.onDidStartTaskProcess(e => seen.push([e.processId, e.execution]));
    v.tasks.onDidEndTaskProcess(e => seen.push([e.exitCode, e.execution]));
    v.tasks.onDidEndTask(e => seen.push(['end', e.execution]));
    replies.executeTask = async ({ task }) => {
      const id = 'resolved-id';
      await call('taskEvent', { kind: 'start', id, task });
      assert.deepEqual(v.tasks.taskExecutions, [seen[0][1]]);
      seen[0][1].terminate();
      assert.equal(events.at(-1).action, 'terminateTask');
      assert.equal(events.at(-1).id, id);
      await call('taskEvent', { kind: 'processStarted', execution: { id }, processId: 430 });
      await call('taskEvent', { kind: 'processEnded', execution: { id }, exitCode: 7 });
      await call('taskEvent', { kind: 'end', id });
      return { id };
    };
    const task = new v.Task({ type: 'demo' }, v.TaskScope.Global, 'fast', 'example', new v.ProcessExecution('true'));
    const result = await v.tasks.executeTask(task);
    assert.equal(result.task.name, 'fast');
    assert.deepEqual(seen.map(x => x[0]), ['start', 430, 7, 'end']);
    assert.ok(seen.every(x => x[1] === result));
    assert.deepEqual(v.tasks.taskExecutions, []);
    result.terminate();
    assert.equal(events.filter(e => e.action === 'terminateTask').length, 1);
  }));

apiCase(['debug.asDebugSourceUri'], 'DAP source references use debug URIs while local file paths stay local', () =>
  probe(({ assert, v }) => {
    const ref = v.debug.asDebugSourceUri({ sourceReference: 7, path: '/库/foo #1.js' }, { id: 's1' });
    assert.equal(ref.scheme, 'debug');
    assert.equal(ref.path, '/库/foo #1.js');
    assert.equal(ref.query, 'session=s1&ref=7');
    assert.equal(v.debug.asDebugSourceUri({ sourceReference: 12 }).query, 'ref=12');
    assert.equal(v.debug.asDebugSourceUri({ path: '/foo.js', sourceReference: 0 }).scheme, 'file');
    assert.throws(() => v.debug.asDebugSourceUri({}), /sourceReference/);
  }));

apiCase([
  'debug.addBreakpoints', 'debug.removeBreakpoints', 'debug.breakpoints', 'debug.onDidChangeBreakpoints',
  'SourceBreakpoint.constructor', 'SourceBreakpoint.location', 'FunctionBreakpoint.constructor', 'FunctionBreakpoint.functionName',
  'Breakpoint.id', 'Breakpoint.condition', 'Breakpoint.enabled', 'Breakpoint.hitCondition', 'Breakpoint.logMessage',
  'BreakpointsChangeEvent.added', 'BreakpointsChangeEvent.removed', 'BreakpointsChangeEvent.changed'
], 'breakpoint identity survives deltas and duplicate additions and removals are silent', () =>
  probe(async ({ assert, v, call, events }) => {
    const loc = new v.Location(v.Uri.file('/src.ts'), new v.Position(1, 0));
    const point = new v.SourceBreakpoint(loc, false, 'x > 0', '2', 'trace');
    const fn = new v.FunctionBreakpoint('main');
    assert.ok(point instanceof v.Breakpoint && fn instanceof v.Breakpoint);
    assert.equal(point.location, loc);
    assert.deepEqual([point.enabled, point.condition, point.hitCondition, point.logMessage], [false, 'x > 0', '2', 'trace']);
    assert.equal(fn.functionName, 'main');
    assert.ok(fn.id && fn.id !== point.id);
    const changes = [];
    v.debug.onDidChangeBreakpoints(e => changes.push(e));
    v.debug.addBreakpoints([point, point, fn]);
    v.debug.addBreakpoints([fn]);
    assert.deepEqual(v.debug.breakpoints, [point, fn]);
    assert.deepEqual(changes[0].added, [point, fn]);
    assert.equal(events.filter(e => e.action === 'debugBreakpoints').length, 1);
    await call('breakpointDelta', { changed: [{ type: 'function', id: fn.id, functionName: 'main2', enabled: true }] });
    assert.equal(changes[1].changed[0], fn);
    assert.equal(fn.functionName, 'main2');
    v.debug.removeBreakpoints([point, point]);
    v.debug.removeBreakpoints([point]);
    assert.deepEqual(changes[2].removed, [point]);
    assert.equal(changes.length, 3);
    assert.deepEqual(v.debug.breakpoints, [fn]);
  }));

apiCase([
  'debug.startDebugging', 'debug.stopDebugging', 'debug.activeDebugSession', 'debug.onDidChangeActiveDebugSession',
  'debug.onDidStartDebugSession', 'debug.onDidTerminateDebugSession', 'debug.onDidReceiveDebugSessionCustomEvent',
  'debug.activeStackItem', 'debug.onDidChangeActiveStackItem', 'DebugStackFrame.session', 'DebugStackFrame.threadId',
  'DebugStackFrame.frameId', 'DebugThread.threadId', 'DebugThread.session', 'DebugSession.id', 'DebugSession.name',
  'DebugSession.type', 'DebugSession.parentSession', 'DebugSession.configuration', 'DebugSession.customRequest',
  'DebugSession.getDebugProtocolBreakpoint', 'DebugSessionCustomEvent.session', 'DebugSessionCustomEvent.event',
  'DebugSessionCustomEvent.body', 'debug.activeDebugConsole', 'DebugConsole.append', 'DebugConsole.appendLine'
], 'debug focus, DAP requests, console and custom events retain the registered session', () =>
  probe(async ({ assert, v, host, events, call, replies }) => {
    const parent = { id: 'parent', name: 'Parent', type: 'example' };
    const cfg = { type: 'example', request: 'launch', name: 'App' };
    const child = { id: 'child', name: 'App', type: 'example', parent: parent.id, configuration: cfg };
    assert.equal(await v.debug.startDebugging(undefined, cfg, { parentSession: parent }), true);
    assert.equal(events.at(-1).parentSessionId, parent.id);
    const starts = [], active = [], frames = [], custom = [], ends = [];
    v.debug.onDidStartDebugSession(session => starts.push(session));
    v.debug.onDidChangeActiveDebugSession(session => active.push(session));
    v.debug.onDidChangeActiveStackItem(frame => frames.push(frame));
    v.debug.onDidReceiveDebugSessionCustomEvent(event => custom.push(event));
    v.debug.onDidTerminateDebugSession(session => ends.push(session));
    await call('debugSession', { kind: 'start', session: parent });
    await call('debugSession', { kind: 'start', session: child });
    const focus = params => host.handleMessage({ id: 2, type: 'debugFocus', params });
    await focus({ session: child, threadId: 4 });
    const session = v.debug.activeDebugSession;
    assert.equal(starts[1], session);
    assert.equal(session.parentSession, starts[0]);
    assert.deepEqual([session.id, session.name, session.type, session.configuration], ['child', 'App', 'example', cfg]);
    assert.ok(frames[0] instanceof v.DebugThread);
    assert.equal(frames[0].threadId, 4);
    assert.equal(frames[0].session, session);
    await focus({ session: child, threadId: 4, frameId: 0 });
    assert.ok(frames[1] instanceof v.DebugStackFrame);
    assert.equal(v.debug.activeStackItem, frames[1]);
    assert.deepEqual([frames[1].threadId, frames[1].frameId], [4, 0]);
    assert.equal(frames[1].session, session);
    await call('debugSession', { kind: 'custom', session: child.id, event: { event: 'progress', body: 42 } });
    assert.equal(custom[0].session, session);
    assert.deepEqual([custom[0].event, custom[0].body], ['progress', 42]);
    replies.debugRequest = msg => [msg.id, msg.command, msg.args];
    replies.debugBreakpoint = msg => ({ id: msg.breakpointId });
    assert.deepEqual(await session.customRequest('test', { line: 3 }), ['child', 'test', { line: 3 }]);
    assert.deepEqual(await session.getDebugProtocolBreakpoint({ id: 'bp' }), { id: 'bp' });
    v.debug.activeDebugConsole.append('a');
    v.debug.activeDebugConsole.appendLine('b');
    assert.deepEqual(events.filter(e => e.action === 'debugConsole').map(e => e.value), ['a', 'b\n']);
    await v.debug.stopDebugging(session);
    assert.equal(events.at(-1).sessionId, 'child');
    await call('debugSession', { kind: 'end', session: child.id });
    assert.deepEqual(active, [session, undefined]);
    assert.deepEqual(ends, [session]);
    assert.equal(v.debug.activeStackItem, undefined);
    assert.equal(frames.at(-1), undefined);
  }));

apiCase([
  'debug.registerDebugConfigurationProvider', 'DebugConfigurationProviderTriggerKind.Dynamic',
  'DebugConfigurationProvider.provideDebugConfigurations', 'DebugConfigurationProvider.resolveDebugConfiguration',
  'DebugConfigurationProvider.resolveDebugConfigurationWithSubstitutedVariables', 'DebugConfiguration.request',
  'DebugConfiguration.name', 'DebugConfiguration.type', 'debug.registerDebugAdapterDescriptorFactory',
  'DebugAdapterDescriptorFactory.createDebugAdapterDescriptor', 'DebugAdapterExecutable.constructor',
  'DebugAdapterExecutable.command', 'DebugAdapterExecutable.args', 'DebugAdapterExecutable.options',
  'DebugAdapterExecutableOptions.env', 'DebugAdapterExecutableOptions.cwd', 'DebugAdapterServer.constructor',
  'DebugAdapterServer.port', 'DebugAdapterServer.host', 'DebugAdapterNamedPipeServer.constructor', 'DebugAdapterNamedPipeServer.path'
], 'dynamic debug configurations and adapter descriptor variants survive callbacks', () =>
  probe(async ({ assert, v, call, events }) => {
    const config = { type: 'demo', request: 'launch', name: 'App' };
    const registration = v.debug.registerDebugConfigurationProvider('demo', {
      provideDebugConfigurations(folder, token) {
        assert.equal(folder, undefined);
        assert.equal(token.isCancellationRequested, false);
        return [config];
      },
      resolveDebugConfiguration: (_, value) => ({ ...value, step: 'first' }),
      resolveDebugConfigurationWithSubstitutedVariables: (_, value) => ({ ...value, done: value.step === 'first' })
    }, v.DebugConfigurationProviderTriggerKind.Dynamic);
    const { handle, trigger } = events.at(-1);
    assert.equal(trigger, 2);
    assert.deepEqual(await call('debugConfig', { handle, method: 'provide' }), [config]);
    const first = await call('debugConfig', { handle, method: 'resolve', config });
    assert.deepEqual(await call('debugConfig', { handle, method: 'substituted', config: first }), { ...config, step: 'first', done: true });
    const descriptors = [
      new v.DebugAdapterExecutable('adapter', ['run'], { cwd: '/app', env: { DEBUG: '1' } }),
      new v.DebugAdapterServer(9000, 'localhost'),
      new v.DebugAdapterNamedPipeServer('/pipe')
    ];
    const factory = v.debug.registerDebugAdapterDescriptorFactory('demo', {
      createDebugAdapterDescriptor(session) { return descriptors[session.configuration.index]; }
    });
    const registrationId = events.at(-1).handle;
    const descriptor = index => call('debugDescriptor', {
      handle: registrationId, session: { id: 'debug', type: 'demo', configuration: { index } }
    });
    assert.deepEqual(await descriptor(0), { command: 'adapter', args: ['run'], options: { cwd: '/app', env: { DEBUG: '1' } } });
    assert.deepEqual(await descriptor(1), { port: 9000, host: 'localhost' });
    assert.deepEqual(await descriptor(2), { path: '/pipe' });
    registration.dispose();
    factory.dispose();
    assert.deepEqual(await call('snapshot'), []);
  }));

apiCase([
  'debug.registerDebugAdapterTrackerFactory', 'DebugAdapterTrackerFactory.createDebugAdapterTracker',
  'DebugAdapterInlineImplementation.constructor', 'DebugAdapter.onDidSendMessage', 'DebugAdapter.handleMessage',
  'DebugAdapterTracker.onWillStartSession', 'DebugAdapterTracker.onWillStopSession', 'DebugAdapterTracker.onWillReceiveMessage',
  'DebugAdapterTracker.onDidSendMessage', 'DebugAdapterTracker.onError', 'DebugAdapterTracker.onExit'
], 'inline debug adapter trackers see errors and shut down with their owning window', () =>
  probe(async ({ assert, v, host, call, events }) => {
    const log = [], output = new v.EventEmitter();
    v.debug.registerDebugAdapterTrackerFactory('*', {
      createDebugAdapterTracker(session) {
        return {
          onWillStartSession: () => log.push(session.id),
          onWillReceiveMessage: m => log.push(m.command),
          onDidSendMessage: m => log.push(m.type),
          onError: e => log.push(e.message),
          onExit: code => log.push(code),
          onWillStopSession: () => log.push('stop')
        };
      }
    });
    v.debug.registerDebugAdapterDescriptorFactory('demo', {
      createDebugAdapterDescriptor: () => new v.DebugAdapterInlineImplementation({
        onDidSendMessage: output.event,
        handleMessage(msg) {
          if (msg.command === 'error') throw new Error('failed');
          output.fire({ type: 'response' });
        },
        dispose() { log.push('disposed'); }
      })
    });
    const adapterId = 1;
    await call('debugDescriptor', { handle: events.at(-1).handle, adapterId, session: { id: 'session', type: 'demo' } });
    await call('debugAdapter', { adapterId, kind: 'input', message: { command: 'threads' } });
    assert.equal(events.at(-1).message.type, 'response');
    await assert.rejects(call('debugAdapter', { adapterId, kind: 'input', message: { command: 'error' } }), /failed/);
    await call('debugAdapter', { adapterId, kind: 'exit', code: 3 });
    host._execution.forgetWindow('other');
    assert.deepEqual(log, ['session', 'threads', 'response', 'error', 'failed', 3]);
    host._execution.forgetWindow('main');
    output.fire({ type: 'late' });
    assert.deepEqual(log, ['session', 'threads', 'response', 'error', 'failed', 3, 'stop', 'disposed']);
  }));

apiCase([
  'tests.createTestController', 'TestController.id', 'TestController.label', 'TestController.items',
  'TestController.createTestItem', 'TestController.dispose', 'TestItemCollection.size', 'TestItemCollection.replace',
  'TestItemCollection.forEach', 'TestItemCollection.add', 'TestItemCollection.delete', 'TestItemCollection.get',
  'TestItem.id', 'TestItem.uri', 'TestItem.parent', 'TestItem.children', 'TestItem.tags', 'TestItem.label',
  'TestItem.range', 'TestItem.description', 'TestItem.busy', 'TestItem.error', 'TestItem.sortText', 'TestTag.constructor', 'TestTag.id'
], 'test item collections identify themselves, validate replacements and move children without duplication', () =>
  probe(async ({ assert, v, call }) => {
    const c = v.tests.createTestController('suite', 'Test');
    assert.ok('refreshHandler' in c);
    assert.equal(c.refreshHandler, undefined);
    c.label = 'New label';
    assert.equal(c.id, 'suite');
    const a = c.createTestItem('a', 'A'), b = c.createTestItem('b', 'B');
    assert.ok('parent' in a);
    assert.equal(a.parent, undefined);
    const child = c.createTestItem('leaf', 'initial', v.Uri.file('/test.js'));
    Object.assign(child, {
      label: 'leaf', tags: [new v.TestTag('fast')], range: new v.Range(0, 0, 0, 4),
      busy: true, description: 'desc', error: 'missing', sortText: 'x'
    });
    c.items.replace([a, b]);
    a.children.add(child);
    assert.equal(c.items.size, 2);
    assert.equal(child.parent, a);
    assert.equal(child.id, 'leaf');
    const receiver = [];
    a.children.forEach(function(item, collection) {
      assert.equal(collection, a.children);
      this.push(item);
    }, receiver);
    assert.deepEqual(receiver, [child]);
    assert.throws(() => a.children.replace([child, a]), /cyclic/i);
    assert.equal(a.children.get('leaf'), child);
    b.children.add(child);
    assert.equal(a.children.size, 0);
    assert.equal(child.parent, b);
    const [tree] = await call('snapshot');
    assert.equal(tree.label, c.label);
    assert.equal(tree.items.length, 3);
    const leaf = tree.items[2];
    assert.equal(leaf.id, 'suite\0b\0leaf');
    assert.equal(leaf.uri.path, '/test.js');
    assert.deepEqual(leaf.tags, ['suite\0fast']);
    assert.deepEqual([leaf.label, leaf.busy, leaf.description, leaf.error, leaf.sortText], ['leaf', true, 'desc', 'missing', 'x']);
    assert.equal(leaf.range.endColumn, 5);
    b.children.delete('leaf');
    assert.equal(child.parent, undefined);
    c.dispose();
    assert.deepEqual(await call('snapshot'), []);
  }));

apiCase([
  'TestController.resolveHandler', 'TestController.refreshHandler', 'TestItem.canResolveChildren',
  'TestController.createRunProfile', 'TestRunProfile.label', 'TestRunProfile.kind', 'TestRunProfile.isDefault',
  'TestRunProfile.onDidChangeDefault', 'TestRunProfile.tag', 'TestRunProfile.supportsContinuousRun',
  'TestRunProfile.configureHandler', 'TestRunProfile.runHandler', 'TestRunProfile.dispose', 'TestRunProfileKind.Debug',
  'TestRunRequest.include', 'TestRunRequest.exclude', 'TestRunRequest.profile', 'TestRunRequest.continuous', 'TestRunRequest.preserveFocus'
], 'test profile configuration, tree resolution, refresh and continuous run requests retain their inputs', () =>
  probe(async ({ assert, v, events, call }) => {
    const c = v.tests.createTestController('suite', 'Suite');
    const item = c.createTestItem('a', 'A');
    item.canResolveChildren = true;
    c.items.add(item);
    const log = [];
    c.resolveHandler = value => log.push(value?.id ?? 'root');
    c.refreshHandler = token => log.push(token.isCancellationRequested);
    const tag = new v.TestTag('debug');
    const profile = c.createRunProfile('Test', v.TestRunProfileKind.Debug, req => {
      assert.deepEqual(req.include, [item]);
      assert.deepEqual(req.exclude, []);
      assert.equal(req.profile, profile);
      assert.equal(req.continuous, true);
      assert.equal(req.preserveFocus, true);
      log.push('ran');
    }, false, tag, true);
    profile.label = 'Debug';
    profile.configureHandler = () => log.push('configured');
    profile.onDidChangeDefault(value => log.push(value));
    assert.equal(profile.kind, 2);
    assert.equal(profile.tag, tag);
    const [tree] = await call('snapshot');
    const { handle } = tree;
    const { label, profileId, supportsContinuousRun, group } = tree.profiles[0];
    assert.deepEqual([label, supportsContinuousRun, group], ['Debug', true, 4]);
    await call('expandTest', { handle, testId: 'suite', levels: 1 });
    await call('refreshTests', { handle });
    await call('defaultTestProfiles', { defaults: { suite: [profileId] } });
    assert.equal(profile.isDefault, true);
    await call('configureTest', { handle, profileId });
    await call('runTests', { handle, profileId, include: ['suite\0a'], continuous: true, preserveFocus: true });
    assert.deepEqual(log, ['root', 'a', false, true, 'configured', 'ran']);
    profile.dispose();
    assert.deepEqual((await call('snapshot'))[0].profiles, []);
    c.dispose();
  }));

apiCase([
  'TestController.createTestRun', 'TestController.invalidateTestResults', 'TestRunRequest.constructor',
  'TestRun.name', 'TestRun.token', 'TestRun.isPersisted', 'TestRun.enqueued', 'TestRun.started', 'TestRun.failed',
  'TestRun.errored', 'TestRun.passed', 'TestRun.skipped', 'TestRun.appendOutput', 'TestRun.end', 'TestRun.onDidDispose',
  'TestMessage.constructor', 'TestMessage.diff', 'TestMessage.message', 'TestMessage.expectedOutput',
  'TestMessage.actualOutput', 'TestMessage.location', 'TestMessage.contextValue', 'TestMessage.stackTrace',
  'TestMessageStackFrame.constructor', 'TestMessageStackFrame.label', 'TestMessageStackFrame.uri', 'TestMessageStackFrame.position'
], 'test runs preserve diff messages and stack locations and ignore late reports after cancellation', () =>
  probe(async ({ assert, v, events, call }) => {
    const c = v.tests.createTestController('suite', 'Suite');
    const uri = v.Uri.file('/a.ts'), pos = new v.Position(2, 3);
    const item = c.createTestItem('a', 'A', uri);
    c.items.add(item);
    const req = new v.TestRunRequest([item]);
    assert.equal(req.continuous, false);
    assert.equal(req.preserveFocus, true);
    const run = c.createTestRun(req, 'once', false);
    const { runId, taskId } = events.find(e => e.action === 'testStart');
    assert.equal(run.name, 'once');
    assert.equal(run.isPersisted, false);
    const order = [];
    run.token.onCancellationRequested(() => order.push('cancel'));
    run.onDidDispose(() => order.push('removed'));
    const fail = v.TestMessage.diff('mismatch', 'left', 'right');
    fail.location = new v.Location(uri, pos);
    fail.contextValue = 'context';
    fail.stackTrace = [new v.TestMessageStackFrame('run', uri, pos)];
    run.enqueued(item);
    run.started(item);
    run.appendOutput('line', fail.location, item);
    run.failed(item, fail, 2);
    run.errored(item, new v.TestMessage('error'), 4);
    run.skipped(item);
    run.passed(item, 6);
    const states = events.filter(e => e.action === 'testState');
    assert.deepEqual(states.map(e => e.state), [1, 2, 4, 6, 5, 3]);
    assert.equal(states[3].messages[0].message, 'error');
    const msg = states[2].messages[0];
    assert.deepEqual([msg.message, msg.expected, msg.actual, msg.contextValue], ['mismatch', 'left', 'right', 'context']);
    assert.equal(msg.location.range.startLineNumber, 3);
    assert.equal(msg.stackTrace[0].uri.path, '/a.ts');
    assert.equal(msg.stackTrace[0].label, 'run');
    assert.deepEqual(msg.stackTrace[0].position, { lineNumber: 3, column: 4 });
    assert.equal(events.find(e => e.action === 'testOutput').output, 'line');
    c.invalidateTestResults(item);
    assert.deepEqual(events.at(-1).ids, ['suite\0a']);
    await call('cancelTests', { runId, taskId });
    run.end();
    run.started(item);
    assert.equal(events.filter(e => e.action === 'testState').length, 6);
    assert.equal(events.filter(e => e.action === 'testEnd').length, 1);
    await call('disposeTestRun', { runId });
    assert.deepEqual(order, ['cancel', 'removed']);
    c.dispose();
  }));

apiCase([
  'TestRun.addCoverage', 'TestRunProfileKind.Coverage', 'TestRunProfile.loadDetailedCoverage',
  'TestRunProfile.loadDetailedCoverageForTest', 'FileCoverage.constructor', 'FileCoverage.fromDetails',
  'FileCoverage.uri', 'FileCoverage.includesTests', 'FileCoverage.statementCoverage', 'FileCoverage.branchCoverage',
  'FileCoverage.declarationCoverage', 'TestCoverageCount.constructor', 'TestCoverageCount.covered', 'TestCoverageCount.total',
  'StatementCoverage.constructor', 'StatementCoverage.location', 'StatementCoverage.branches', 'StatementCoverage.executed',
  'BranchCoverage.constructor', 'BranchCoverage.label', 'BranchCoverage.location', 'BranchCoverage.executed',
  'DeclarationCoverage.constructor', 'DeclarationCoverage.name', 'DeclarationCoverage.executed', 'DeclarationCoverage.location'
], 'test coverage retains lazy file and per-test details only until the run is removed', () =>
  probe(async ({ assert, v, events, call }) => {
    const c = v.tests.createTestController('suite', 'Tests');
    const p = c.createRunProfile('Coverage', v.TestRunProfileKind.Coverage, () => {});
    assert.equal(p.kind, 3);
    const uri = v.Uri.file('/test.js'), item = c.createTestItem('case', 'Case', uri);
    c.items.add(item);
    const run = c.createTestRun(new v.TestRunRequest([item], [], p));
    const pos = new v.Position(1, 2), range = new v.Range(0, 1, 0, 4);
    const branch = new v.BranchCoverage(false, pos, 'else');
    const statement = new v.StatementCoverage(2, range, [branch]);
    const decl = new v.DeclarationCoverage('main', true, pos);
    const summary = v.FileCoverage.fromDetails(uri, [statement, decl]);
    assert.equal(summary.statementCoverage.covered, 1);
    assert.equal(summary.declarationCoverage.total, 1);
    assert.equal(summary.branchCoverage.covered, 0);
    const file = new v.FileCoverage(uri, new v.TestCoverageCount(1, 1), summary.branchCoverage, summary.declarationCoverage, [item]);
    run.addCoverage(file);
    const { coverage, runId } = events.at(-1);
    assert.deepEqual(coverage.statement, { covered: 1, total: 1 });
    assert.equal(coverage.uri.path, '/test.js');
    assert.deepEqual(coverage.testIds, ['suite\0case']);
    p.loadDetailedCoverage = async (r, f, t) => {
      assert.equal(r, run);
      assert.equal(f, file);
      assert.equal(t.isCancellationRequested, false);
      return [statement];
    };
    p.loadDetailedCoverageForTest = async (r, f, i) => {
      assert.equal(r, run);
      assert.equal(f, file);
      assert.equal(i, item);
      return [decl];
    };
    run.end();
    const details = testId => call('coverageDetails', { coverageId: coverage.id, testId });
    const [detail] = await details();
    assert.equal(detail.count, 2);
    assert.equal(detail.location.endColumn, 5);
    assert.deepEqual(detail.branches, [{ count: false, label: 'else', location: { lineNumber: 2, column: 3 } }]);
    assert.deepEqual(await details('suite\0case'), [{ type: 0, count: true, name: 'main', location: { lineNumber: 2, column: 3 } }]);
    await call('disposeTestRun', { runId });
    assert.deepEqual(await details(), []);
    c.dispose();
  }));

apiCase([
  'window.createTerminal', 'window.createTerminal#2', 'window.terminals', 'window.activeTerminal', 'window.onDidOpenTerminal',
  'window.onDidCloseTerminal', 'window.onDidChangeActiveTerminal', 'window.onDidChangeTerminalState',
  'Terminal.name', 'Terminal.processId', 'Terminal.creationOptions', 'Terminal.exitStatus', 'Terminal.state',
  'TerminalState.isInteractedWith', 'Terminal.sendText', 'Terminal.show', 'Terminal.hide', 'Terminal.dispose',
  'TerminalExitStatus.code', 'TerminalExitStatus.reason', 'TerminalExitReason.Process', 'TerminalExitReason.Extension',
  'TerminalOptions.name', 'TerminalOptions.shellPath', 'TerminalOptions.shellArgs', 'TerminalOptions.cwd',
  'TerminalOptions.env', 'TerminalOptions.strictEnv', 'TerminalOptions.isTransient', 'TerminalOptions.location',
  'TerminalLocation.Editor'
], 'terminal options, PID, interaction and disposal stay consistent after process exit', () =>
  probe(async ({ assert, v, events, host }) => {
    const open = [], close = [], focus = [], state = [];
    v.window.onDidOpenTerminal(t => open.push(t));
    v.window.onDidCloseTerminal(t => close.push(t));
    v.window.onDidChangeActiveTerminal(t => focus.push(t));
    v.window.onDidChangeTerminalState(t => state.push(t));
    const t = v.window.createTerminal({ name: 'shell', shellPath: '/bin/bash', shellArgs: ['-l'], cwd: v.Uri.file('/repo'),
      env: { FLAG: '1' }, strictEnv: true, isTransient: true, location: v.TerminalLocation.Editor });
    assert.equal(t.name, 'shell');
    assert.equal(t.creationOptions.shellPath, '/bin/bash');
    assert.deepEqual(open, [t]);
    assert.deepEqual(v.window.terminals, [t]);
    assert.equal(t.exitStatus, undefined);
    const creation = events.at(-1);
    assert.deepEqual([creation.cwd, creation.shellArgs, creation.env, creation.strictEnv, creation.isTransient, creation.location],
      ['/repo', ['-l'], { FLAG: '1' }, true, true, 2]);
    const send = (action, fields = {}) => host._acceptTerminalEvent({ action, terminalId: creation.terminalId, windowId: 'main', ...fields });
    send('created', { pid: 42, name: 'bash' });
    assert.equal(await t.processId, 42);
    assert.equal(t.name, 'bash');
    t.show(true);
    assert.equal(events.at(-1).preserveFocus, true);
    assert.equal(v.window.activeTerminal, t);
    t.sendText('text', false);
    assert.equal(events.at(-1).text, 'text');
    assert.equal(events.at(-1).addNewLine, false);
    t.hide();
    assert.equal(events.at(-1).type, 'terminalHide');
    send('interaction');
    send('interaction');
    assert.deepEqual(state, [t]);
    assert.equal(t.state.isInteractedWith, true);
    send('closed', { code: 7 });
    assert.deepEqual(t.exitStatus, { code: 7, reason: v.TerminalExitReason.Process });
    assert.deepEqual(focus, [t, undefined]);
    assert.deepEqual(close, [t]);
    assert.throws(() => t.show(), /disposed/i);
    assert.throws(() => t.sendText('late'), /disposed/i);
    assert.throws(() => t.hide(), /disposed/i);
    const other = v.window.createTerminal('other', '/bin/sh', []);
    other.dispose();
    other.dispose();
    assert.equal(other.exitStatus.reason, v.TerminalExitReason.Extension);
    assert.equal(events.filter(e => e.type === 'terminalDispose').length, 1);
    assert.deepEqual(v.window.terminals, []);
  }));

apiCase([
  'window.onDidChangeTerminalShellIntegration', 'window.onDidStartTerminalShellExecution', 'window.onDidEndTerminalShellExecution',
  'Terminal.shellIntegration', 'TerminalShellIntegration.cwd', 'TerminalShellIntegration.executeCommand', 'TerminalShellIntegration.executeCommand#2',
  'TerminalShellIntegrationChangeEvent.terminal', 'TerminalShellIntegrationChangeEvent.shellIntegration',
  'TerminalShellExecutionStartEvent.terminal', 'TerminalShellExecutionStartEvent.shellIntegration',
  'TerminalShellExecutionStartEvent.execution', 'TerminalShellExecutionEndEvent.terminal', 'TerminalShellExecutionEndEvent.shellIntegration',
  'TerminalShellExecutionEndEvent.execution', 'TerminalShellExecutionEndEvent.exitCode', 'TerminalShellExecution.read',
  'TerminalShellExecution.cwd', 'TerminalShellExecution.commandLine', 'TerminalShellExecutionCommandLine.value',
  'TerminalShellExecutionCommandLine.isTrusted', 'TerminalShellExecutionCommandLine.confidence', 'TerminalShellExecutionCommandLineConfidence.High'
], 'shell integration streams output and closes pending readers when the terminal is disposed', () =>
  probe(async ({ assert, v, host, events }) => {
    const t = v.window.createTerminal('shell');
    const { terminalId } = events.at(-1);
    const send = (action, fields = {}) => host._acceptTerminalEvent({ action, terminalId, windowId: 'main', ...fields });
    const changes = [], starts = [], ends = [];
    v.window.onDidChangeTerminalShellIntegration(e => changes.push(e));
    v.window.onDidStartTerminalShellExecution(e => starts.push(e));
    v.window.onDidEndTerminalShellExecution(e => ends.push(e));
    send('integration', { cwd: '/work' });
    const shell = t.shellIntegration;
    assert.equal(shell.cwd.fsPath, '/work');
    const execution = shell.executeCommand('echo hello');
    assert.equal(events.at(-1).command, 'echo hello');
    assert.equal(execution.cwd.fsPath, '/work');
    assert.deepEqual(execution.commandLine, { value: 'echo hello', isTrusted: true, confidence: v.TerminalShellExecutionCommandLineConfidence.High });
    const output = Array.fromAsync(execution.read());
    send('start', { command: 'echo hello', cwd: '/work' });
    send('data', { data: 'hello' });
    send('end', { code: 0 });
    assert.deepEqual(await output, ['hello']);
    for (const event of [changes[0], starts[0], ends[0]]) {
      assert.equal(event.terminal, t);
      assert.equal(event.shellIntegration, shell);
    }
    assert.equal(starts[0].execution, execution);
    assert.equal(ends[0].execution, execution);
    assert.equal(ends[0].exitCode, 0);
    const next = shell.executeCommand('echo', ['a b']);
    assert.equal(events.at(-1).command, "'echo' 'a b'");
    const pending = Array.fromAsync(next.read());
    t.dispose();
    assert.deepEqual(await pending, []);
    assert.throws(() => shell.executeCommand('late'), /disposed/i);
  }));

apiCase([
  'window.createTerminal#3', 'ExtensionTerminalOptions.pty', 'ExtensionTerminalOptions.name', 'Pseudoterminal.open', 'Pseudoterminal.close',
  'Pseudoterminal.onDidWrite', 'Pseudoterminal.onDidClose', 'Pseudoterminal.handleInput', 'Pseudoterminal.setDimensions',
  'TerminalDimensions.columns', 'TerminalDimensions.rows'
], 'extension PTYs ignore late writes after closing and release subscriptions on window shutdown', () =>
  probe(async ({ assert, v, host, events }) => {
    const output = new v.EventEmitter(), exit = new v.EventEmitter(), log = [];
    const t = v.window.createTerminal({ name: 'pty', pty: {
      onDidWrite: output.event, onDidClose: exit.event, open: size => log.push(size),
      close: () => log.push('close'), setDimensions: size => log.push(size), handleInput: text => log.push(text)
    } });
    const { terminalId } = events.at(-1);
    assert.equal(t.creationOptions.name, 'pty');
    assert.equal(events.at(-1).customPty, true);
    const send = (action, params = {}) => host._acceptTerminalEvent({ action, terminalId, windowId: 'main', ...params });
    send('created');
    assert.equal(await t.processId, undefined);
    send('open', { columns: 120, rows: 24 });
    send('resize', { columns: 90, rows: 18 });
    send('input', { data: 'a' });
    output.fire('ok');
    assert.equal(events.at(-1).data, 'ok');
    host._execution.forgetWindow('other');
    host._execution.forgetWindow('main');
    output.fire('late');
    exit.fire(9);
    assert.deepEqual(log, [{ columns: 120, rows: 24 }, { columns: 90, rows: 18 }, 'a', 'close']);
    assert.equal(events.at(-1).data, 'ok');
    assert.equal(v.window.terminals.length, 0);
    const second = v.window.createTerminal({ name: 'another', pty: { onDidWrite: output.event, onDidClose: exit.event, open() {}, close() {} } });
    exit.fire(7);
    exit.fire(8);
    output.fire('late');
    assert.equal(events.at(-1).code, 7);
    assert.equal(events.filter(e => e.type === 'terminalPtyExit').length, 1);
    second.dispose();
  }));

apiCase([
  'GlobalEnvironmentVariableCollection.getScoped', 'EnvironmentVariableScope.workspaceFolder',
  'EnvironmentVariableCollection.persistent', 'EnvironmentVariableCollection.description',
  'EnvironmentVariableCollection.replace', 'EnvironmentVariableCollection.append', 'EnvironmentVariableCollection.prepend',
  'EnvironmentVariableCollection.get', 'EnvironmentVariableCollection.forEach', 'EnvironmentVariableCollection.delete',
  'EnvironmentVariableCollection.clear', 'EnvironmentVariableMutator.type', 'EnvironmentVariableMutator.value',
  'EnvironmentVariableMutator.options', 'EnvironmentVariableMutatorType.Append', 'EnvironmentVariableMutatorType.Replace',
  'EnvironmentVariableMutatorType.Prepend', 'EnvironmentVariableMutatorOptions.applyAtProcessCreation',
  'EnvironmentVariableMutatorOptions.applyAtShellIntegration'
], 'terminal environment mutations and descriptions remain scoped to one workspace folder', () =>
  probe(({ assert, v, host, events }) => {
    const root = host._terminalEnvironments.create('demo');
    const local = root.getScoped({ workspaceFolder: { name: 'work', index: 0, uri: v.Uri.file('/work') } });
    root.persistent = false;
    local.description = 'project';
    assert.equal(local.persistent, false);
    assert.equal(local.description, 'project');
    assert.equal(root.description, undefined);
    root.replace('PATH', 'global');
    local.append('PATH', ':added');
    local.prepend('B', 'x', { applyAtShellIntegration: true });
    assert.equal(root.get('PATH').type, v.EnvironmentVariableMutatorType.Replace);
    assert.equal(root.get('PATH').value, 'global');
    assert.equal(local.get('PATH').type, v.EnvironmentVariableMutatorType.Append);
    assert.equal(local.get('B').type, v.EnvironmentVariableMutatorType.Prepend);
    assert.deepEqual(local.get('B').options, { applyAtShellIntegration: true, applyAtProcessCreation: false });
    const values = [];
    local.forEach(function (variable, mutator, collection) {
      assert.equal(collection, local);
      this.push([variable, mutator.value]);
    }, values);
    assert.deepEqual(values, [['PATH', ':added'], ['B', 'x']]);
    local.delete('B');
    assert.equal(local.get('B'), undefined);
    local.clear();
    assert.equal(root.get('PATH').value, 'global');
    assert.equal(local.description, undefined);
    root.clear();
    assert.deepEqual(events.at(-1).collection, []);
  }));

apiCase(['TestController.createTestItem', 'TestItemCollection.add', 'TestRun.started', 'TestRun.appendOutput', 'TestRunProfileKind.Run'],
  'test trees and run output reject items from unrelated controllers', () =>
    probe(({ assert, v }) => {
      const a = v.tests.createTestController('first', 'First');
      const b = v.tests.createTestController('second', 'Second');
      const foreign = b.createTestItem('id', 'Other');
      b.items.add(foreign);
      const profile = a.createRunProfile('Run', v.TestRunProfileKind.Run, () => {});
      assert.equal(profile.kind, 1);
      const run = a.createTestRun(new v.TestRunRequest(undefined, [], profile));
      assert.throws(() => a.items.add(foreign), /controller/i);
      assert.throws(() => run.started(foreign), /controller/i);
      assert.throws(() => run.appendOutput('wrong', undefined, foreign), /controller/i);
      run.end();
      a.dispose();
      b.dispose();
    }));

apiCase([
  'window.registerTerminalLinkProvider', 'TerminalLinkProvider.provideTerminalLinks', 'TerminalLinkProvider.handleTerminalLink',
  'TerminalLinkContext.line', 'TerminalLinkContext.terminal', 'TerminalLink.constructor', 'TerminalLink.startIndex',
  'TerminalLink.length', 'TerminalLink.tooltip'
], 'the desktop link service activates the original link and discards superseded results', () =>
  probe(async ({ assert, v, host, call }) => {
    globalThis.MouseEvent ??= class extends EventTarget {};
    const { ExtensionExecutionBridge } = await import('./src/vs/workbench/contrib/extensions/browser/extensionExecutionBridge.ts');
    const { DesktopTerminalBridge } = await import('./src/vs/workbench/contrib/extensions/browser/desktopTerminalBridge.ts');
    const { TerminalLinkProviderService } = await import('./src/vs/workbench/contrib/terminalContrib/links/browser/terminalLinkProviderService.ts');
    const { Event } = await import('./src/vs/base/common/event.ts');
    const terminals = { instances: [], onDidCreateInstance: Event.None, onDidChangeActiveInstance: Event.None };
    const links = new TerminalLinkProviderService();
    const desktop = new DesktopTerminalBridge(terminals, 'main', msg => host._acceptTerminalEvent({ ...msg, windowId: 'main' }));
    const instance = { instanceId: 1, title: 'Local', processId: 5, onDidInputData: Event.None, onExit: Event.None, onDisposed: Event.None,
      capabilities: { get: () => undefined, onDidAddCwdDetectionCapability: Event.None, onDidAddCommandDetectionCapability: Event.None } };
    desktop.track(instance, 'local-main-1');
    const rpc = ({ action, ...msg }) => call(action, msg);
    const bridge = new ExtensionExecutionBridge(
      { windowId: 'main', send: rpc, request: rpc },
      { createInstance: () => ({ dispose() {} }), invokeFunction: fn => fn({ get: id => String(id) === 'terminalService' ? terminals : links }) },
      { onWillExecuteCommand: Event.None }, console, { getViewModel: () => ({}) }
    );
    host.on('event', e => { if (e.type === 'extensionExecution') bridge.accept(e); });
    const target = new v.TerminalLink(2, 4, 'View');
    target.extra = Symbol('local');
    const activated = [], stale = Promise.withResolvers();
    let token;
    const registration = v.window.registerTerminalLinkProvider({
      provideTerminalLinks(ctx, cancel) {
        assert.equal(ctx.terminal, v.window.terminals[0]);
        if (ctx.line === 'old') { token = cancel; return stale.promise; }
        assert.equal(ctx.line, '  demo');
        return [target];
      },
      handleTerminalLink(link) { activated.push(link); }
    });
    assert.equal(links.linkProviders.size, 1);
    const [provider] = links.linkProviders;
    const before = provider.provideLinks(instance, 'old');
    await Bun.sleep(0);
    const [link] = await provider.provideLinks(instance, '  demo');
    assert.equal(token.isCancellationRequested, true);
    stale.resolve([target]);
    assert.deepEqual(await before, []);
    assert.deepEqual([link.startIndex, link.length, link.label], [2, 4, 'View']);
    await link.activate('demo');
    assert.equal(activated[0], target);
    registration.dispose();
    assert.equal(links.linkProviders.size, 0);
    await link.activate('demo');
    assert.equal(activated.length, 1);
    bridge.dispose();
    desktop.dispose();
  }));

apiCase([
  'window.registerTerminalProfileProvider', 'TerminalProfileProvider.provideTerminalProfile',
  'TerminalProfile.constructor', 'TerminalProfile.options'
], 'declared terminal profiles activate lazily and await terminal creation in the requesting window', () =>
  probe(async ({ assert, host, v, events, call, replies }) => {
    globalThis.MouseEvent ??= class extends EventTarget {};
    const { ExtensionExecutionBridge } = await import('./src/vs/workbench/contrib/extensions/browser/extensionExecutionBridge.ts');
    const { Event } = await import('./src/vs/base/common/event.ts');
    const { toDisposable } = await import('./src/vs/base/common/lifecycle.ts');
    const { transformSync } = await import('esbuild');
    const src = await Bun.file('src/vs/workbench/contrib/terminal/browser/terminalProfileService.ts').text();
    const register = src.slice(src.indexOf('registerTerminalProfileProvider('), src.indexOf('async registerContributedProfile('));
    const compiled = transformSync('class Service { _profileProviders = new Map(); ' + register + ' }', { loader: 'ts' });
    const service = new Function('toDisposable', compiled.code + 'return new Service()')(toDisposable);
    const rpc = ({ action, ...msg }) => call(action, { ...msg, windowId: 'other' });
    const bridge = new ExtensionExecutionBridge(
      { windowId: 'other', request: rpc, send: rpc },
      { createInstance: () => ({ dispose() {} }), invokeFunction: fn => fn({ get: () => service }) },
      { onWillExecuteCommand: Event.None }, console, { getViewModel: () => ({}) }
    );
    const id = 'demo.terminal';
    const manifest = { id, main: 'main.cjs', activationEvents: [], contributes: { terminal: { profiles: [{ id: 'my-shell', title: 'Shell' }] } } };
    const profile = new v.TerminalProfile({ name: 'Shell', shellPath: '/bin/sh', env: { FLAG: '1' } });
    assert.equal(profile.options.name, 'Shell');
    let registration, calls = 0;
    host._activateExtension = async owner => {
      assert.equal(owner, id);
      calls++;
      host._activationContext.run({ id }, () => {
        registration = v.window.registerTerminalProfileProvider('my-shell', {
          provideTerminalProfile(token) { assert.equal(token.isCancellationRequested, false); return profile; }
        });
      });
    };
    host._registerExtension(manifest, '/test');
    bridge.restore(await call('snapshot'));
    host.on('event', e => { if (e.type === 'extensionExecution') bridge.accept(e); });
    assert.equal(calls, 0);
    const provider = service._profileProviders.get(id)?.get('my-shell');
    assert.ok(provider, 'a contributed profile must be available before extension activation');
    const ready = Promise.withResolvers();
    replies.createTerminal = () => ready.promise;
    let created = false;
    const launched = provider.createContributedTerminalProfile({ cwd: '/repo' }).then(() => { created = true; });
    await Bun.sleep(0);
    const msg = events.find(e => e.type === 'createTerminal');
    assert.equal(calls, 1);
    assert.equal(created, false);
    assert.deepEqual([msg.windowId, msg.cwd, msg.shellPath, msg.env.FLAG], ['other', '/repo', '/bin/sh', '1']);
    ready.resolve(true);
    await launched;
    registration.dispose();
    assert.equal(service._profileProviders.get(id)?.has('my-shell') ?? false, false);
    bridge.dispose();
  }));

apiCase(['TerminalOptions.message', 'TerminalOptions.hideFromUser', 'TerminalLocation.Panel'],
  'profile creation replies only after the desktop terminal opens and propagates failures', () =>
    probe(async ({ assert, v }) => {
      const { transformSync } = await import('esbuild');
      const { SequencerByKey } = await import('./src/vs/base/common/async.ts');
      const src = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
      const methods = src.slice(src.indexOf('private _handleMessage('), src.indexOf('private _onExecuteWorkbenchCommand(')) +
        src.slice(src.indexOf('private _extTerminals'), src.indexOf('private async _onStartDebugging('));
      const code = transformSync('class Bridge {' + methods + '}', { loader: 'ts' }).code;
      const bridge = new Function('SequencerByKey', code + 'return new Bridge()')(SequencerByKey);
      const replies = [], options = [];
      bridge._store = { isDisposed: false };
      bridge._send = msg => replies.push(msg.params);
      bridge._tabGroups = { windowId: 'main' };
      bridge.logService = { warn() {} };
      bridge.terminalService = { createTerminal: async opts => {
        options.push(opts);
        if (options.length === 2) throw Error('launch failed');
        return { onDisposed() {} };
      } };
      const request = { type: 'createTerminal', terminalId: 'term', windowId: 'main', message: 'ready',
        hideFromUser: true, location: v.TerminalLocation.Panel };
      bridge._handleMessage({ ...request, requestId: 11 });
      bridge._handleMessage({ ...request, requestId: 12 });
      await Bun.sleep(0);
      assert.equal(options[0].config.initialText, 'ready');
      assert.equal(options[0].config.hideFromUser, true);
      assert.equal(options[0].location, 1);
      assert.deepEqual(replies[0], { requestId: 11, value: true });
      assert.equal(replies[1].requestId, 12);
      assert.match(replies[1].value.error, /launch failed/);
    }));

apiCase([
  'window.registerFileDecorationProvider', 'FileDecorationProvider.onDidChangeFileDecorations',
  'FileDecorationProvider.provideFileDecoration', 'FileDecoration.constructor', 'FileDecoration.badge',
  'FileDecoration.tooltip', 'FileDecoration.color', 'FileDecoration.propagate'
], 'file decoration requests batch through the desktop service and preserve URI changes and provider lifetime', () =>
  probe(async ({ assert, v, host, call, events }) => {
    globalThis.MouseEvent ??= class extends EventTarget {};
    const { ExtensionExecutionBridge } = await import('./src/vs/workbench/contrib/extensions/browser/extensionExecutionBridge.ts');
    const { MainThreadDecorations } = await import('./src/vs/workbench/api/browser/mainThreadDecorations.ts');
    const { Event } = await import('./src/vs/base/common/event.ts');
    const { URI } = await import('./src/vs/base/common/uri.ts');
    const { CancellationToken, CancellationTokenSource } = await import('./src/vs/base/common/cancellation.ts');
    let provider, disposed = 0;
    const service = {
      registerDecorationsProvider(value) {
        assert.equal(provider, undefined);
        provider = value;
        return { dispose() { disposed++; provider = undefined; } };
      }
    };
    const requests = [];
    const rpc = ({ action, ...msg }) => {
      requests.push(action);
      return call(action, msg);
    };
    const bridge = new ExtensionExecutionBridge(
      { windowId: 'main', send: rpc, request: rpc },
      { createInstance: (ctor, ctx) => ctor === MainThreadDecorations ? new ctor(ctx, service) : { dispose() {} } },
      { onWillExecuteCommand: Event.None }, console, { getViewModel: () => ({}) }
    );
    const changed = new v.EventEmitter();
    const invoked = [];
    const uri = v.Uri.file('/work/中文.ts');
    const registration = host._activationContext.run({ id: 'demo.files' }, () => v.window.registerFileDecorationProvider({
      onDidChangeFileDecorations: changed.event,
      async provideFileDecoration(resource, token) {
        assert.ok(resource instanceof v.Uri);
        assert.equal(token.isCancellationRequested, false);
        invoked.push(resource.path);
        if (resource.path === '/broken') throw Error('bad provider');
        if (resource.path === '/invalid') return { badge: 'abc' };
        if (resource.path !== uri.path) return undefined;
        const data = new v.FileDecoration('新', 'Added', new v.ThemeColor('gitDecoration.addedResourceForeground'));
        data.propagate = true;
        return data;
      }
    }));
    const snapshot = await call('snapshot');
    bridge.restore(snapshot);
    bridge.restore(snapshot);
    assert.equal(provider?.label, 'demo.files');
    host.on('event', e => { if (e.type === 'extensionExecution') bridge.accept(JSON.parse(JSON.stringify(e))); });
    const changes = [];
    provider.onDidChange(list => changes.push(list?.map(item => [item instanceof URI, item.path])));
    changed.fire(uri);
    changed.fire([uri, v.Uri.file('/other')]);
    changed.fire(undefined);
    assert.deepEqual(changes, [[[true, uri.path]], [[true, uri.path], [true, '/other']], undefined]);
    const lookup = (path, token = CancellationToken.None) => provider.provideDecorations(URI.file(path), token);
    const [good, missing, broken, invalid] = await Promise.all([lookup(uri.path), lookup('/missing'), lookup('/broken'), lookup('/invalid')]);
    assert.deepEqual(good, {
      weight: 10, bubble: true, tooltip: 'Added', letter: '新', color: 'gitDecoration.addedResourceForeground'
    });
    assert.deepEqual([missing, broken, invalid], [undefined, undefined, undefined]);
    assert.equal(requests.length, 1);
    assert.equal(invoked.length, 4);
    const source = new CancellationTokenSource();
    const cancelled = lookup('/cancelled', source.token);
    source.cancel();
    await assert.rejects(cancelled);
    source.dispose();
    await Bun.sleep(5);
    assert.equal(invoked.length, 4);
    registration.dispose();
    assert.equal(disposed, 1);
    const count = events.length;
    changed.fire(uri);
    assert.equal(events.length, count);
    assert.deepEqual(await call('snapshot'), []);
    bridge.dispose();
  }));

apiCase(['window.registerUriHandler', 'UriHandler.handleUri', 'env.uriScheme'],
  'URI callbacks select only the addressed extension and cannot outlive their registration', () =>
    probe(async ({ assert, v, host, events }) => {
      const calls = [];
      const register = name => host._activationContext.run({ id: name }, () => v.window.registerUriHandler({
        async handleUri(uri) {
          await Bun.sleep(0);
          assert.ok(uri instanceof v.Uri);
          calls.push([host._activationContext.getStore()?.id, uri.path, uri.query, uri.fragment]);
          if (uri.path === '/failure') throw Error('secret-callback-content');
        }
      }));
      const send = async uri => host.handleMessage({ id: 123, type: 'handleUri', params: { uri } });
      assert.equal(v.env.uriScheme, 'sidex');
      assert.throws(() => v.window.registerUriHandler({ handleUri() {} }), /extension/i);
      const first = register('demo.First');
      const other = register('demo.Other');
      assert.throws(() => register('demo.first'), /already/i);
      assert.equal((await send('sidex://DEMO.FIRST/callback?x=1#part')).result, true);
      assert.equal((await send({ scheme: 'sidex', authority: 'demo.other', path: '/other' })).result, true);
      assert.equal((await send('https://demo.First/invalid')).result, false);
      assert.equal((await send('sidex://demo.unknown/invalid')).result, false);
      assert.deepEqual(calls, [['demo.First', '/callback', 'x=1', 'part'], ['demo.Other', '/other', '', '']]);
      first.dispose();
      assert.equal((await send('sidex://demo.first/gone')).result, false);
      const next = register('demo.First');
      first.dispose();
      assert.equal((await send('sidex://demo.first/again')).result, true);
      const failure = await send('sidex://demo.first/failure');
      assert.ok(failure.error && !failure.error.includes('secret-callback-content'));
      host._disposeExtensionRegistrations('demo.First');
      assert.equal((await send('sidex://demo.first/gone')).result, false);
      assert.equal((await send('sidex://demo.other/still')).result, true);
      next.dispose();
      other.dispose();
      assert.equal(events.some(event => JSON.stringify(event).includes('secret-callback-content')), false);
    }));

apiCase(['window.registerUriHandler', 'UriHandler.handleUri'],
  'a cold onUri registration goes through the extension URL authorization service before lazy activation', () =>
    probe(async ({ assert, v, host, call }) => {
      globalThis.MouseEvent ??= class extends EventTarget {};
      const { transformSync } = await import('esbuild');
      const { ExtensionIdentifier } = await import('./src/vs/platform/extensions/common/extensions.ts');
      const { URI } = await import('./src/vs/base/common/uri.ts');
      const { Event } = await import('./src/vs/base/common/event.ts');
      const { toDisposable } = await import('./src/vs/base/common/lifecycle.ts');
      const { ExtensionExecutionBridge } = await import('./src/vs/workbench/contrib/extensions/browser/extensionExecutionBridge.ts');
      const src = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
      const method = src.slice(src.indexOf('private _getExecutionBridge('), src.indexOf('private _getExtensionOutput('));
      const code = transformSync('class Bridge {' + method + '}', { loader: 'ts' }).code;
      const ui = new Function('ExtensionExecutionBridge', 'ExtensionIdentifier', 'IURLService', 'IExtensionUrlHandler', 'toDisposable',
        code + 'return new Bridge()')(ExtensionExecutionBridge, ExtensionIdentifier, 'urls', 'consent', toDisposable);
      const routes = new Set(), extensions = new Map(), calls = [];
      const services = {
        urls: { registerHandler(handler) { routes.add(handler); return toDisposable(() => routes.delete(handler)); } },
        consent: {
          registerExtensionHandler(id, handler) { extensions.set(id.value, handler); },
          unregisterExtensionHandler(id) { extensions.delete(id.value); }
        }
      };
      ui.instantiationService = {
        invokeFunction: fn => fn({ get: key => services[key] }),
        createInstance: (ctor, rpc) => new ctor(rpc, { createInstance: () => ({ dispose() {} }) },
          { onWillExecuteCommand: Event.None }, console, { getViewModel: () => ({}) })
      };
      ui._request = async (type, params) => (await host.handleMessage({ id: 1, type, params })).result;
      const bridge = ui._getExecutionBridge();
      for (const id of ['demo.first', 'demo.second']) {
        host._registerExtension({ id, name: id, activationEvents: ['onUri'], main: 'main.cjs', contributes: {} }, '/test');
      }
      host._activateExtension = async id => {
        calls.push(id);
        await Bun.sleep(0);
        host._activationContext.run({ id }, () => v.window.registerUriHandler({ handleUri: uri => calls.push(uri.path) }));
      };
      bridge.restore(await call('snapshot'));
      assert.equal(routes.size, 2);
      const handler = extensions.get('demo.first');
      assert.ok(routes.has(handler));
      assert.equal(await handler.handleURL(URI.parse('sidex://demo.second/unrelated')), false);
      assert.equal(await handler.handleURL(URI.parse('https://demo.first/unrelated')), false);
      assert.deepEqual(calls, []);
      assert.equal(await handler.handleURL(URI.parse('sidex://demo.FIRST/callback')), true);
      assert.deepEqual(calls, ['demo.first', '/callback']);
      bridge.dispose();
      assert.equal(routes.size, 0);
      assert.equal(extensions.size, 0);
    }));

apiCase([
  'window.registerTreeDataProvider', 'window.createTreeView', 'TreeViewOptions.treeDataProvider', 'TreeViewOptions.canSelectMany',
  'TreeView.title', 'TreeView.message', 'TreeView.description', 'TreeDataProvider.getChildren',
  'TreeDataProvider.getTreeItem', 'TreeDataProvider.onDidChangeTreeData', 'TreeItem.constructor', 'TreeItem.constructor#2',
  'TreeItem.label', 'TreeItemLabel.label', 'TreeItemLabel.highlights', 'TreeItem.description', 'TreeItem.resourceUri',
  'TreeItem.collapsibleState', 'TreeItem.contextValue', 'TreeItem.tooltip', 'TreeItem.command',
  'TreeItemCollapsibleState.None', 'TreeItemCollapsibleState.Expanded', 'TreeItemCollapsibleState.Collapsed'
], 'tree registrations preserve item labels and handles, discard stale requests and clean up on deactivation', () =>
  probe(async ({ assert, host, v, events }) => {
    const viewId = 'fixture.tree', refresh = new v.EventEmitter();
    const parent = {}, child = {};
    let pending;
    const provider = {
      onDidChangeTreeData: refresh.event,
      getChildren: element => pending?.promise ?? (element === parent ? [child] : [parent]),
      getTreeItem(element) {
        if (element === parent) {
          return new v.TreeItem({ label: 'Root', highlights: [[0, 1]] }, v.TreeItemCollapsibleState.Expanded);
        }
        const result = new v.TreeItem(v.Uri.file('/item'));
        Object.assign(result, { description: 'child', contextValue: 'item', tooltip: 'tip', command: { command: 'demo.open', title: 'Open' } });
        return result;
      }
    };
    const children = async handle => (await host.handleMessage({ id: 7, type: 'getTreeChildren', params: { viewId, handle } })).result;
    const reg = v.window.registerTreeDataProvider(viewId, provider);
    assert.equal(events.at(-1).type, 'registerTreeDataProvider');
    assert.throws(() => v.window.createTreeView(viewId, { treeDataProvider: provider }), /already/);
    const [item] = await children();
    assert.deepEqual(item.label, { label: 'Root', highlights: [[0, 1]] });
    assert.equal(item.collapsibleState, 2);
    assert.equal((await children())[0].handle, item.handle);
    const [leaf] = await children(item.handle);
    assert.equal(leaf.resourceUri.path, '/item');
    assert.deepEqual([leaf.description, leaf.tooltip, leaf.contextValue, leaf.collapsibleState], ['child', 'tip', 'item', 0]);
    assert.deepEqual(leaf.command, { id: 'demo.open', title: 'Open' });
    assert.deepEqual([v.TreeItemCollapsibleState.None, v.TreeItemCollapsibleState.Collapsed], [0, 1]);
    pending = Promise.withResolvers();
    const stale = children();
    refresh.fire(undefined);
    pending.resolve([parent]);
    assert.deepEqual(await stale, []);
    assert.deepEqual(await children(item.handle), []);
    reg.dispose();
    const view = host._activationContext.run({ id: 'demo.tree' }, () =>
      v.window.createTreeView(viewId, { treeDataProvider: provider, canSelectMany: true }));
    assert.equal(events.at(-1).canSelectMany, true);
    view.title = 'Demo';
    view.message = 'Message';
    view.description = 'More';
    assert.deepEqual([view.title, view.message, view.description], ['Demo', 'Message', 'More']);
    assert.deepEqual(events.slice(-3).map(e => e.title ?? e.message ?? e.description), ['Demo', 'Message', 'More']);
    host._disposeExtensionRegistrations('demo.tree');
    assert.equal(events.at(-1).type, 'unregisterTreeDataProvider');
    const count = events.length;
    refresh.fire();
    view.dispose();
    assert.equal(events.length, count);
  }));

apiCase([
  'TreeView.visible', 'TreeView.onDidChangeVisibility', 'TreeViewVisibilityChangeEvent.visible',
  'TreeView.selection', 'TreeView.onDidChangeSelection', 'TreeViewSelectionChangeEvent.selection',
  'TreeView.onDidExpandElement', 'TreeView.onDidCollapseElement', 'TreeViewExpansionEvent.element',
  'TreeView.onDidChangeCheckboxState', 'TreeCheckboxChangeEvent.items', 'TreeItem.checkboxState',
  'TreeItemCheckboxState.Checked', 'TreeItemCheckboxState.Unchecked', 'TreeItem.id',
  'TreeViewOptions.manageCheckboxStateManually', 'TreeViewOptions.showCollapseAll',
  'TreeView.reveal', 'TreeDataProvider.getParent', 'TreeView.badge', 'ViewBadge.tooltip', 'ViewBadge.value'
], 'tree interactions and nested reveals round trip through desktop handles without serializing extension elements', () =>
  probe(async ({ assert, host, v, events, replies }) => {
    const { transformSync } = await import('esbuild');
    const src = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
    const methods = src.slice(src.indexOf('private _handleMessage('), src.indexOf('private _onExecuteWorkbenchCommand(')) +
      src.slice(src.indexOf('private _onRegisterTreeDataProvider('), src.indexOf('private async _setupTauriWatchListener('));
    const code = transformSync('class Bridge {' + methods + '}', { loader: 'ts' }).code;
    const ui = new Function('IViewsService', code + 'return new Bridge()')({});
    const visibility = new v.EventEmitter(), checks = new v.EventEmitter(), expansion = new v.EventEmitter();
    const collapse = new v.EventEmitter(), selected = new v.EventEmitter();
    const calls = [], observations = [], parents = [], viewId = 'demo.tree';
    let roots, response;
    const tree = {
      visible: false, onDidChangeVisibility: visibility.event, onDidChangeSelectionAndFocus: selected.event,
      onDidExpandItem: expansion.event, onDidCollapseItem: collapse.event, onDidChangeCheckboxState: checks.event,
      async refresh() { roots = await tree.dataProvider.getChildren(); },
      async expand(items) {
        for (const item of [items].flat()) {
          calls.push('expand:' + item.label.label);
          item.children ??= await tree.dataProvider.getChildren(item);
          expansion.fire(item);
        }
      },
      async reveal(item) { calls.push('reveal:' + item.label.label); },
      setSelection(selection) { selected.fire({ selection }); },
      setFocus(item) { if (item) calls.push('focus:' + item.label.label); }
    };
    const service = { async openView(id, focus) {
      assert.equal(id, viewId);
      calls.push('open:' + focus);
      visibility.fire(true);
      return tree;
    } };
    Object.assign(ui, {
      _treeDataProviders: new Map(), _getOrCreateTreeView: () => tree,
      instantiationService: { invokeFunction: fn => fn({ get: () => service }) },
      _tabGroups: { windowId: 'main' }, _nextId: () => 1, logService: { trace() {}, warn() {} },
      _send(msg) {
        if (msg.type === 'messageResponse') response.resolve(msg.params.value);
        else if (msg.type !== 'activateByEvent') void host.handleMessage({ ...msg, sidexWindowId: 'main' });
      },
      async _request(type, params) {
        const result = await host.handleMessage({ type, params, sidexWindowId: 'main' });
        return JSON.parse(JSON.stringify(result.result));
      }
    });
    replies.treeViewReveal = event => {
      response = Promise.withResolvers();
      ui._handleMessage(event);
      return response.promise;
    };
    const nodes = Array.from({ length: 7 }, (_, i) => ({ i }));
    for (const node of nodes) node.circular = node;
    const boxes = nodes.map(({ i }) => {
      const item = new v.TreeItem(String(i), v.TreeItemCollapsibleState.Collapsed);
      item.id = 'node-' + i;
      item.checkboxState = i === 1 ? { state: v.TreeItemCheckboxState.Unchecked, tooltip: 'Select' } : v.TreeItemCheckboxState.Checked;
      return item;
    });
    const provider = {
      getParent(node) { parents.push(node.i); return nodes[node.i - 1]; },
      getChildren(node) { return node ? nodes.slice(node.i + 1, node.i + 2) : [nodes[0]]; },
      getTreeItem(node) { return boxes[node.i] ?? new v.TreeItem('Missing'); }
    };
    const view = v.window.createTreeView(viewId, { treeDataProvider: provider, showCollapseAll: true, manageCheckboxStateManually: true });
    assert.equal(view.visible, false);
    view.onDidChangeVisibility(e => observations.push(['visible', e.visible]));
    view.onDidChangeSelection(e => observations.push(['selection', ...e.selection]));
    view.onDidExpandElement(e => observations.push(['expand', e.element]));
    view.onDidCollapseElement(e => observations.push(['collapse', e.element]));
    view.onDidChangeCheckboxState(e => observations.push(['boxes', ...e.items]));
    ui._handleMessage(events.at(-1));
    assert.equal(tree.showCollapseAllAction, true);
    assert.equal(tree.manuallyManageCheckboxes, true);
    await view.reveal({ i: 1 }, { focus: true, expand: 5 });
    assert.deepEqual(parents, [1, 0]);
    assert.deepEqual(calls, ['open:true', 'expand:0', 'reveal:1', 'focus:1', 'expand:1', 'expand:2', 'expand:3']);
    assert.equal(view.visible, true);
    assert.equal(view.selection[0], nodes[1]);
    const item = roots[0].children[0];
    assert.equal(roots[0].checkbox.isChecked, true);
    assert.deepEqual(item.checkbox, { isChecked: false, tooltip: 'Select' });
    visibility.fire(true);
    selected.fire({ selection: [item] });
    collapse.fire(item);
    item.checkbox.isChecked = true;
    checks.fire([item]);
    assert.equal(boxes[1].checkboxState, v.TreeItemCheckboxState.Checked);
    assert.deepEqual(observations, [
      ['visible', true], ['expand', nodes[0]], ['selection', nodes[1]], ['expand', nodes[1]],
      ['expand', nodes[2]], ['expand', nodes[3]], ['collapse', nodes[1]], ['boxes', [nodes[1], 1]]
    ]);
    await host.handleMessage({ type: 'treeViewEvent', sidexWindowId: 'other', params: { viewId, visible: false } });
    assert.equal(view.visible, true);
    view.badge = { tooltip: 'Pending', value: 2 };
    ui._handleMessage(events.at(-1));
    assert.deepEqual(tree.badge, view.badge);
    view.badge = undefined;
    ui._handleMessage(events.at(-1));
    assert.equal(tree.badge, undefined);
    const initial = tree.dataProvider;
    await host.handleMessage({ type: 'disposeWorkspaceContext', sidexWindowId: 'main' });
    ui._ws = {};
    tree.visible = true;
    ui._handleMessage(events.find(event => event.type === 'createTreeView'));
    assert.notEqual(tree.dataProvider, initial);
    assert.equal(view.visible, true);
    await view.reveal(nodes[0], { select: false });
    assert.deepEqual(view.selection, []);
    assert.equal(calls.at(-1), 'reveal:0');
    await assert.rejects(view.reveal({ i: -1 }), /Tree item not found/);
    view.badge = { tooltip: 'Pending', value: 3 };
    ui._handleMessage(events.at(-1));
    view.dispose();
    ui._handleMessage(events.at(-1));
    assert.equal(tree.badge, undefined);
    assert.equal(tree.dataProvider, undefined);
    for (const emitter of [visibility, selected, checks, expansion, collapse]) assert.equal(emitter._listeners.length, 0);
    const missing = v.window.createTreeView(viewId, { treeDataProvider: {} });
    await assert.rejects(missing.reveal(nodes[0]), /getParent/);
    missing.dispose();
  }));

apiCase(['TreeViewOptions.dragAndDropController', 'TreeDragAndDropController', 'TreeDragAndDropController.dragMimeTypes',
  'TreeDragAndDropController.dropMimeTypes', 'TreeDragAndDropController.handleDrag', 'TreeDragAndDropController.handleDrop'],
'desktop tree transfers route only advertised text across views and cancel pending drops', () =>
  probe(async ({ assert, host, v, events }) => {
    const { transformSync } = await import('esbuild');
    const { VSDataTransfer, createStringDataTransferItem } = await import('./src/vs/base/common/dataTransfer.ts');
    const src = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
    const methods = src.slice(src.indexOf('private _onRegisterTreeDataProvider('), src.indexOf('private _onTreeViewUpdate('));
    const code = transformSync('class Bridge {' + methods + '}', { loader: 'ts' }).code;
    const ui = new Function('VSDataTransfer', 'createStringDataTransferItem', 'generateUuid', code + 'return new Bridge()')
      (VSDataTransfer, createStringDataTransferItem, () => crypto.randomUUID());
    const views = { from: {}, to: {} }, types = ['text/plain', 'text/uri-list'];
    let input, output, cancel, payload;
    Object.assign(ui, {
      _treeDataProviders: new Map(), _getOrCreateTreeView: id => views[id], _nextId: () => 1,
      _send: m => { if (m.type !== 'activateByEvent') void host.handleMessage(m); },
      async _request(type, params) {
        payload = JSON.stringify(params);
        return (await host.handleMessage({ type, params: JSON.parse(payload) })).result;
      }
    });
    const nodes = {};
    for (const id of ['from', 'to']) {
      const node = { id }; node.self = node;
      v.window.createTreeView(id, {
        treeDataProvider: { getChildren: () => [node], getTreeItem: () => new v.TreeItem(id) },
        dragAndDropController: {
          dragMimeTypes: types, dropMimeTypes: types,
          handleDrag(items, transfer) {
            input = items[0];
            transfer.set(types[0], new v.DataTransferItem('name'));
            transfer.set(types[1], new v.DataTransferItem('file:///path'));
            transfer.set('text/private', new v.DataTransferItem('secret'));
          },
          async handleDrop(target, transfer, token) {
            output = [target, await transfer.get(types[0]).asString(), await transfer.get(types[1]).asString()];
            await new Promise(resolve => token.onCancellationRequested(() => { cancel = true; resolve(); }));
          }
        }
      });
      ui._onRegisterTreeDataProvider(id, false, events.at(-1));
      nodes[id] = [node, (await views[id].dataProvider.getChildren())[0]];
    }
    const source = new v.CancellationTokenSource();
    const drag = views.from.dragAndDropController, drop = views.to.dragAndDropController;
    assert.deepEqual(drag.dragMimeTypes, types);
    assert.deepEqual(drop.dropMimeTypes, types);
    const transfer = await drag.handleDrag([nodes.from[1].handle], 'operation', source.token);
    assert.equal(input, nodes.from[0]);
    assert.equal(transfer.get('text/private'), undefined);
    transfer.append('text/private', createStringDataTransferItem('secret'));
    const pending = drop.handleDrop(transfer, nodes.to[1], source.token);
    await Bun.sleep(0);
    assert.deepEqual(output, [nodes.to[0], 'name', 'file:///path']);
    assert.equal(payload.includes('secret'), false);
    source.cancel();
    await pending;
    assert.equal(cancel, true);
    assert.equal(await drag.handleDrag([], 'cancelled', source.token), undefined);
    ui._onUnregisterTreeDataProvider('to');
    assert.equal(views.to.dragAndDropController, undefined);
  }));
