import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';
import { CommandsRegistry } from '../../src/vs/platform/commands/common/commands.ts';
import { MenuRegistry } from '../../src/vs/platform/actions/common/actions.ts';
import { CommandService } from '../../src/vs/workbench/services/commands/common/commandService.ts';

test('a palette entry can be invoked while its desktop host is still starting', async () => {
  const id = 'git-graph.view';
  const menu = MenuRegistry.addCommand({ id, title: 'View Git Graph', source: { id: 'mhutchie.git-graph', title: 'Git Graph' } });
  const service = new CommandService({ invokeFunction: fn => fn() }, {
    activateByEvent: async () => {}, whenInstalledExtensionsRegistered: async () => true
  }, { trace() {} });
  const previous = globalThis.__SIDEX_TAURI__;
  globalThis.__SIDEX_TAURI__ = true;
  let registration;
  const timer = setTimeout(() => { registration = CommandsRegistry.registerCommand(id, () => 'opened'); }, 30);
  try {
    expect(await service.executeCommand(id)).toBe('opened');
  } finally {
    clearTimeout(timer);
    registration?.dispose();
    menu.dispose();
    service.dispose();
    if (previous === undefined) delete globalThis.__SIDEX_TAURI__;
    else globalThis.__SIDEX_TAURI__ = previous;
  }
});

test('worker advertises contributed commands and waits for their owner to activate only once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidex-command-owner-'));
  const shim = prepareBunVscodeShim();
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'graph', publisher: 'fixture', main: './ext.cjs', contributes: { commands: [{ command: 'graph.view' }] } }));
    writeFileSync(join(dir, 'ext.cjs'), `
      const vscode = require('vscode');
      exports.activate = async () => {
        await new Promise(resolve => setTimeout(resolve, 200));
        globalThis.activations = (globalThis.activations || 0) + 1;
        vscode.commands.registerCommand('graph.view', value => 'opened ' + value);
      };
    `);
    const script = `(async () => {
      const assert = require('node:assert/strict');
      const host = require('./src-tauri/extension-host/host.cjs');
      const request = (type, params) => host.handleMessage({id:1, type, params});
      await request('loadExtension', {extensionPath:process.env.FIXTURE});
      assert.ok((await request('getExtensionState', {})).result.commands.includes('graph.view'));
      const [a,b] = await Promise.all([
        request('executeCommand', {command: 'graph.view', args:['one']}),
        globalThis.__sidex_vscode_shim__.commands.executeCommand('graph.view','two')
      ]);
      assert.deepEqual(a, {id:1, result:'opened one'});
      assert.equal(b, 'opened two');
      assert.equal(globalThis.activations, 1);
      console.log('commands verified');
    })().catch(e => { console.error(e); process.exitCode = 1; });`;
    const child = Bun.spawnSync([process.execPath, '-e', script], {
      env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules, FIXTURE: dir }, timeout: 4000
    });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString() || 'Worker timed out');
    expect(child.stdout.toString()).toContain('commands verified');
  } finally { cleanupBunVscodeShim(shim.root); rmSync(dir, { recursive: true, force:true }); }
});

test('Git Graph RS is routed at handshake even while worker state is pending', async () => {
  const { readFileSync } = await import('node:fs');
  const { transform } = await import('esbuild');
  const path = 'src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts';
  const source = readFileSync(path, 'utf8');
  const method = source.match(/\tprivate _onHandshake\([\s\S]+?(?=\n\tprivate _syncExtensionState\()/)[0];
  const { code } = await transform(`class TestHost { ${method} }`, { loader: 'ts' });
  const TestHost = new Function(code + '\nreturn TestHost;')();
  const host = new TestHost();
  const events = [];
  const registration = [];
  host.logService = { info() {} };
  host._syncExtensionState = () => new Promise(() => {});
  host._request = async type => { events.push(type); };
  host._onCommandRegistered = id => {
    events.push(id);
    registration.push(CommandsRegistry.registerCommand(id, () => 'panel opened'));
  };
  const id = 'git-graph-rs.view';
  try {
    void host._onHandshake({ extensionCount: 1, extensions: [{ id: 'neophack.git-graph-rs', commands: [id] }] });
    expect(events).toEqual(['resetPanels', id]);
    expect(CommandsRegistry.getCommand(id)?.handler()).toBe('panel opened');
  } finally {
    registration.forEach(entry => entry.dispose());
  }
});
