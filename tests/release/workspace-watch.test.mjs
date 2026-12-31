import { expect, test } from 'bun:test';
import { mainWindow } from '../../src/vs/base/browser/window.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { TauriFileSystemProvider } from '../../src/vs/platform/files/browser/tauriFileSystemProvider.ts';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

async function withDesktop(run) {
  const prior = mainWindow.__TAURI_INTERNALS__;
  const plugin = mainWindow.__TAURI_EVENT_PLUGIN_INTERNALS__;
  const callbacks = new Map(), stopped = [], listeners = new Map();
  let next = 1;
  const ready = Promise.withResolvers();
  const provider = new TauriFileSystemProvider();
  const changes = [];
  provider.onDidChangeFile(events => changes.push(...events));
  mainWindow.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  mainWindow.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'test-1' } },
    transformCallback(cb) { callbacks.set(next, cb); return next++; },
    async invoke(command, args) {
      if (command === 'plugin:event|listen') {
        expect(args.event).toBe('watch-batch:test-1');
        await ready.promise;
        listeners.set(args.handler, callbacks.get(args.handler));
        return args.handler;
      }
      if (command === 'plugin:event|unlisten') listeners.delete(args.eventId);
      if (command === 'watch_start') return Number(args.paths[0].split(/[\\/]/).pop());
      if (command === 'watch_stop') stopped.push(args.id);
    }
  };
  const send = id => {
    for (const cb of listeners.values()) cb({ payload: { watch_id: id, events: [{ path: '/file.kt', kind: 'modified' }] } });
  };
  const watch = id => provider.watch(URI.file('/test/' + id), { recursive: true, excludes: [] });
  try {
    await run({ ready, watch, send, listeners, stopped, changes, provider });
  } finally {
    ready.resolve();
    provider.dispose();
    await tick();
    mainWindow.__TAURI_INTERNALS__ = prior;
    mainWindow.__TAURI_EVENT_PLUGIN_INTERNALS__ = plugin;
  }
}

test('concurrent workspace watches share one listener and only forward their own live IDs', () =>
  withDesktop(async ({ ready, watch, send, listeners, stopped, changes, provider }) => {
    const watches = Array.from({ length: 12 }, (_, i) => watch(i + 1));
    ready.resolve();
    await tick();
    send(999); // Extension host subscriptions share the native event bus.
    expect(changes).toHaveLength(0);
    send(2);
    expect(changes).toHaveLength(1);
    watches[1].dispose();
    send(2);
    expect(changes).toHaveLength(1);
    expect(listeners.size).toBe(1);
    provider.dispose();
    await tick();
    expect(stopped.sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(listeners.size).toBe(0);
  }));

test('closing the workspace while listen is pending leaves no orphaned listener', () =>
  withDesktop(async ({ ready, watch, listeners }) => {
    const disposable = watch(1);
    await tick();
    disposable.dispose();
    ready.resolve();
    await tick();
    expect(listeners.size).toBe(0);
  }));

test('metadata sorting uses bounded requests and keeps per-file errors isolated', async () => {
  const prior = mainWindow.__TAURI_INTERNALS__;
  const provider = new TauriFileSystemProvider();
  const calls = [];
  const stat = path => ({ size: Number(path.split(/[\\/]/).pop()), modified: 42, created: 0, is_file: true });
  mainWindow.__TAURI_INTERNALS__ = { async invoke(command, { path, paths }) {
    calls.push([command, paths?.length]);
    if (command === 'stat') return stat(path);
    if (command === 'stat_many') return paths.map(p => p.endsWith('/13') || p.endsWith('\\13')
      ? { Err: 'ENOENT' } : { Ok: stat(p) });
    throw new Error(command);
  } };
  try {
    const result = await Promise.allSettled(Array.from({ length: 5000 }, (_, i) => provider.stat(URI.file('/files/' + i))));
    expect(calls.length).toBeLessThanOrEqual(40);
    expect(calls.every(([cmd, count]) => cmd === 'stat_many' && count <= 128)).toBeTrue();
    expect(result.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect(result[13].status).toBe('rejected');
    expect(result[4000].value.size).toBe(4000);
    expect(result[4999].value.mtime).toBe(42000);
    await provider.stat(URI.file('/files/23'));
    expect(calls.at(-1)[0]).toBe('stat');
  } finally {
    provider.dispose();
    mainWindow.__TAURI_INTERNALS__ = prior;
  }
});
