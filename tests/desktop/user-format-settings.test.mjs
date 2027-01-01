// Exercise settings and source saves against separate files. The native settings
// snapshot may predate edits in another window, as it does in a running app.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

const origin = 'https://tauri.localhost/';
const folder = '/repo';
const source = '/repo/sample.ts';
const path = '/data/User/settings.json';
const base = { 'files.autoSave': 'off', 'editor.defaultFormatter': 'oxc.oxc-vscode',
  'editor.formatOnSave': true, 'oxc.fmt.configPath': '/settings/old.json' };
let browser;
beforeAll(async () => { browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined }); });
afterAll(async () => { await browser?.close(); });

async function open(current, snapshot = current, settingsPath = path, workspace) {
  const page = await browser.newPage();
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (!url.href.startsWith(origin)) return route.abort();
    const file = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
    return route.fulfill(await Bun.file(file).exists() ? { path: file } : { status: 404 });
  });
  await page.addInitScript(installDesktop, { folder, files: [source, settingsPath], launches: [{ path: source, isDirectory: false }], content: 'const a=1' });
  await page.addInitScript(({ current, snapshot, source, path, workspace }) => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const disk = window.disk = { [path]: '{\n// Keep this comment\n' + JSON.stringify(current, null, 2).slice(1), [source]: 'const a=1' };
    if (workspace) disk['/repo/.vscode/settings.json'] = JSON.stringify(workspace);
    window.requests = [];
    window.writes = [];
    window.__TAURI_INTERNALS__.invoke = async (cmd, args = {}, opts) => {
      const file = args.path ?? decodeURIComponent(opts?.headers?.['x-sidex-path'] ?? '');
      if (cmd === 'get_user_settings_path') return { path };
      if (cmd === 'settings_get' && args.scope === 'user') return snapshot;
      if (cmd === 'settings_update' && args.scope === 'user') {
        window.writes.push(args.key);
        disk[path] = JSON.stringify({ ...snapshot, [args.key]: args.value });
        return;
      }
      if (cmd === 'settings_refresh_user') { window.refreshed = disk[path]; return; }
      if (cmd === 'exists' && file in disk) return true;
      if (cmd === 'stat' && file in disk) return { is_dir: false, is_file: true,
        size: new TextEncoder().encode(disk[file]).length, modified: 1700000000, created: 1700000000 };
      if (['read_file_chunk', 'read_file_binary'].includes(cmd) && file in disk) {
        return new TextEncoder().encode(disk[file]).slice(args.offset || 0).buffer;
      }
      if (cmd === 'write_file_binary' && file in disk) { disk[file] = new TextDecoder().decode(new Uint8Array(args)); return; }
      if (cmd === 'oxfmt_format') {
        window.requests.push(args);
        if (window.delay) await new Promise(resolve => { window.finish = resolve; });
        return { formatted: args.file === path ? args.text.replace(/"editor.fontSize":\s*14/, '"editor.fontSize": 14') : 'const x = 1;\n',
          configPath: args.configPath };
      }
      return invoke(cmd, args, opts);
    };
    window.command = id => window.__sidex_commandService.executeCommand(id);
    window.editor = () => window.__sidex_editorService.activeTextEditorControl;
    window.config = () => window.__sidex_editorService.configurationService;
  }, { current, snapshot, source, path: settingsPath, workspace });
  await page.goto(origin + '?folder=file%3A%2F%2F%2Frepo', { waitUntil: 'domcontentloaded' });
  await page.locator('.tab.active').filter({ hasText: 'sample.ts' }).first().waitFor({ timeout: 15000 });
  return page;
}

