import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { deadline, fixture, stopChild } from '../bun-migration/helpers.mjs';

test('desktop catalog follows the installed list and current enablement, including a change of profile', async () => {
  const { readEnabledExtensions } = await import('../../src/vs/workbench/contrib/extensions/browser/desktopExtensionCatalog.ts');
  const local = (id, scheme = 'file', type = 1) => ({
    identifier: { id }, type, manifest: { version: '1.0.0' }, isValid: true,
    location: { scheme, fsPath: '/extensions/' + id },
  });
  let installed = [local('test.enabled'), local('test.disabled'), local('test.remote', 'https'),
    { ...local('test.invalid'), isValid: false }, local('vscode.core', 'tauri', 0)];
  const management = { getInstalled: async () => installed };
  const enablement = {
    getEnablementStates(items) { return items.map(e => e.identifier.id === 'test.disabled' ? 0 : 1); },
    isEnabledEnablementState(state) { return state === 1; },
  };
  expect(await readEnabledExtensions(management, enablement)).toEqual([
    { id: 'test.enabled', version: '1.0.0', path: '/extensions/test.enabled' },
    { id: 'vscode.core', version: '1.0.0', path: null },
  ]);
  installed = [local('test.disabled')];
  expect(await readEnabledExtensions(management, enablement)).toEqual([]);
});

async function withDesktopHost(mode, check) {
  const f = fixture('sidex-profile-');
  let child, lines, socket;
  try {
    const plugin = (dir, name, version = '1.0.0') => {
      const manifest = { publisher: 'fixture', name, version, main: './index.cjs', activationEvents: ['*'] };
      f.write('extensions/' + dir + '/package.json', JSON.stringify(manifest));
      f.write('extensions/' + dir + '/index.cjs', "exports.activate = () => require('fs').writeFileSync(__dirname + '/ran', 'yes');");
      return { identifier: { id: 'fixture.' + name }, packageJson: manifest,
        extensionLocation: { scheme: 'file', path: path.join(f.root, 'extensions', dir) } };
    };
    const enabled = plugin('enabled', 'enabled');
    const hidden = plugin('orphan', 'hidden');
    const newer = plugin('duplicate', 'enabled', '2.0.0');
    const replaced = plugin('replaced', 'unexpected');
    const listed = [enabled, { ...replaced, identifier: { id: 'fixture.original' } }];
    const init = f.write('init.json', mode === 'broken' ? '{' : JSON.stringify({ extensions: listed }));
    const env = {
      ...process.env, SIDEX_SESSION_ID: 'profile-test', SIDEX_INIT_DATA_FILE: init,
      SIDEX_EXTENSION_SEARCH_PATHS: JSON.stringify([path.join(f.root, 'extensions')]),
      SIDEX_USER_DATA_DIR: f.root, SIDEX_GLOBAL_STORAGE_DIR: f.root,
    };
    child = spawn(process.execPath, ['--no-install', path.resolve('src-tauri/extension-host/server.cjs')], {
      cwd: f.root, env, stdio: ['pipe', 'pipe', 'inherit'],
    });
    lines = createInterface({ input: child.stdout });
    const [line] = await deadline(once(lines, 'line'), 'server port');
    socket = new WebSocket('ws://127.0.0.1:' + JSON.parse(line).port + '/');
    const [event] = await deadline(once(socket, 'message'), 'catalog');
    let seq = 0;
    const request = async (type, params = {}) => {
      const id = ++seq;
      const response = new Promise(resolve => {
        socket.onmessage = ({ data }) => {
          const message = JSON.parse(data);
          if (message.id === id) resolve(message);
        };
      });
      socket.send(JSON.stringify({ id, type, params }));
      return deadline(response, type);
    };
    await request('getExtensionState');
    await check(JSON.parse(event.data), request, { enabled, hidden, newer, replaced });
  } finally {
    socket?.close();
    lines?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.stdin.end();
      try { await deadline(closed, 'server shutdown', 5000); }
      finally { await stopChild(child); }
    }
    f.dispose();
  }
}

test('unreadable desktop startup list never falls back to installed or working directory contents', async () => {
  await withDesktopHost('broken', async (handshake, request, { hidden }) => {
    expect(handshake.extensions).toEqual([]);
    expect((await request('loadExtension', { extensionPath: hidden.extensionLocation.path })).error).toBeTruthy();
  });
}, 20000);

test('worker rejects unlisted hot loads, same-ID copies and manifests replaced before activation', async () => {
  await withDesktopHost('valid', async (_, request, { enabled, hidden, newer, replaced }) => {
    expect((await request('activateExtension', { extensionId: enabled.identifier.id })).error).toBeUndefined();
    expect(existsSync(path.join(enabled.extensionLocation.path, 'ran'))).toBe(true);
    for (const entry of [hidden, newer, replaced]) {
      expect((await request('loadExtension', { extensionPath: entry.extensionLocation.path })).error).toBeTruthy();
      expect(existsSync(path.join(entry.extensionLocation.path, 'ran'))).toBe(false);
    }
  });
}, 20000);

test('the installation shown in Extensions takes precedence before enablement is checked', async () => {
  const { readEnabledExtensions } = await import('../../src/vs/workbench/contrib/extensions/browser/desktopExtensionCatalog.ts');
  const local = {
    identifier: { id: 'Test.Tool' }, type: 1, isValid: true,
    manifest: { version: '1.0.0' }, location: { scheme: 'file', fsPath: '/installed' },
  };
  const system = { ...local, type: 0, identifier: { id: 'test.tool' } };
  const management = { getInstalled: async () => [local, system] };
  const enablement = {
    getEnablementStates: items => items.map(item => item === system),
    isEnabledEnablementState: state => state,
  };
  expect(await readEnabledExtensions(management, enablement)).toEqual([]);
  const workspace = { ...local, isWorkspaceScoped: true, location: { scheme: 'file', fsPath: '/workspace' } };
  management.getInstalled = async () => [workspace, system, local];
  enablement.getEnablementStates = items => items.map(() => true);
  expect(await readEnabledExtensions(management, enablement)).toEqual([
    { id: 'test.tool', version: '1.0.0', path: '/workspace' },
  ]);
});

test('a live change of catalog disconnects the old worker even if its replacement fails', async () => {
  const { transform } = await import('esbuild');
  const { Sequencer } = await import('../../src/vs/base/common/async.ts');
  const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
  const methods = source.slice(source.indexOf('private _refreshCatalog('), source.indexOf('private async _init()'));
  const { code } = await transform('class Bridge { ' + methods + ' }', { loader: 'ts' });
  const Bridge = new Function(code + '; return Bridge;')();
  const calls = [];
  const bridge = Object.assign(new Bridge(), {
    _catalogQueue: new Sequencer(), _store: { isDisposed: false },
    _profileExtensions: [{ id: 'sample.old', version: '1.0.0', path: '/old' }],
    _pendingInstalledExtensions: new Map([['sample.old', {}]]),
    _readProfileExtensions: async () => [],
    _replaceHostConnection: port => calls.push(['disconnect', port]),
    _restartDesktopHost: async () => { calls.push(['restart']); throw new Error('unavailable'); },
  });
  await expect(bridge._refreshCatalog()).rejects.toThrow('unavailable');
  expect(calls).toEqual([['disconnect', undefined], ['restart']]);
  expect(bridge._pendingInstalledExtensions.size).toBe(0);
  bridge._restartDesktopHost = async () => calls.push(['retry']);
  await bridge._refreshCatalog();
  await bridge._refreshCatalog();
  expect(calls.filter(([name]) => name === 'retry')).toHaveLength(1);
});
