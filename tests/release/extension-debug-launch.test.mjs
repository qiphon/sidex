import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'bun:test';
import { transformSync } from 'esbuild';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Use the desktop dispatcher and extension API across the same JSON boundary as the WebSocket.
const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
const dispatch = source.slice(source.indexOf('private _handleMessage('), source.indexOf('private _onExecuteWorkbenchCommand('));
const start = source.slice(source.indexOf('private async _onStartDebugging('), source.indexOf('private async _onStopDebugging('));
const { code } = transformSync(`class Bridge { ${dispatch} ${start} }`, { loader: 'ts' });

test('showing the debug console applies deferred styling even with no session or tree input', () => {
  const repl = readFileSync('src/vs/workbench/contrib/debug/browser/repl.ts', 'utf8');
  const start = repl.indexOf('this.onDidChangeBodyVisibility(visible =>');
  const listener = repl.slice(start, repl.indexOf('\n\t\t);', start));
  const { code } = transformSync('function register() { ' + listener + ' }', { loader: 'ts' });
  const register = new Function(code + ';return register;')();
  const calls = [];
  let session;
  const view = {
    onDidChangeBodyVisibility(fn) { this.show = fn; },
    model: {}, styleChangedWhenInvisible: true, debugService: { getViewModel: () => ({ focusedSession: session }) },
    tree: {
      getInput: () => session,
      updateChildren() {
        if (!session) throw new Error('TreeError [DebugRepl] Tree input not set');
        calls.push('children');
      },
    },
    replInput: { setModel() {} }, setMode() {}, updateInputDecoration() {}, refreshReplElements() {},
    onDidStyleChange() { calls.push('style'); },
  };
  register.call(view);
  view.show(false);
  assert.deepEqual(calls, []);
  view.show(true);
  assert.deepEqual(calls, ['style']);
  assert.equal(view.styleChangedWhenInvisible, false);
  session = {};
  view.styleChangedWhenInvisible = true;
  view.show(true);
  assert.deepEqual(calls, ['style', 'children', 'style']);
});

function debugTest(body) {
  const shim = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      import { URI } from './src/vs/base/common/uri.ts';
      const host = require('./src-tauri/extension-host/host.cjs');
      const vs = require('vscode');
      ${code}
      const calls = [];
      const replies = [];
      const launch = { name: 'Python workspace' };
      const folder = { uri: vs.Uri.file('/repo/Python #项目'), name: 'Python workspace', index: 1 };
      const bridge = new Bridge();
      bridge._tabGroups = { windowId: 'python' };
      bridge._ws = {};
      bridge.logService = { warn() {} };
      bridge.debugService = {
        getConfigurationManager: () => ({
          getLaunch(uri) { return uri?.toString() === folder.uri.toString() ? launch : undefined; }
        }),
        async startDebugging(...args) { calls.push(args); return false; }
      };
      bridge._send = message => {
        replies.push(message);
        host.handleMessage(JSON.parse(JSON.stringify(message)));
      };
      host._activeWindowId = 'python';
      host.on('event', event => {
        if (event.type !== 'startDebugging') return;
        const message = JSON.parse(JSON.stringify(event));
        bridge._handleMessage(message);
        Object.assign(new Bridge(), bridge, { _tabGroups: { windowId: 'other' } })._handleMessage(message);
      });
      try {
        ${body}
        process.exit(0);
      } catch (error) { console.error(error); process.exit(1); }
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root }, timeout: 4000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

test('named Python debug launches use the selected workspace and return its actual decision', () => {
  debugTest(`
    assert.equal(await vs.debug.startDebugging(folder, 'Python: current file'), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], launch);
    assert.equal(calls[0][1], 'Python: current file');
    assert.equal(replies.length, 1);
  `);
});

test('inline debug launches support noDebug, propagate errors and discard replies after reconnection', () => {
  debugTest(`
    const config = { type: 'debugpy', name: 'File', request: 'launch', program: 'app.py' };
    bridge.debugService.startDebugging = async (...args) => { calls.push(args); return true; };
    assert.equal(await vs.debug.startDebugging(undefined, config, { noDebug: true }), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], undefined);
    assert.deepEqual(calls[0][1], config);
    assert.equal(calls[0][2].noDebug, true);
    bridge.debugService.startDebugging = async () => { throw new Error('Missing launch configuration'); };
    await assert.rejects(vs.debug.startDebugging(folder, 'Missing'), /Missing launch configuration/);
    const pending = Promise.withResolvers();
    bridge.debugService.startDebugging = () => pending.promise;
    bridge._handleMessage({ type: 'startDebugging', requestId: 8, config });
    bridge._ws = {};
    pending.resolve(true);
    await Bun.sleep(0);
    assert.equal(replies.length, 2);
  `);
});
