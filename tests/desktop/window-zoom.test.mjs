// Run after bun run build. Restart with a persistent profile and mock only native IPC.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installDesktop } from './workbench.mjs';

test('Cmd+= survives a desktop restart and Cmd+0 resets future windows', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'sidex-zoom-'));
  const origin = 'https://tauri.localhost/';
  async function start(check) {
    const context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'
    });
    try {
      const page = context.pages()[0];
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (!url.href.startsWith(origin)) return route.abort();
        const file = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
        return route.fulfill(await Bun.file(file).exists() ? { path: file } : { status: 404 });
      });
      await page.addInitScript(installDesktop, { folder: '/project', files: [], launches: [{ newWindow: true }] });
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'platform', { value: 'MacIntel' });
        window.zooms = [];
        const invoke = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (command, args, options) => {
          if (command === 'plugin:webview|set_webview_zoom') {
            window.zooms.push({ factor: args.value, beforeLayout: !document.querySelector('.monaco-workbench') });
            return;
          }
          return invoke(command, args, options);
        };
      });
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!window.__sidex_commandService);
      await check(page);
    } finally {
      await context.close();
    }
  }

  try {
    await start(async page => {
      await page.keyboard.press('Meta+Equal');
      await page.waitForFunction(() => window.zooms.length === 1, null, { timeout: 4000 });
      expect(await page.evaluate(() => window.zooms[0].factor)).toBe(1.2);
    });
    await start(async page => {
      expect(await page.evaluate(() => window.zooms)).toEqual([{ factor: 1.2, beforeLayout: true }]);
      await page.keyboard.press('Meta+Equal');
      await page.keyboard.press('Meta+0');
      await page.waitForFunction(() => window.zooms.length === 3, null, { timeout: 4000 });
      expect(await page.evaluate(() => window.zooms.map(z => z.factor))).toEqual([1.2, 1.44, 1]);
    });
    await start(async page => {
      expect(await page.evaluate(() => window.zooms)).toEqual([{ factor: 1, beforeLayout: true }]);
    });
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}, 90000);
