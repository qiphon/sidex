import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const folder = join(tmpdir(), 'sidex-terminal-find');
const path = join(folder, 'example.ts');
// Use the desktop HTTPS origin so worker URLs resolve to the packaged entry points.
const origin = 'https://tauri.localhost/';
let browser;

beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
}, 30000);

afterAll(async () => {
  await browser?.close();
});

async function withTerminal(run) {
  const page = await browser.newPage({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'
  });
  try {
    const errors = [];
    const engineRequests = [];
    page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/assets/xterm-')) engineRequests.push(request.url()); });
    page.on('pageerror', e => errors.push(e.message));
    await page.context().route('**/*', async route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      const file = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
      return route.fulfill(await Bun.file(file).exists() ? { path: file } : { status: 404 });
    });
    await page.addInitScript(installDesktop, { folder, files: [path], launches: [{ path, isDirectory: false }] });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (command, ...args) => {
        if (command === 'get_available_shells') return [{ name: 'zsh', path: '/bin/zsh', is_default: true }];
        if (command === 'get_default_shell') return '/bin/zsh';
        if (command === 'get_all_env') return {};
        if (command === 'terminal_spawn' || command === 'terminal_get_pid') return 123;
        return invoke(command, ...args);
      };
    });
    await page.goto(origin + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
    await page.locator('.tabs-container .tab.active').filter({ hasText: 'example.ts' }).waitFor({ timeout: 15000 });
    expect(engineRequests).toHaveLength(0);
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.terminal.new'));
    const terminal = page.locator('.terminal-wrapper.active');
    await terminal.locator('.xterm-helper-textarea').waitFor({ state: 'attached', timeout: 8000 });
    expect(engineRequests).toHaveLength(1);
    await terminal.evaluate(el => new Promise(resolve => {
      el.xterm.write('one needle\r\ntwo NEEDLE\r\nthree needle\r\n', () => { el.xterm.focus(); resolve(); });
    }));
    const widget = terminal.locator('.simple-find-part');
    const input = widget.locator('input');
    await run({ page, terminal, widget, input });
    expect(errors).toEqual([]);
    expect(await page.locator('.notification-list-item-message').allTextContents()).toEqual([]);
  } catch (error) {
    console.error(await page.locator('.notification-list-item-message').allTextContents());
    throw error;
  } finally { await page.close(); }
}

test('Cmd+F searches xterm scrollback, navigates, closes and reopens without stealing terminal input', () =>
  withTerminal(async ({ page, terminal, widget, input }) => {
    await page.keyboard.press('Meta+f');
    await input.waitFor({ timeout: 3000 });
    expect(await input.evaluate(el => document.activeElement === el)).toBe(true);
    await page.keyboard.type('needle');
    const count = widget.locator('.matchesCount');
    await count.filter({ hasText: /\d of 3/ }).waitFor({ timeout: 4000 });
    const original = await terminal.evaluate(el => el.xterm.getSelectionPosition().start.y);
    await input.press('Enter');
    expect(await terminal.evaluate(el => el.xterm.getSelectionPosition().start.y)).not.toBe(original);
    await input.press('Shift+Enter');
    expect(await terminal.evaluate(el => el.xterm.getSelectionPosition().start.y)).toBe(original);
    await widget.locator('.codicon-case-sensitive').click();
    await count.filter({ hasText: /\d of 2/ }).waitFor({ timeout: 3000 });
    await input.press('Escape');
    await terminal.locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached', timeout: 2000 });
    await page.keyboard.press('Meta+f');
    await widget.locator('input:focus').waitFor({ timeout: 2000 });
    expect(await input.inputValue()).toBe('needle');
    await input.fill('missing');
    await widget.locator('.matchesCount.no-results').waitFor({ timeout: 2000 });
    expect(await widget.locator('.codicon-find-next-match').getAttribute('aria-disabled')).toBe('true');
    await widget.locator('.codicon-widget-close').click();
    await widget.waitFor({ state: 'hidden', timeout: 2000 });
  }), 35000);

test('macOS native Find opens terminal search with the selection and handles incomplete regexes', () =>
  withTerminal(async ({ page, terminal, widget, input }) => {
    await terminal.evaluate(el => el.xterm.select(4, 0, 6));
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('sidex-native-menu', { detail: 'find' })));
    await input.waitFor({ timeout: 3000 });
    expect(await input.inputValue()).toBe('needle');
    await widget.locator('.codicon-regex').click();
    await input.fill('[');
    await widget.locator('.monaco-inputbox.error').waitFor({ timeout: 2000 });
    await input.press('Enter');
    expect(await input.inputValue()).toBe('[');
    await input.fill('nee[d]+le');
    await widget.locator('.matchesCount').filter({ hasText: /\d of 3/ }).waitFor({ timeout: 3000 });
    await input.press('Escape');
    await widget.waitFor({ state: 'hidden', timeout: 2000 });
    await page.evaluate(() => {
      window.__sidex_editorService.activeTextEditorControl.focus();
      window.dispatchEvent(new CustomEvent('sidex-native-menu', { detail: 'find' }));
    });
    await page.locator('.monaco-editor .find-widget textarea:focus').waitFor({ timeout: 2000 });
  }), 35000);