test('manual JSONC formatting uses the current profile file even with a stale native snapshot', async () => {
  const page = await open({ ...base, 'editor.formatOnSave': false,
    '[jsonc]': { 'editor.defaultFormatter': 'sidex.oxfmt', 'oxc.fmt.configPath': '/settings/current.json' } },
  { ...base, 'editor.defaultFormatter': 'vscode.json-language-features' });
  try {
    const state = await page.evaluate(async () => {
      await window.command('workbench.action.openSettingsJson');
      const editor = window.editor();
      editor.getModel().setValue('{\n// Keep\n"editor.fontSize":14,\n}');
      editor.focus();
      await window.command('editor.action.formatDocument');
      return { text: editor.getValue(), requests: window.requests };
    });
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0]).toMatchObject({ file: path, configPath: '/settings/current.json' });
    expect(state.text).toContain('"editor.fontSize": 14');
  } finally { await page.close(); }
}, 30000);

test('turning off format on save in settings.json skips that save and the very next source save', async () => {
  const page = await open(base);
  const dirty = '{\n// Keep this comment\n"editor.formatOnSave":false, "editor.fontSize":14, "editor.defaultFormatter":"sidex.oxfmt",\n}';
  try {
    const state = await page.evaluate(async ({ dirty, path, source }) => {
      const first = window.editor().getModel();
      await window.command('workbench.action.openSettingsJson');
      window.editor().getModel().setValue(dirty);
      window.editor().focus();
      await window.command('workbench.action.files.save');
      await window.__sidex_editorService.openEditor({ resource: first.uri });
      window.editor().getModel().setValue('const x=1');
      window.editor().focus();
      await window.command('workbench.action.files.save');
      return { text: window.disk[path], source: window.disk[source], requests: window.requests, refreshed: window.refreshed };
    }, { dirty, path, source });
    expect(state.requests).toEqual([]);
    expect(state.text).toBe(dirty);
    expect(state.refreshed).toBe(dirty);
    expect(state.source).toBe('const x=1');
  } finally { await page.close(); }
}, 30000);

test('a settings toggle preserves JSONC and does not rewrite the default file from the Rust snapshot', async () => {
  const page = await open(base);
  try {
    const state = await page.evaluate(async path => {
      await window.config().updateValue('editor.formatOnSave', false, 2 /* USER */);
      window.editor().getModel().setValue('const x=1');
      window.editor().focus();
      await window.command('workbench.action.files.save');
      return { writes: window.writes, requests: window.requests, text: window.disk[path], enabled: window.config().getValue('editor.formatOnSave') };
    }, path);
    expect(state.writes).toEqual([]);
    expect(state.text).toContain('// Keep this comment');
    expect(state.enabled).toBe(false);
    expect(state.requests).toHaveLength(0);
  } finally { await page.close(); }
}, 30000);

test('turning off format on save cancels pending edits, leaving manual format available', async () => {
  const page = await open(base);
  try {
    await page.evaluate(() => {
      window.delay = true;
      window.editor().getModel().setValue('const x=1');
      window.editor().focus();
      window.save = window.command('workbench.action.files.save');
    });
    await page.waitForFunction(() => !!window.finish, null, { timeout: 4000 });
    const state = await page.evaluate(async source => {
      await window.config().updateValue('editor.formatOnSave', false, 8 /* MEMORY */);
      window.delay = false;
      await window.save; // A slow formatter must no longer block this save.
      window.finish();
      const saved = window.disk[source];
      const value = window.editor().getValue();
      await window.command('editor.action.formatDocument');
      return { saved, value, manual: window.editor().getValue(), count: window.requests.length };
    }, source);
    expect(state).toEqual({ saved: 'const x=1', value: 'const x=1', manual: 'const x = 1;\n', count: 2 });
  } finally { await page.close(); }
}, 30000);

