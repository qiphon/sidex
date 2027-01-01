import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mainWindow } from '../../src/vs/base/browser/window.ts';
import { CancellationToken } from '../../src/vs/base/common/cancellation.ts';
import { consumeStream } from '../../src/vs/base/common/stream.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { CommandsRegistry } from '../../src/vs/platform/commands/common/commands.ts';
import { TauriUserDataProvider } from '../../src/vs/platform/files/browser/tauriUserDataProvider.ts';

function mockTauri(t, invoke) {
  const prior = mainWindow.__TAURI_INTERNALS__;
  const eventPlugin = mainWindow.__TAURI_EVENT_PLUGIN_INTERNALS__;
  const desktop = globalThis.__SIDEX_TAURI__;
  const callbacks = [];
  mainWindow.__TAURI_INTERNALS__ = {
    invoke,
    transformCallback: callback => callbacks.push(callback) - 1,
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } }
  };
  mainWindow.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  globalThis.__SIDEX_TAURI__ = true;
  t.after(() => {
    mainWindow.__TAURI_INTERNALS__ = prior;
    mainWindow.__TAURI_EVENT_PLUGIN_INTERNALS__ = eventPlugin;
    globalThis.__SIDEX_TAURI__ = desktop;
  });
  return callbacks;
}

const settings = URI.parse('vscode-userdata:/User/settings.json');
const root = URI.file(process.platform === 'win32' ? 'C:/SideX/UserData' : '/SideX/UserData');
const settingsPath = URI.joinPath(root, 'User', 'settings.json').fsPath;
const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');

test('user settings editor reads JSON from the native profile path through the streaming API', async t => {
  const content = new TextEncoder().encode('{"editor.fontSize": 18}');
  const reads = [];
  mockTauri(t, async (command, args) => {
    if (command === 'get_user_data_dir') return root.fsPath;
    assert.equal(command, 'read_file_chunk');
    reads.push(args.path);
    return content.buffer;
  });
  const provider = new TauriUserDataProvider();
  t.after(() => provider.dispose());
  const stream = provider.readFileStream(settings, {}, CancellationToken.None);
  const data = await consumeStream(stream, chunks => Buffer.concat(chunks));
  assert.equal(data.toString(), '{"editor.fontSize": 18}');
  assert.deepEqual(reads, [settingsPath]);
});

test('profile settings watch uses the disk path and reports changes with the profile URI', async t => {
  let watched;
  let handler;
  const changes = [];
  const callbacks = mockTauri(t, async (command, args) => {
    if (command === 'get_user_data_dir') return root.fsPath;
    if (command === 'plugin:event|listen') { handler = callbacks[args.handler]; return 1; }
    if (command === 'watch_start') { watched = args.paths; return 17; }
  });
  const provider = new TauriUserDataProvider();
  provider.onDidChangeFile(events => changes.push(...events));
  const watch = provider.watch(settings, { recursive: false, excludes: [] });
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(watched, [settingsPath]);
    handler({ payload: { watch_id: 17, events: [
      { path: settingsPath, kind: 'modified' },
      { path: URI.joinPath(root, '..', 'other', 'settings.json').fsPath, kind: 'modified' }
    ] } });
    assert.deepEqual(changes.map(change => change.resource.toString()), [settings.toString()]);
  } finally {
    watch.dispose();
    provider.dispose();
  }
});

test('macOS app menu exposes global settings and forwards it to the registered settings editor command', () => {
  const menu = read('src-tauri/src/lib.rs').split('let sidex_menu = ')[1].split('let menu = ')[0];
  assert.match(menu, /MenuItemBuilder::with_id\("settings", "Settings\.\.\."\)\s*\.accelerator\("CmdOrCtrl\+,"\)/);
  assert.match(read('src/main.ts'), /settings: 'workbench\.action\.openSettings2'/);
});

test('desktop zoom commands apply successive native zoom steps and reset to 100%', async t => {
  const zoom = [];
  const saved = [];
  mockTauri(t, async (command, args) => {
    if (command === 'storage_set') {
      assert.equal(args.key, 'sidex.windowZoomLevel');
      saved.push(args.value);
      return;
    }
    assert.equal(command, 'plugin:webview|set_webview_zoom');
    assert.equal(args.label, 'main');
    zoom.push(args.value);
  });
  await import('../../src/vs/workbench/browser/actions/tauriZoom.contribution.ts');
  const command = id => CommandsRegistry.getCommand(`workbench.action.${id}`).handler({});
  await Promise.all([command('zoomIn'), command('zoomIn')]);
  await command('zoomOut');
  await command('zoomReset');
  assert.deepEqual(zoom, [1.2, 1.44, 1.2, 1]);
  assert.deepEqual(saved, ['1', '2', '1', '0']);
  assert.match(read('src/vs/workbench/workbench.web.main.ts'), /import '\.\/browser\/actions\/tauriZoom\.contribution\.js'/);
  assert.ok(JSON.parse(read('src-tauri/capabilities/default.json')).permissions.includes('core:webview:allow-set-webview-zoom'));
});

