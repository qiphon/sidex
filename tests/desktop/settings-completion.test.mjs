import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const folder = join(tmpdir(), 'sidex-settings-completion');
const settings = join(folder, '.vscode', 'settings.json');
const origin = 'https://tauri.localhost/';
let browser, page;

beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  page = await browser.newPage();
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url());
    if (!url.href.startsWith(origin)) return route.abort();
    const file = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
    return route.fulfill(await Bun.file(file).exists() ? { path: file } : { status: 404 });
  });
  await page.addInitScript(installDesktop, {
    folder, files: [settings, '/data/User/settings.json'], launches: [{ path: settings, isDirectory: false }], content: '{}'
  });
  await page.goto(origin + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
  await page.locator('.tab.active').filter({ hasText: 'settings.json' }).first().waitFor({ timeout: 15000 });
}, 30000);

afterAll(async () => { await browser?.close(); });

async function edit(scope, text) {
  await page.keyboard.press('Escape');
  const uri = await page.evaluate(async ({ scope, text }) => {
    await window.__sidex_commandService.executeCommand(
      scope === 'user' ? 'workbench.action.openSettingsJson' : 'workbench.action.openWorkspaceSettingsFile'
    );
    const editor = window.__sidex_editorService.activeTextEditorControl;
    const model = editor.getModel();
    model.setValue(text.replace('|', ''));
    editor.setPosition(model.getPositionAt(text.indexOf('|')));
    editor.focus();
    return model.uri.toString();
  }, { scope, text });
  expect(uri).toBe(scope === 'user' ? 'vscode-userdata:/User/settings.json' : URI.file(settings).toString());
}

function suggestion(label) {
  return page.locator('.suggest-widget.visible .monaco-list-row').filter({ hasText: label }).first()
    .waitFor({ timeout: 3000 });
}

test('user settings offer the bundled Oxfmt config path and formatter id without extensions', async () => {
  await edit('user', '{\n  |\n}');
  await page.keyboard.type('"oxc.fmt.conf');
  await suggestion('oxc.fmt.configPath');
  await edit('user', '{\n  "editor.defaultFormatter": |\n}');
  await page.keyboard.type('"sidex.ox');
  await suggestion('sidex.oxfmt');
}, 15000);

test('typing a user setting suggests keys and inserts a complete property in JSONC', async () => {
  await edit('user', '{\n  // Save options\n  |\n}');
  await page.keyboard.type('"editor.formatOnSav');
  await suggestion('editor.formatOnSave');
  await page.keyboard.press('Tab');
  const text = await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel().getValue());
  expect(text).toMatch(/"editor\.formatOnSave": (true|false)\s*}/);
}, 15000);

test('workspace settings offer auto-save modes and replace the quoted value once', async () => {
  await edit('workspace', '{\n  "files.autoSave": |,\n}');
  await page.keyboard.type('"');
  await Promise.all(['off', 'afterDelay', 'onFocusChange', 'onWindowChange'].map(suggestion));
  await page.keyboard.type('onWin');
  await suggestion('onWindowChange');
  await page.keyboard.press('Tab');
  const text = await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel().getValue());
  expect(text).toContain('"files.autoSave": "onWindowChange",');
});

test('language-specific settings suggest editor options within an override', async () => {
  await edit('user', '{\n  "[typescript]": {\n    |\n  },\n}');
  await page.keyboard.type('"editor.defaultF');
  await suggestion('editor.defaultFormatter');
  await edit('user', '{\n  "[typescript]": {\n    "editor.defaultFormatter": |\n  },\n}');
  await page.keyboard.type('"vscode.json');
  await suggestion('vscode.json-language-features');
}, 15000);

test('a colon suggests values and an existing property is not offered again', async () => {
  await edit('user', '{\n  "editor.formatOnSave": false,\n  |\n}');
  await page.keyboard.type('"editor.formatOnSav');
  await suggestion('editor.formatOnSaveMode');
  const rows = page.locator('.suggest-widget.visible .monaco-list-row');
  expect(await rows.allTextContents()).not.toContain('editor.formatOnSave');
  await edit('user', '{\n  "files.autoSave"|\n}');
  await page.keyboard.type(':');
  await suggestion('afterDelay');
}, 15000);

test('manual suggestions use the setting type at the cursor', async () => {
  await edit('user', '{\n  "editor.formatOnSave": |\n}');
  await page.keyboard.press('Control+Space');
  await Promise.all(['true', 'false'].map(suggestion));
});