test('resetting to the default reads and saves the same native file and keeps language overrides', async () => {
  const native = '/SideX/UserData/User/settings.json';
  const settings = { ...base, '[typescript]': { 'editor.formatOnSave': true } };
  const page = await open(settings, settings, native);
  try {
    const state = await page.evaluate(async native => {
      await window.config().updateValue('editor.formatOnSave', undefined, 3 /* USER_LOCAL */);
      const editor = window.editor();
      const enabled = window.config().getValue('editor.formatOnSave');
      editor.getModel().setValue('const x=1');
      editor.focus();
      await window.command('workbench.action.files.save');
      await window.command('workbench.action.openSettingsJson');
      window.editor().getModel().setValue('{"editor.fontSize":14}');
      window.editor().focus();
      await window.command('editor.action.formatDocument');
      return { enabled, requests: window.requests.map(args => args.file), text: window.disk[native] };
    }, native);
    expect(state.enabled).toBe(false);
    expect(state.text).toContain('// Keep this comment');
    expect(state.text.match(/"editor.formatOnSave"/g)).toHaveLength(1);
    expect(state.requests).toEqual([source, native]);
  } finally { await page.close(); }
}, 30000);

test('workspace formatter settings apply to source files without disabling profile Oxc', async () => {
  const page = await open(base, base, path, { 'editor.formatOnSave': false, 'editor.defaultFormatter': 'vscode.json-language-features',
    'oxc.fmt.configPath': '/repo/project.json', 'oxc.enable.oxfmt': false });
  try {
    const state = await page.evaluate(async () => {
      const workspaceEnabled = window.config().getValue('editor.formatOnSave', { resource: window.editor().getModel().uri });
      await window.command('workbench.action.openSettingsJson');
      window.editor().getModel().setValue('{"editor.formatOnSave":true, "editor.fontSize":14}');
      window.editor().focus();
      await window.command('workbench.action.files.save');
      return { workspaceEnabled, requests: window.requests };
    });
    expect(state.workspaceEnabled).toBe(false);
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0]).toMatchObject({ file: path, configPath: '/settings/old.json' });
  } finally { await page.close(); }
}, 30000);

test('a source save during a pending toggle cannot dispatch the old formatter', async () => {
  const page = await open(base);
  try {
    const saved = await page.evaluate(async source => {
      const editor = window.editor();
      editor.getModel().setValue('const x=1');
      editor.focus();
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (cmd, args, opts) => {
        if (cmd === 'write_file_binary' && decodeURIComponent(opts.headers['x-sidex-path']).endsWith('settings.json')) {
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        return invoke(cmd, args, opts);
      };
      const toggle = window.config().updateValue('editor.formatOnSave', undefined, 3 /* USER_LOCAL */);
      await Promise.all([toggle, window.command('workbench.action.files.save')]);
      return { text: window.disk[source], count: window.requests.length };
    }, source);
    expect(saved).toEqual({ text: 'const x=1', count: 0 });
  } finally { await page.close(); }
}, 30000);

test('Configure Default Formatter writes the JSONC choice to this profile, then applies it manually', async () => {
  const original = { ...base, 'editor.formatOnSave': false, 'editor.defaultFormatter': 'vscode.json-language-features' };
  const page = await open(original);
  try {
    await page.evaluate(async () => {
      await window.command('workbench.action.openSettingsJson');
      window.editor().focus();
      window.picker = window.command('editor.action.formatDocument.multiple');
    });
    const rows = page.locator('.quick-input-widget .monaco-list-row');
    await rows.filter({ hasText: 'Configure Default Formatter' }).first().click({ timeout: 5000 });
    await rows.filter({ hasText: 'Oxfmt (SideX)' }).first().click({ timeout: 5000 });
    const state = await page.evaluate(async path => {
      await window.picker;
      const saved = window.disk[path];
      window.editor().getModel().setValue('{"editor.fontSize":14}');
      window.editor().focus();
      await window.command('editor.action.formatDocument');
      return { saved, requests: window.requests, text: window.editor().getValue() };
    }, path);
    expect(state.saved).toContain('// Keep this comment');
    expect(state.saved).toMatch(/"\[jsonc\]"\s*:\s*\{\s*"editor.defaultFormatter"\s*:\s*"sidex.oxfmt"/);
    expect(state.saved).toContain('"editor.defaultFormatter": "vscode.json-language-features"');
    expect(state.requests).toHaveLength(1);
    expect(state.text).toContain('"editor.fontSize": 14');
  } finally { await page.close(); }
}, 30000);
