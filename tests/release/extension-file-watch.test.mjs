import { workspaceStartup } from '../../src/vs/platform/files/browser/workspaceStartup.ts';
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Install the workspace API in a separate process so its module shim stays local.
function runWithWorkspace(script) {
  const { root } = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      const path = require('path');
      const host = require('./src-tauri/extension-host/host.cjs');
      host.initialize();
      const vs = globalThis.__sidex_vscode_shim__;
      const send = (type, params) => host.handleMessage({ id: 1, type, params });
      const first = path.resolve('example');
      const second = path.resolve('example-other');
      send('initialize', { workspaceFolders: [first, second] });
      const starts = [], stops = [], received = [];
      host.on('event', msg => {
        if (msg.type === 'startFileWatch') starts.push(msg);
        if (msg.type === 'stopFileWatch') stops.push(msg.watcherId);
      });
      const dispatch = (watcherId, paths, kind = 'modified') => send('fileWatchEvent', {
        watcherId, events: paths.map(file => ({ path: path.resolve(file), kind }))
      });
      ${script}
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 5000 });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return JSON.parse(result.stdout.toString());
  } finally {
    cleanupBunVscodeShim(root);
  }
}

test('CSS Peek only restarts for .gitignore in its RelativePattern folder', () => {
  const result = runWithWorkspace(`
    const watcher = vs.workspace.createFileSystemWatcher(new vs.RelativePattern(vs.workspace.workspaceFolders[0], '.gitignore'));
    watcher.onDidChange(uri => received.push(path.relative(first, uri.fsPath)));
    watcher.onDidCreate(() => received.push('created'));
    watcher.onDidDelete(() => received.push('deleted'));
    const { watcherId, paths, recursive } = starts[0];
    dispatch(watcherId, ['example/app.ts', 'example/.gitignore', 'example/src/.gitignore', 'example-other/.gitignore']);
    dispatch(watcherId, ['example/.gitignore'], 'renamed_from');
    dispatch(watcherId, ['example/.gitignore'], 'renamed_to');
    watcher.dispose();
    watcher.dispose();
    dispatch(watcherId, ['example/.gitignore']);
    console.log(JSON.stringify({ paths, first, recursive, received, stops, watcherId }));
  `);
  expect(result.received).toEqual(['.gitignore', 'deleted', 'created']);
  expect(result.paths).toEqual([result.first]);
  expect(result.recursive).toBe(false);
  expect(result.stops).toEqual([result.watcherId]);
});

test('a missing workspace folder for *.md is watched from its nearest existing parent without widening matches', () => {
  const result = runWithWorkspace(`
    const fs = require('node:fs');
    const root = process.env.SIDEX_BUN_SHIM_DIR;
    const parent = path.join(root, 'config');
    const base = path.join(parent, 'new', 'rules');
    fs.mkdirSync(parent);
    send('initialize', { workspaceFolders: [root] });
    const watcher = vs.workspace.createFileSystemWatcher(new vs.RelativePattern(base, '*.md'));
    watcher.onDidCreate(uri => received.push(path.basename(uri.fsPath)));
    const { watcherId, paths, recursive } = starts[0];
    fs.mkdirSync(base, { recursive: true });
    dispatch(watcherId, [path.join(parent, 'outside.md'), path.join(base, 'rule.md'),
      path.join(base, 'other.txt'), path.join(base, 'nested', 'ignored.md')], 'created');
    watcher.dispose();
    const existing = vs.workspace.createFileSystemWatcher(new vs.RelativePattern(base, '*.md'));
    existing.dispose();
    console.log(JSON.stringify({ paths, parent, recursive, received, stops, watcherId, base, existing: starts[1] }));
  `);
  expect(result.paths).toEqual([result.parent]);
  expect(result.recursive).toBe(true);
  expect(result.received).toEqual(['rule.md']);
  expect(result.existing.paths).toEqual([result.base]);
  expect(result.existing.recursive).toBe(false);
  expect(result.stops).toEqual([result.watcherId, result.existing.watcherId]);
});

test('overlapping watches deliver only to their owner and match nested brace globs across roots', () => {
  const result = runWithWorkspace(`
    const firstWatch = vs.workspace.createFileSystemWatcher('**/*.{css,scss,less}');
    const secondWatch = vs.workspace.createFileSystemWatcher('**/*');
    firstWatch.onDidChange(uri => received.push(path.basename(uri.fsPath)));
    secondWatch.onDidChange(() => received.push('second watch'));
    dispatch(starts[0].watcherId, ['example/a.css', 'example/b.ts', 'example-other/src/c.scss', 'outside/d.less']);
    dispatch(9999, ['example/unknown.css']);
    console.log(JSON.stringify(received));
  `);
  expect(result).toEqual(['a.css', 'c.scss']);
});

