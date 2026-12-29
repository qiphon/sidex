// Run after bun run build. Serve the packaged webview and its service worker together.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const folder = join(tmpdir(), 'sidex-markdown');
const readme = join(folder, 'README.md');
const guide = join(folder, 'docs', '使用 指南.md');
const url = 'https://example.org/中文?q=a%2Fb&lang=zh#details';
const content = [
  '[**Website**](' + url + ')',
  '<a href="http://localhost:8000/path?key=1&amp;b=2" target="_blank">Local server</a>',
  '[Guide](./docs/使用%20指南.md)',
  '[Email](mailto:team@example.org?subject=hello%20world)',
  '<a href="https://localhost:9999/docs" onclick="event.preventDefault(); event.stopPropagation()">Docs</a>',
  '[Unavailable](https://localhost:9999/unavailable)',
  '[Section](#details)',
  '[Unsafe](command:workbench.action.closeAllEditors)',
  '<a href="javascript:alert(1)">Script</a>',
  '<a href="data:text/html,test">Data</a>',
  '<div style="height: 1600px"></div><div id="details">Details</div>'
].join('\n\n');
let browser, server, page, preview;

async function openedUrls(count = 0) {
  if (count) {
    await page.waitForFunction(n => window.openedUrls.length >= n, count, { timeout: 5000 });
  }
  return page.evaluate(() => window.openedUrls);
}

beforeAll(async () => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    return new Response(Bun.file('dist' + (path === '/' ? '/index.html' : path)));
  } });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
  await page.route('**/*', route => route.request().url().startsWith(server.url.href) ? route.continue() : route.abort());
  await page.addInitScript(installDesktop, { folder, files: [readme, guide], launches: [{ path: readme, isDirectory: false }], content });
  await page.addInitScript(() => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.openedUrls = [];
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, options) => {
      if (cmd === 'open_external_url') {
        if (args.url === 'https://localhost:9999/unavailable') throw new Error('System browser unavailable');
        window.openedUrls.push(args.url);
        return;
      }
      return invoke(cmd, args, options);
    };
  });
  await page.goto(server.url.href + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
  await page.locator('.tab.active').filter({ hasText: 'README.md' }).first().waitFor({ timeout: 20000 });
  await page.evaluate(() => window.__sidex_commandService.executeCommand('markdown.showPreviewToSide'));
  preview = page.frameLocator('iframe.webview').frameLocator('iframe#active-frame');
  await preview.getByText('Website').waitFor({ timeout: 10000 });
}, 60000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

test('clicking preview links sends the intact web address to the desktop browser once', async () => {
  const before = (await openedUrls()).length;
  await preview.getByText('Website').click();
  await preview.getByText('Local server').click();
  expect((await openedUrls(before + 2)).slice(before)).toEqual([new URL(url).href, 'http://localhost:8000/path?key=1&b=2']);
  expect(page.context().pages()).toHaveLength(1);
  expect(await preview.getByText('Website').isVisible()).toBe(true);
}, 10000);

test('keyboard activation and links with inline scripts use the same safe opener', async () => {
  const before = (await openedUrls()).length;
  await preview.getByText('Email').press('Enter');
  await preview.getByText('Docs').click();
  expect((await openedUrls(before + 2)).slice(before)).toEqual(['mailto:team@example.org?subject=hello%20world', 'https://localhost:9999/docs']);
}, 10000);

test('a failed native open shows a notification and leaves the preview usable', async () => {
  await preview.getByText('Unavailable').click();
  await page.getByText(/System browser unavailable/).first().waitFor({ timeout: 5000 });
  expect(await preview.getByText('Website').isVisible()).toBe(true);
}, 10000);

test('unsafe links stay blocked and a fragment scrolls within the preview', async () => {
  const before = await openedUrls();
  for (const name of ['Unsafe', 'Script', 'Data', 'Section']) {
    await preview.getByText(name, { exact: true }).click({ timeout: 2000 });
  }
  await page.waitForTimeout(350);
  expect(await preview.locator('#details').evaluate(element => element.getBoundingClientRect().top < innerHeight)).toBe(true);
  expect(await openedUrls()).toEqual(before);
}, 12000);

test('a relative Markdown link opens the neighboring file in the editor', async () => {
  const before = await openedUrls();
  await preview.getByText('Guide').click();
  await page.locator('.tab.active').filter({ hasText: '使用 指南.md' }).first().waitFor({ timeout: 3000 });
  expect(await openedUrls()).toEqual(before);
}, 10000);
