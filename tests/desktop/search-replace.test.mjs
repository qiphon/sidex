// The native matcher and its UTF-16 wire format are exercised in editor_text_search.rs.
// This test ensures an actual Search view replacement uses the source range for a closed file.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Find in Files replaces exactly the UTF-16 range in a closed file containing Chinese and emoji', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'sidex-搜索-'));
  const closed = join(folder, 'closed.ts');
  const text = '中文😀fooABCD\n';
  writeFileSync(closed, text);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
    const origin = 'https://tauri.localhost/';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      return route.fulfill({ path: 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname) }).catch(() => route.abort());
    });
    const calls = [];
    await page.exposeFunction('nativeSearch', args => {
      calls.push(args);
      return [{ path: closed, line_number: 1, line_content: text.trimEnd(), column: 4, end_line_number: 1,
        end_column: 7, preview_column: 4, match_length: 3 }];
    });
    const fixture = { folder, files: [closed], content: text, launches: [{ path: folder, isDirectory: true }] };
    await page.addInitScript({ content: `(${installDesktop})(${JSON.stringify(fixture)});
      window.saves = [];
      window.saveTestFile = bytes => window.saves.push(new TextDecoder().decode(Uint8Array.from(bytes)));
      const native = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, args, opts) => {
        if (command === 'search_text') return window.nativeSearch(args);
        return native(command, args, opts);
      };` });
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__sidex_editorGroupsService?.isReady);
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.findInFiles', {
      query: 'f[o]+', isRegex: true, replace: 'XYZ', triggerSearch: true
    }));
    const row = page.locator('.search-view .monaco-list-row').filter({ hasText: '中文' }).first();
    await row.hover({ timeout: 6000 });
    expect(calls.at(-1).options.is_regex).toBe(true);
    await row.locator('.action-label.codicon-search-replace').first().click();
    await page.waitForFunction(() => window.saves.length > 0, undefined, { timeout: 5000 });
    expect(await page.evaluate(() => window.saves)).toEqual(['中文😀XYZABCD\n']);
  } finally {
    await browser.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 40000);
