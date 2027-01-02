import assert from 'node:assert/strict';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function probe(run) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', [
      "import assert from 'node:assert/strict';",
      "const host = require('./src-tauri/extension-host/host.cjs');",
      "const v = require('vscode');",
      "host._activeWindowId = 'win';",
      "const events = [], wire = msg => JSON.parse(JSON.stringify(msg));",
      "host.on('event', msg => events.push(wire(msg)));",
      "const call = async (action, params) => { const m = await host.handleMessage({type: 'extensionExecution', params: wire({ action, windowId: 'win', ...params })});",
      " if (m.error) throw Error(m.error); return m.result && wire(m.result); };",
      "const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();",
      "const bridge = (methods, context) => { const code = new Bun.Transpiler({loader: 'ts'}).transformSync('class Bridge {' + methods + '}');",
      " return new Function(...Object.keys(context), code + 'return new Bridge()')(...Object.values(context)); };",
      "try { await (" + run + ")(); process.exit(0) } catch(error) {console.error(error.stack); process.exit(1)}"
    ].join('\n')], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root }, timeout: 6000 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

apiCase(['TaskPresentationOptions.reveal', 'TaskPresentationOptions.echo', 'TaskPresentationOptions.panel',
  'TaskPresentationOptions.showReuseMessage', 'TaskPresentationOptions.clear', 'TaskPresentationOptions.close',
  'TaskDefinition.[index]', 'ProcessExecutionOptions.env', 'ShellQuotingOptions.escape', 'ShellQuotingOptions.strong',
  'ShellQuotingOptions.weak', 'ShellExecutionOptions.executable', 'ShellExecutionOptions.shellArgs',
  'ShellExecutionOptions.shellQuoting', 'ShellExecutionOptions.env', 'ShellQuotedString.value', 'ShellQuotedString.quoting'],
'task resolution roundtrips structured shell words, environment overrides and explicit presentation flags', () => probe(async () => {
  const options = { executable: '/bin/zsh', shellArgs: ['-l', '-c'], env: { FLAG: 'custom' },
    shellQuoting: { escape: '\\', strong: "'", weak: '"' } };
  const command = { value: 'program name', quoting: v.ShellQuoting.Strong };
  const arg = { value: 'arg ${arg}', quoting: v.ShellQuoting.Weak };
  const presentation = { reveal: v.TaskRevealKind.Silent, panel: v.TaskPanelKind.Dedicated, echo: false,
    showReuseMessage: false, clear: true, close: false };
  const task = new v.Task({ type: 'demo', extra: [1, 2] }, v.TaskScope.Workspace, 'test', 'example',
    new v.ShellExecution(command, [arg], options));
  task.presentationOptions = presentation;
  const handle = v.tasks.registerTaskProvider('demo', {
    provideTasks: () => [task],
    resolveTask(value) {
      assert.deepEqual(value.definition.extra, [1, 2]);
      assert.deepEqual(value.presentationOptions, presentation);
      assert.deepEqual(value.execution.command, command);
      assert.deepEqual(value.execution.args, [arg]);
      assert.deepEqual(value.execution.options, options);
      value.execution = new v.ProcessExecution('bun', ['test'], { env: { RUN: 'true' } });
      return value;
    }
  }).handle;
  const [dto] = await call('provideTasks', { handle });
  const resolved = await call('resolveTask', { handle, task: dto });
  assert.deepEqual(resolved.execution.options.env, { RUN: 'true' });
  assert.deepEqual(resolved.presentationOptions, presentation);
}));

