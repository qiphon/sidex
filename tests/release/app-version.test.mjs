import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import { loadConfigFromFile } from 'vite';

const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const { version } = JSON.parse(read('package.json'));
const chatRoot = 'src/vs/workbench/contrib/sidexChat/browser/';

test('SideX app version agrees across frontend, Tauri and Cargo release metadata', () => {
  for (const config of ['tauri.conf.json', 'tauri.sidex-ui.conf.json']) {
    assert.equal(JSON.parse(read('src-tauri/' + config)).version, version, config);
  }
  assert.equal(read('src-tauri/Cargo.toml').match(/^version = "([^"]+)"/m)?.[1], version);
  for (const lockfile of ['Cargo.lock', 'src-tauri/Cargo.lock']) {
    assert.equal(read(lockfile).match(/^name = "sidex"\r?\nversion = "([^"]+)"/m)?.[1], version, lockfile);
  }
});

test('chat advertises the SideX app version to the update check', () => {
  const source = read(chatRoot + 'sidexChatService.ts');
  const method = source.slice(source.indexOf('private _buildStreamUrl('), source.indexOf('private get _useDynamicContext('));
  const js = ts.transpileModule('class Chat { ' + method + ' }', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const Chat = new Function('__SIDEX_APP_VERSION__', js + '; return Chat;')(version);
  const chat = Object.assign(new Chat(), {
    _serverUrl: 'ws://127.0.0.1:8080',
    productService: { version: '1.110.0' },
  });
  assert.equal(new URL(chat._buildStreamUrl()).searchParams.get('version'), version);
});

test('the production build and exported diagnostics use the SideX app version', async () => {
  const configPath = fileURLToPath(new URL('../../vite.config.ts', import.meta.url));
  const result = await loadConfigFromFile({ command: 'build', mode: 'production' }, configPath);
  assert.equal(result?.config.define?.__SIDEX_APP_VERSION__, JSON.stringify(version));
  assert.match(read(chatRoot + 'sidexChatView.ts'), /const diagnostics = \{\s*version: __SIDEX_APP_VERSION__,/);
});

test('the workbench About dialog uses the SideX version rather than the extension API version', () => {
  const source = read('src/vs/workbench/browser/parts/dialogs/dialog.ts');
  const js = ts.transpileModule(source.slice(source.indexOf('export function createBrowserAboutDialogDetails'))
    .replace('export function', 'function'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const createAbout = new Function('__SIDEX_APP_VERSION__', 'localize', 'navigator',
    js + '; return createBrowserAboutDialogDetails;')(
    version, (_key, template, appVersion) => template.replace('{0}', appVersion), { userAgent: 'test' });
  const dialog = createAbout({ nameLong: 'SideX', version: '1.110.0' });
  assert.match(dialog.details, new RegExp('^Version: ' + version.replaceAll('.', '\\.') + '\\n'));
  assert.equal(dialog.detailsToCopy, dialog.details);
});
