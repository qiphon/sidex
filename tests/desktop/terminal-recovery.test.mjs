// Run against the packaged workbench. The Tauri commands below stand in for the OS PTY.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

test('restoring a focused split panel reconnects both shells without launching a third one', async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'
    });
    const origin = 'https://tauri.localhost/';
    await page.context().route('**/*', async route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      const file = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
      return route.fulfill(await Bun.file(file).exists() ? { path: file } : { status: 404 });
    });
    const folder = '/example', path = folder + '/example.ts';
    await page.addInitScript(installDesktop, { folder, files: [path], launches: [{ path, isDirectory: false }] });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.started = 0;
      window.reconnected = [];
      window.__TAURI_INTERNALS__.invoke = async (command, args, options) => {
        if (command === 'get_available_shells') return [{ name: 'zsh', path: '/bin/zsh', is_default: true }];
        if (command === 'get_default_shell') return '/bin/zsh';
        if (command === 'get_all_env') return {};
        if (command === 'terminal_spawn') return ++window.started;
        if (command === 'terminal_get_pid') return args.terminalId + 100;
        if (command === 'terminal_reconnect') {
          window.reconnected.push(args.terminalId);
          return args.pid === args.terminalId + 100 && !!args.reconnectId;
        }
        return invoke(command, args, options);
      };
    });
    await page.goto(origin + '?folder=' + encodeURIComponent('file:///example'), { waitUntil: 'domcontentloaded' });
    await page.locator('.tab.active').filter({ hasText: 'example.ts' }).first().waitFor({ timeout: 12000 });
    for (const [command, count] of [['new', 1], ['split', 2]]) {
      await page.evaluate(action => window.__sidex_commandService.executeCommand('workbench.action.terminal.' + action), command);
      await page.waitForFunction(count => window.started === count, count, { timeout: 6000 });
    }
    await page.waitForFunction(() => Object.keys(sessionStorage).some(key =>
      key.startsWith('sidex.terminal.layout.') && JSON.parse(sessionStorage.getItem(key)).length === 2
    ), null, { timeout: 6000 });
    // Let workbench workspace storage finish its debounced IndexedDB write.
    await page.waitForTimeout(1600);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.reconnected.length === 2, null, { timeout: 10000 });
    // Reconnect happens before the asynchronously restored panel has mounted xterm.
    await page.locator('.terminal-wrapper').nth(1).waitFor({ state: 'attached', timeout: 8000 });
    expect(await page.evaluate(() => window.reconnected.sort())).toEqual([1, 2]);
    expect(await page.evaluate(() => window.started)).toBe(0);
    expect(await page.locator('.terminal-wrapper').count()).toBe(2);
  } finally {
    await browser.close();
  }
}, 45000);
