import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { DeferredPromise, raceTimeout } from '../../src/vs/base/common/async.ts';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
function compile(body, bindings) {
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js + '; return Fixture;')(...Object.values(bindings));
}

test('Restart Extension Host respects cancellation and awaits the desktop restart', async () => {
  const source = read('src/vs/workbench/browser/actions/developerActions.ts');
  const action = source.slice(source.indexOf('class RestartExtensionHostAction'), source.indexOf('class PolicyDiagnosticsAction'));
  const calls = [];
  let allowStop = false;
  let finishNative;
  const globals = {
    globalThis: { __SIDEX_TAURI__: true },
    Action2: class {},
    Categories: {},
    localize: (_id, text) => text,
    localize2: (_id, text) => text,
    IExtensionService: 'extensions',
    ICommandService: 'commands',
  };
  const Fixture = compile(action.replace('class RestartExtensionHostAction', 'class Fixture'), globals);
  const services = {
    extensions: {
      async stopExtensionHosts(reason) { calls.push(['stop', reason]); return allowStop; },
      async startExtensionHosts() { calls.push(['start']); },
    },
    commands: {
      executeCommand(id) { calls.push([id]); return new Promise(resolve => { finishNative = resolve; }); },
    },
  };
  const run = () => {
    let valid = true;
    try {
      return new Fixture().run({ get(id) {
        if (!valid) { throw new Error('Service accessor expired after invocation'); }
        return services[id];
      } });
    } finally {
      valid = false;
    }
  };
  await run();
  expect(calls).toEqual([['stop', 'Restart Extension Host']]);
  calls.length = 0;
  allowStop = true;
  let finished = false;
  const restart = run().then(() => { finished = true; });
  await Promise.resolve();
  expect(calls).toContainEqual(['_sidex.extHost.restart']);
  expect(finished).toBe(false);
  finishNative();
  await restart;
  expect(calls).toContainEqual(['start']);
});

test('desktop restart replaces the endpoint and waits for the new worker state', async () => {
  const source = read('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const methods = source.slice(source.indexOf('private _restartDesktopHost():'), source.indexOf('private _connect('));
  const calls = [];
  const Fixture = compile('class Fixture { ' + methods + ' }', {
    DeferredPromise,
    raceTimeout,
    restartExtensionPlatform: async () => { calls.push('native restart'); return { running: true, port: 32100, sessionId: 'new-session' }; },
  });
  const fixture = new Fixture();
  fixture._replaceHostConnection = port => calls.push(port);
  fixture.logService = { info() {} };
  let finished = false;
  const restart = fixture._restartDesktopHost().then(() => { finished = true; });
  expect(fixture._restartDesktopHost()).toBe(fixture._desktopRestart);
  await Promise.resolve();
  fixture._acceptRestartedHost({ running: true, port: 32100, sessionId: 'new-session' });
  expect(calls).toEqual(['native restart', 32100]);
  expect(finished).toBe(false);
  await fixture._restartWorkerReady.complete(true);
  await restart;
  expect(finished).toBe(true);
  expect(fixture._desktopRestart).toBeUndefined();
});

test('a restarted process that never responds fails the command and permits another restart', async () => {
  const source = read('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const methods = source.slice(source.indexOf('private _restartDesktopHost():'), source.indexOf('private _connect('));
  let processCount = 0;
  const Fixture = compile('class Fixture { ' + methods + ' }', {
    DeferredPromise,
    raceTimeout: async () => undefined,
    restartExtensionPlatform: async () => ({
      running: true, port: 32100, sessionId: String(++processCount),
    }),
  });
  const fixture = new Fixture();
  fixture._replaceHostConnection = () => {};
  await expect(fixture._restartDesktopHost()).rejects.toThrow('did not respond');
  await expect(fixture._restartDesktopHost()).rejects.toThrow('did not respond');
  expect(processCount).toBe(2);
});

test('SideX allows the four js-debug proposals without enabling unrelated extensions', () => {
  const source = read('src/vs/platform/product/common/product.ts');
  const configuration = source.slice(source.indexOf('Object.assign(product, {', source.indexOf('// Running out of sources', source.indexOf('// Web environment'))));
  const product = {};
  new Function('product', configuration.slice(0, configuration.indexOf('});') + 3))(product);
  expect(product.extensionEnabledApiProposals?.['ms-vscode.js-debug']).toEqual(['portsAttributes', 'workspaceTrust', 'tunnels', 'browser']);
  expect(product.extensionEnabledApiProposals?.['other.extension']).toBeUndefined();
});

test('a missing Bun endpoint retries once and never replaces a newer session', async () => {
  const source = read('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const methods = source.slice(source.indexOf('private async _recoverMissingTransport('), source.indexOf('private async _hotLoadInstalledExtension'));
  let attempts = 0;
  const connected = [];
  const Fixture = compile('class Fixture { ' + methods + ' }', {
    bootstrapExtensionPlatform: async () => {
      attempts++;
      return { transport: { endpoint: attempts === 2 ? '' : 'ws://127.0.0.1:2345/' } };
    },
  });
  const host = new Fixture();
  host._store = { isDisposed: false };
  host._connect = url => connected.push(url);
  host.logService = { warn() {}, info() {} };
  host.notificationService = { status: message => connected.push(message) };
  await host._recoverMissingTransport();
  expect(connected).toEqual(['ws://127.0.0.1:2345/']);
  await host._recoverMissingTransport();
  expect(connected[1]).toContain('Restart Extension Host');
  const pending = host._recoverMissingTransport();
  host._restartedSessionId = 'newer';
  await pending;
  expect(attempts).toBe(3);
  expect(connected).toHaveLength(2);
});

test('extension server advertises its bound loopback port without releasing it first', () => {
  const server = read('src-tauri/extension-host/server.cjs');
  expect(server).toMatch(/server\.listen\(0, '127\.0\.0\.1',[\s\S]*?const port = server\.address\(\)\.port;[\s\S]*?process\.stdout\.write/);
  expect(server).not.toContain('findFreePort');
});
