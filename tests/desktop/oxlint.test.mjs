import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const folder = join(tmpdir(), 'sidex-oxlint');
const path = join(folder, 'sample.ts');
const origin = 'https://tauri.localhost/';
let browser;
beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
}, 30000);
afterAll(async () => { await browser?.close(); });

async function open(settings = {}) {
  const page = await browser.newPage();
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url());
    if (!url.href.startsWith(origin)) return route.abort();
    const file = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
    return route.fulfill(await Bun.file(file).exists() ? { path: file } : { status: 404 });
  });
  await page.addInitScript(installDesktop, {
    folder, files: [path, '/data/User/settings.json'], launches: [{ path, isDirectory: false }], content: 'debugger;'
  });
  await page.addInitScript(settings => {
    window.lints = [];
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, opts) => {
      if (cmd === 'settings_get' && args.scope === 'user') return settings;
      if (cmd === 'oxlint_quick_fixes') {
        return [{ title: 'Remove the debugger statement', kind: 'quickfix', isPreferred: true, edit: {
          changes: { [args.uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 9 } }, newText: '' }] }
        } }];
      }
      if (cmd !== 'oxlint_diagnostics') return invoke(cmd, args, opts);
      window.lints.push(args);
      if (args.text === 'delayed;') await new Promise(resolve => { window.finishLint = resolve; });
      if (!args.text || args.text === 'export {};') return [];
      return [{ severity: 1, source: 'oxc', code: 'eslint(no-debugger)', message: 'Debugger statement',
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 8 } } }];
    };
  }, settings);
  await page.goto(origin + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
  await page.locator('.tab.active').filter({ hasText: 'sample.ts' }).first().waitFor({ timeout: 15000 });
  return page;
}

const edit = (page, text) => page.evaluate(text => window.__sidex_editorService.activeTextEditorControl.getModel().setValue(text), text);

test('Oxlint marks open files and discards stale diagnostics after an unsaved edit', async () => {
  const page = await open();
  try {
    const error = page.locator('.monaco-editor .squiggly-error').first();
    await error.waitFor({ timeout: 6000 });
    expect(await page.evaluate(() => window.lints[0])).toMatchObject({
      uri: URI.file(path).toString(), rootUri: URI.file(folder).toString(), languageId: 'typescript', text: 'debugger;'
    });
    await edit(page, 'delayed;');
    await page.waitForFunction(() => !!window.finishLint, null, { timeout: 3000 });
    await edit(page, 'export {};');
    await page.waitForFunction(() => window.lints.at(-1)?.text === 'export {};', null, { timeout: 3000 });
    await error.waitFor({ state: 'hidden', timeout: 3000 });
    await page.evaluate(() => window.finishLint());
    await page.waitForTimeout(250);
    expect(await error.isVisible()).toBe(false);
  } finally { await page.close(); }
}, 35000);

test('onSave waits for save before relinting a changed buffer', async () => {
  const page = await open({ 'sidex.oxlint.run': 'onSave' });
  try {
    await page.waitForFunction(() => window.lints.length > 0, null, { timeout: 6000 });
    await edit(page, 'export {};');
    await page.waitForTimeout(750);
    expect(await page.evaluate(() => window.lints.at(-1).text)).toBe('debugger;');
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.files.save'));
    await page.waitForFunction(() => window.lints.at(-1)?.text === 'export {};', null, { timeout: 3000 });
  } finally { await page.close(); }
}, 35000);

test('disabling built-in lint avoids running a second linter', async () => {
  const page = await open({ 'sidex.oxlint.enabled': false });
  try {
    await page.waitForTimeout(1200);
    await edit(page, 'const unused = 1;');
    await page.waitForTimeout(600);
    expect(await page.evaluate(() => window.lints)).toEqual([]);
  } finally { await page.close(); }
}, 30000);

test('the editor applies an Oxlint quick fix only on request', async () => {
  const page = await open();
  try {
    const error = page.locator('.monaco-editor .squiggly-error').first();
    await error.waitFor({ timeout: 6000 });
    await page.evaluate(() => {
      const editor = window.__sidex_editorService.activeTextEditorControl;
      editor.setPosition({ lineNumber: 1, column: 3 });
      editor.focus();
    });
    await page.keyboard.press('Control+.');
    const fix = page.getByText('Remove the debugger statement', { exact: true }).first();
    await fix.waitFor({ timeout: 4000 });
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue())).toBe('debugger;');
    // The action widget guards against accidental clicks until the mouse moves.
    await page.mouse.move(10, 10);
    await fix.click({ timeout: 4000 });
    await error.waitFor({ state: 'hidden', timeout: 4000 });
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue())).toBe('');
  } finally { await page.close(); }
}, 35000);
