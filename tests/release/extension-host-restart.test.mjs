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