apiCase(['DebugSession.workspaceFolder', 'DebugConfiguration.[index]', 'DebugSessionOptions.parentSession',
  'DebugSessionOptions.lifecycleManagedByParent', 'DebugSessionOptions.consoleMode', 'DebugSessionOptions.noDebug',
  'DebugSessionOptions.compact', 'DebugSessionOptions.suppressSaveBeforeStart', 'DebugSessionOptions.suppressDebugToolbar',
  'DebugSessionOptions.suppressDebugStatusbar', 'DebugSessionOptions.suppressDebugView', 'DebugSessionOptions.testRun'],
'debug launches pass the chosen folder, inherited lifecycle, test references, save policy and UI suppression to the workbench', () =>
  probe(async () => {
    const { URI } = await import('./src/vs/base/common/uri.ts');
    const parent = { id: 'parent', compoundRoot: { name: 'App' } }, calls = [];
    const desktop = bridge(source.slice(source.indexOf('private async _onStartDebugging('), source.indexOf('private async _onStopDebugging(')), { URI });
    desktop.debugService = {
      getConfigurationManager: () => ({ getLaunch: uri => uri }),
      getModel: () => ({ getSession: id => id === 'parent' ? parent : undefined }),
      async startDebugging(...args) { calls.push(args); return true; }
    };
    desktop._send = msg => host.handleMessage(msg);
    desktop.logService = { warn() {} };
    host.on('event', msg => { if (msg.type === 'startDebugging') void desktop._onStartDebugging(wire(msg)); });
    host.handleMessage({ type: 'initialize', params: { windowId: 'win', workspaceFolders: ['/project'] } });
    const folder = v.workspace.workspaceFolders[0];
    const cfg = { type: 'demo', request: 'launch', name: 'Button', args: ['extra'] };
    await call('debugSession', { kind: 'focus', session: { ...parent, folderUri: folder.uri, configuration: cfg } });
    const session = v.debug.activeDebugSession;
    assert.equal(session.workspaceFolder.uri.toString(), folder.uri.toString());
    assert.deepEqual(session.configuration.args, ['extra']);
    const controller = v.tests.createTestController('demo', 'Demo');
    const run = controller.createTestRun(new v.TestRunRequest());
    const { runId, taskId } = events.find(e => e.action === 'testStart');
    const flags = { lifecycleManagedByParent: true, noDebug: false, compact: true,
      suppressDebugToolbar: true, suppressDebugStatusbar: false, suppressDebugView: true };
    await v.debug.startDebugging(folder, cfg, { ...flags, parentSession: session, testRun: run,
      consoleMode: v.DebugConsoleMode.MergeWithParent, suppressSaveBeforeStart: true });
    assert.equal(calls[0][0].toString(), folder.uri.toString());
    assert.deepEqual(calls[0][1], cfg);
    assert.deepEqual(calls[0][2], { ...flags, parentSession: parent, compoundRoot: parent.compoundRoot,
      repl: 'mergeWithParent', testRun: { runId, taskId }, saveBeforeRestart: false });
    assert.equal(calls[0][3], false);
    await v.debug.startDebugging(undefined, cfg, { consoleMode: v.DebugConsoleMode.Separate, suppressSaveBeforeStart: false });
    assert.equal(calls[1][2].repl, 'separate');
    assert.equal(calls[1][3], true);
    run.end();
    controller.dispose();
  }));

apiCase(['TerminalOptions.iconPath', 'TerminalOptions.color', 'TerminalOptions.shellIntegrationNonce',
  'ExtensionTerminalOptions.iconPath', 'ExtensionTerminalOptions.color', 'ExtensionTerminalOptions.location',
  'ExtensionTerminalOptions.isTransient', 'ExtensionTerminalOptions.shellIntegrationNonce',
  'TerminalEditorLocationOptions.viewColumn', 'TerminalEditorLocationOptions.preserveFocus', 'TerminalSplitLocationOptions.parentTerminal'],
'terminal editor columns, split parents, icon assets, shell nonce and color survive the real create request', () =>
  probe(async () => {
    const { URI } = await import('./src/vs/base/common/uri.ts');
    const desktop = bridge(source.slice(source.indexOf('private async _onTerminalMessage('), source.indexOf('private async _onStartDebugging(')), { URI });
    const plans = [], first = { onDisposed() {} };
    Object.assign(desktop, { _store: {}, _extTerminals: new Map(), terminalGroupService: { async showPanel() {} },
      terminalService: { async createTerminal(plan) { plans.push(plan); return first; } } });
    const color = new v.ThemeColor('terminal.ansiGreen');
    const parent = v.window.createTerminal({ name: 'Parent', color, iconPath: new v.ThemeIcon('tools'),
      shellIntegrationNonce: 'token-A', location: { viewColumn: 3, preserveFocus: true } });
    const server = await Bun.file('src-tauri/extension-host/server.cjs').text();
    const setup = server.slice(server.indexOf('  _setupIPC() {'), server.indexOf('  _onData(chunk) {'));
    const listeners = new Set(), delivered = [];
    for (const id of ['win', 'other']) {
      Object.assign(bridge(setup, {}), { _worker: { listeners }, _windowId: id, _sendJson() { delivered.push(id); } })._setupIPC();
    }
    for (const notify of listeners) notify({ type: 'sidex:host-event', event: events.at(-1) });
    assert.deepEqual(delivered, ['win']);
    await desktop._onTerminalMessage(events.at(-1));
    assert.deepEqual(plans[0].location, { viewColumn: 2, preserveFocus: true });
    assert.equal(plans[0].config.icon.id, 'tools');
    assert.equal(plans[0].config.color, color.id);
    assert.equal(plans[0].config.shellIntegrationNonce, 'token-A');
    const iconPath = { light: v.Uri.file('/light.svg'), dark: v.Uri.file('/dark.svg') };
    const pty = { onDidWrite: new v.EventEmitter().event, open() {}, close() {} };
    const child = v.window.createTerminal({ name: 'Child', color, iconPath, pty, isTransient: true,
      shellIntegrationNonce: 'token-B', location: { parentTerminal: parent } });
    assert.equal(child.creationOptions.location.parentTerminal, parent);
    await desktop._onTerminalMessage(events.at(-1));
    assert.equal(plans[1].location.parentTerminal, first);
    assert.equal(plans[1].config.color, color.id);
    assert.equal(plans[1].config.icon.dark.toString(), iconPath.dark.toString());
    assert.equal(plans[1].config.icon.light.toString(), iconPath.light.toString());
    assert.equal(plans[1].config.shellIntegrationNonce, 'token-B');
    assert.equal(plans[1].config.isTransient, true);
  }));