test('desktop restores zoom before queued shortcuts and only remembers successful changes', async t => {
  const zoom = [];
  let saved = '-2';
  let rejectZoom = false;
  mockTauri(t, async (command, args) => {
    if (command === 'storage_get') {
      assert.equal(args.key, 'sidex.windowZoomLevel');
      return saved;
    }
    if (command === 'storage_set') { saved = args.value; return; }
    assert.equal(command, 'plugin:webview|set_webview_zoom');
    if (rejectZoom) throw Error('Webview unavailable');
    zoom.push(args.value);
  });
  const { restoreWindowZoom } = await import('../../src/vs/workbench/browser/actions/tauriZoom.contribution.ts');
  const command = id => CommandsRegistry.getCommand(`workbench.action.${id}`).handler({});
  await Promise.all([restoreWindowZoom(), command('zoomIn')]);
  assert.deepEqual(zoom, [1.2 ** -2, 1.2 ** -1]);
  assert.equal(saved, '-1');
  rejectZoom = true;
  await assert.rejects(command('zoomIn'), /Webview unavailable/);
  assert.equal(saved, '-1');
  rejectZoom = false;
  await command('zoomIn');
  assert.equal(zoom.at(-1), 1);
  assert.equal(saved, '0');
});

test('invalid or inaccessible zoom preferences cannot block startup or manual zoom', async t => {
  const zoom = [];
  let saved;
  mockTauri(t, async (command, args) => {
    if (command === 'storage_get' && saved !== undefined) return saved;
    if (command.startsWith('storage_')) throw Error('Storage unavailable');
    zoom.push(args.value);
  });
  const { restoreWindowZoom } = await import('../../src/vs/workbench/browser/actions/tauriZoom.contribution.ts');
  for (saved of [null, '', 'NaN', '1.5', '6', '-6', undefined]) {
    await restoreWindowZoom();
  }
  assert.deepEqual(zoom, []);
  await CommandsRegistry.getCommand('workbench.action.zoomIn').handler({});
  await CommandsRegistry.getCommand('workbench.action.zoomReset').handler({});
  assert.deepEqual(zoom, [1.2, 1]);
});

test('mapped settings survive file replacement without redirecting other profile data', async t => {
  const previous = URI.joinPath(root, '..', '..', 'dev.sidex.app', 'UserData');
  const watches = [];
  const changes = [];
  let handler;
  const callbacks = mockTauri(t, async (command, args) => {
    if (command === 'get_user_data_dir') return previous.fsPath;
    if (command === 'get_user_settings_path') return { path: settingsPath };
    if (command === 'plugin:event|listen') { handler = callbacks[args.handler]; return 1; }
    if (command === 'watch_start') { watches.push(...args.paths); return 21; }
  });
  const provider = new TauriUserDataProvider();
  t.after(() => provider.dispose());
  provider.onDidChangeFile(events => changes.push(...events));
  const watch = provider.watch(settings.with({ path: '/User' }), { recursive: false, excludes: [] });
  t.after(() => watch.dispose());
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(watches.includes(URI.joinPath(root, 'User').fsPath));
  assert.ok(watches.includes(URI.joinPath(previous, 'User').fsPath));
  assert.equal(await provider.resolveFilePath(settings), settingsPath);
  const custom = '/User/profiles/other/settings.json';
  assert.equal(await provider.resolveFilePath(settings.with({ path: custom })), URI.joinPath(previous, custom).fsPath);
  for (const kind of ['created', 'modified']) {
    handler({ payload: { watch_id: 21, events: [
      { path: settingsPath, kind }, { path: URI.joinPath(previous, 'User/settings.json').fsPath, kind },
      { path: URI.joinPath(root, 'User/other.json').fsPath, kind }
    ] } });
  }
  assert.deepEqual(changes.map(change => change.resource.toString()), [settings.toString(), settings.toString()]);
});