test('GitHD can watch its .git base while nested and absolute patterns keep their scope', () => {
  const result = runWithWorkspace(`
    const git = path.join(first, '.git');
    const cache = vs.workspace.createFileSystemWatcher(new vs.RelativePattern(git, '**'));
    const nested = vs.workspace.createFileSystemWatcher(new vs.RelativePattern(first, '*/bin/python'));
    const absolute = vs.workspace.createFileSystemWatcher(path.join(first, '**'));
    for (const watcher of [cache, nested, absolute]) watcher.onDidChange(uri => received.push(path.basename(uri.fsPath)));
    dispatch(starts[0].watcherId, ['example/.git/refs/heads/main', 'example/file.ts']);
    dispatch(starts[1].watcherId, ['example/env/bin/python', 'example/bin/python']);
    dispatch(starts[2].watcherId, ['example/src/test.ts', 'example-other/outside.ts']);
    console.log(JSON.stringify({ received, git, paths: starts[0].paths, recursive: starts[1].recursive }));
  `);
  expect(result.received).toEqual(['main', 'python', 'test.ts']);
  expect(result.paths).toEqual([result.git]);
  expect(result.recursive).toBe(true);
});

async function createBridge(start, listen) {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('\tprivate _activeWatches ='), source.indexOf('\tprivate _toWorkbenchAlignment('))
    + source.slice(source.indexOf('\tprivate async _setupTauriWatchListener('), source.indexOf('\tprivate async _provideSelectionRanges('));
  const { code } = await transform(`class Bridge { ${methods} }`
    .replaceAll("import('@tauri-apps/api/core')", 'Promise.resolve(tauri)')
    .replaceAll("import('@tauri-apps/api/event')", 'Promise.resolve(tauri)'), { loader: 'ts' });
  const stopped = [], sent = [];
  const Bridge = new Function('tauri', 'getCurrentWindow', 'workspaceStartup', `${code}\nreturn Bridge;`)({
    listen,
    invoke(command, params) {
      if (command === 'watch_start') return start(params);
      if (command === 'watch_stop') stopped.push(params.id);
    }
  }, () => ({ label: 'workspace-2' }), workspaceStartup);
  return Object.assign(new Bridge(), {
    _ws: {}, _connected: true, _store: { isDisposed: false }, _nextId: () => 1,
    _send: message => sent.push(message), logService: { info() {}, warn() {} }, stopped, sent,
  });
}

test('native watches allow explicit GitHD .git roots without scanning .git in normal workspaces', async () => {
  const ignored = [];
  const bridge = await createBridge(({ options }) => ignored.push(options.ignore_patterns), () => () => {});
  await bridge._onStartFileWatch(1, ['/repo/.git'], '**', true);
  await bridge._onStartFileWatch(2, ['C:\\repo\\.git'], '**', true);
  await bridge._onStartFileWatch(3, ['/repo'], '**', true);
  expect(ignored.map(patterns => patterns.includes('.git'))).toEqual([false, false, true]);
});

test('the workbench ignores Tauri batches owned by other windows, services or stopped watches', async () => {
  let emit, nextId = 40;
  const bridge = await createBridge(() => ++nextId, (name, handler) => {
    emit = watch_id => handler({ payload: { watch_id, events: [{ path: '/a.css', kind: 'modified', is_dir: false }] } });
    return () => {};
  });
  await bridge._onStartFileWatch(11, ['/'], '**/*', true);
  await bridge._onStartFileWatch(12, ['/'], '**/*.css', true);
  emit(777);
  emit(42);
  await bridge._onStopFileWatch(12);
  emit(42);
  expect(bridge.sent).toEqual([{
    id: 1, type: 'fileWatchEvent', params: { watcherId: 12, events: [{ path: '/a.css', kind: 'modified', is_dir: false }] }
  }]);
});

test('stopping a pending watch releases its late native ID without replacing a reused watcher ID', async () => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  let starts = 0;
  const bridge = await createBridge(() => {
    if (++starts === 2) return 42;
    started.resolve();
    return pending.promise;
  }, () => () => {});
  const first = bridge._onStartFileWatch(11, ['/'], '**/*', true);
  await started.promise;
  await bridge._onStopFileWatch(11);
  await bridge._onStartFileWatch(11, ['/'], '**/*', true);
  pending.resolve(41);
  await first;
  expect(bridge.stopped).toEqual([41]);
  await bridge._onStopFileWatch(11);
  expect(bridge.stopped).toEqual([41, 42]);
  expect(bridge._activeWatches.size).toBe(0);
});

test('a Tauri event listener that resolves after workbench disposal is released', async () => {
  const pending = Promise.withResolvers();
  const listening = Promise.withResolvers();
  let released = 0;
  const bridge = await createBridge(() => 41, () => {
    listening.resolve();
    return pending.promise;
  });
  const first = bridge._onStartFileWatch(11, ['/'], '**/*', true);
  await listening.promise;
  bridge._store.isDisposed = true;
  await bridge._onStopFileWatch(11);
  pending.resolve(() => { released++; });
  await first;
  expect(released).toBe(1);
  expect(bridge._tauriWatchUnlisten).toBeUndefined();
});

test('extension event channel is scoped to its window', async () => {
  let event;
  const bridge = await createBridge(() => 5, name => { event = name; return () => {}; });
  await bridge._onStartFileWatch(11, ['/repo'], '**', true);
  expect(event).toBe('watch-batch:workspace-2');
});