apiCase(['Pseudoterminal.onDidOverrideDimensions', 'Pseudoterminal.onDidChangeName', 'TerminalState.shell',
  'window.onDidChangeTerminalState', 'Terminal.name'],
'PTY dimension overrides, titles and shell changes travel in both directions and stop on disposal', () => probe(async () => {
  const { Event } = await import('./src/vs/base/common/event.ts');
  const { DesktopTerminalBridge } = await import('./src/vs/workbench/contrib/extensions/browser/desktopTerminalBridge.ts');
  const terminals = { instances: [], onDidCreateInstance: Event.None, onDidChangeActiveInstance: Event.None };
  const desktop = new DesktopTerminalBridge(terminals, 'win', msg => host._acceptTerminalEvent({ ...wire(msg), windowId: 'win' }));
  const dimensions = new v.EventEmitter(), names = new v.EventEmitter(), shell = new v.EventEmitter();
  const output = new v.EventEmitter(), state = [], changes = [];
  const terminal = v.window.createTerminal({ name: 'Build', pty: { open() {}, close() {},
    onDidWrite: output.event, onDidOverrideDimensions: dimensions.event, onDidChangeName: names.event } });
  const { terminalId } = events.at(-1);
  const pty = desktop.createPty(terminalId, 100, 30);
  pty.onDidChangeProperty(e => changes.push(e));
  const ui = bridge(source.slice(source.indexOf('private _handleMessage('), source.indexOf('private _onRegisterVirtualDocument(')), {});
  ui._tabGroups = { windowId: 'win' };
  ui._terminalBridge = desktop;
  host.on('event', msg => { if (msg.type.startsWith('terminalPty')) ui._handleMessage(wire(msg)); });
  await pty.start();
  names.fire('Running');
  dimensions.fire({ columns: 42, rows: 9 });
  dimensions.fire(undefined);
  assert.equal(terminal.name, 'Running');
  assert.deepEqual(changes, [{ type: 'title', value: 'Running' }, { type: 'overrideDimensions', value: { cols: 42, rows: 9 } },
    { type: 'overrideDimensions', value: undefined }]);
  v.window.onDidChangeTerminalState(t => state.push(t.state.shell));
  desktop.track({ title: 'Running', processId: 12, shellType: 'bash', onDidChangeShellType: shell.event,
    onDidInputData: Event.None, onExit: Event.None, onDisposed: Event.None,
    capabilities: { get() {}, onDidAddCwdDetectionCapability: Event.None, onDidAddCommandDetectionCapability: Event.None }
  }, terminalId);
  shell.fire('fish');
  shell.fire('fish');
  host._acceptTerminalEvent({ action: 'interaction', terminalId, windowId: 'win' });
  assert.deepEqual(state, ['bash', 'fish', 'fish']);
  assert.equal(terminal.state.shell, 'fish');
  pty.shutdown(false);
  dimensions.fire({ columns: 10, rows: 10 });
  names.fire('done');
  assert.equal(changes.length, 3);
  desktop.dispose();
}));

apiCase(['window.terminals', 'window.activeTerminal', 'Terminal.show', 'Terminal.dispose'],
'active terminals and lists stay in their originating window', () => probe(async () => {
  const run = (id, fn) => host._contextStorage.run(id, fn);
  const first = run('A', () => v.window.createTerminal('first'));
  const second = run('B', () => v.window.createTerminal('second'));
  run('A', () => first.show());
  run('B', () => second.show());
  run('A', () => {
    assert.deepEqual(v.window.terminals, [first]);
    assert.equal(v.window.activeTerminal, first);
    first.dispose();
    assert.equal(v.window.activeTerminal, undefined);
  });
  run('B', () => {
    assert.deepEqual(v.window.terminals, [second]);
    assert.equal(v.window.activeTerminal, second);
  });
}));
