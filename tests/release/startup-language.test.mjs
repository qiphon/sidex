import { test, expect, afterEach } from 'bun:test';
import * as loader from '../../src/nls-loader.ts';
// Reproduce the release runner's order: workbench modules have installed readonly DOM accessors.
import { mainWindow } from '../../src/vs/base/browser/window.ts';

const id = 'MS-CEINTL.vscode-language-pack-zh-hans';
const pack = message => JSON.stringify({ contents: { command: { example: message } } });
const globals = ['localStorage', 'fetch', '_VSCODE_NLS_MESSAGES', '_VSCODE_NLS_LANGUAGE', '_VSCODE_PRODUCT_JSON'];
const properties = [...globals.map(key => [globalThis, key]), [mainWindow, '__TAURI_INTERNALS__'], [mainWindow.document, 'cookie']];
const original = properties.map(([target, key]) => Object.getOwnPropertyDescriptor(target, key));
afterEach(() => properties.forEach(([target, key], i) => {
  if (original[i]) Object.defineProperty(target, key, original[i]);
  else delete target[key];
}));

function fixture({ installed, explicit = true } = {}) {
  const store = new Map([['vscode.nls.locale', 'zh-cn']]);
  if (explicit) store.set('vscode.nls.languagePackExtensionId', id);
  const calls = [];
  mainWindow.__TAURI_INTERNALS__ = { invoke: async command => {
    calls.push(command);
    if (command === 'read_language_pack' && installed) return installed;
    throw Error('missing');
  } };
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k)
  } });
  globalThis._VSCODE_PRODUCT_JSON = { commit: 'build1' };
  globalThis._VSCODE_NLS_MESSAGES = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    if (url === '/nls.messages.json') return Response.json([{ key: 'example', msg: 'default' }]);
    if (!init?.signal) throw Error('Missing request deadline');
    return url.endsWith('.json') ? new Response(pack('remote')) : Response.json({ version: '1.0.0' });
  };
  return { calls, store };
}

test('language fixture preserves the workbench window and document', () => {
  const document = mainWindow.document;
  fixture();
  expect(globalThis.window).toBe(mainWindow);
  expect(globalThis.document).toBe(document);
  expect(typeof mainWindow.__TAURI_INTERNALS__.invoke).toBe('function');
});

test('first locale detection reads an installed pack once and reuses the native menu index', async () => {
  const { calls, store } = fixture({ installed: pack('local'), explicit: false });
  const index = await loader.loadNlsMessages();
  expect(globalThis._VSCODE_NLS_MESSAGES).toEqual(['local']);
  expect(store.get('vscode.nls.languagePackExtensionId')).toBe(id);
  expect(calls).toEqual(['read_language_pack', '/nls.messages.json']);
  expect(index).toEqual([{ key: 'example', msg: 'default' }]);
});

test('gallery fallback is deferred, cached for the next launch and isolated by locale, extension and build', async () => {
  const { calls, store } = fixture();
  await loader.loadNlsMessages();
  expect(calls.filter(c => c.startsWith('https:'))).toHaveLength(0);
  await loader.refreshLanguagePack();
  expect(calls.filter(c => c.startsWith('https:'))).toHaveLength(2);
  expect(globalThis._VSCODE_NLS_MESSAGES).toEqual([]);
  await loader.loadNlsMessages();
  expect(globalThis._VSCODE_NLS_MESSAGES).toEqual(['remote']);
  for (const [locale, ext, commit] of [['de', id, 'build1'], ['zh-cn', 'other.pack', 'build1'], ['zh-cn', id, 'build2']]) {
    store.set('vscode.nls.locale', locale);
    store.set('vscode.nls.languagePackExtensionId', ext);
    globalThis._VSCODE_PRODUCT_JSON.commit = commit;
    globalThis._VSCODE_NLS_MESSAGES = [];
    await loader.loadNlsMessages();
    expect(globalThis._VSCODE_NLS_MESSAGES).toEqual([]);
  }
});

test('English and unconfigured missing packs perform no gallery requests', async () => {
  const { calls, store } = fixture({ explicit: false });
  await loader.loadNlsMessages();
  await loader.refreshLanguagePack();
  expect(calls).toEqual(['read_language_pack']);
  store.set('vscode.nls.locale', 'en');
  calls.length = 0;
  await loader.loadNlsMessages();
  await loader.refreshLanguagePack();
  expect(calls).toEqual([]);
});

test('explicit language choice primes the first reload and a broken cache cannot block startup', async () => {
  const { calls, store } = fixture();
  store.set('sidex.nls.cachedPack', '{');
  await loader.prepareLanguagePack('zh-cn', id);
  await loader.loadNlsMessages();
  expect(globalThis._VSCODE_NLS_MESSAGES).toEqual(['remote']);
  expect(calls.filter(c => c.startsWith('https:'))).toHaveLength(2);
  await loader.refreshLanguagePack();
  expect(calls.filter(c => c.startsWith('https:'))).toHaveLength(2);
});

test('selecting a locale without a pack drops the old language extension ID', async () => {
  const { WebLocaleService } = await import('../../src/vs/workbench/services/localization/browser/localeService.ts');
  const { store } = fixture();
  const service = new WebLocaleService({ confirm: async () => ({ confirmed: false }) }, {}, { nameLong: 'SideX' });
  await service.setLocale({ id: 'de', label: 'Deutsch' });
  expect(store.get('vscode.nls.locale')).toBe('de');
  expect(store.has('vscode.nls.languagePackExtensionId')).toBeFalse();
  expect(mainWindow.document.cookie).toContain('vscode.nls.locale=de');
});
