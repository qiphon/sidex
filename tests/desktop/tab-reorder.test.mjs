// Run after bun run build with bun test tests/desktop/tab-reorder.test.mjs.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installDesktop } from './workbench.mjs';

let browser, server;
const names = ['first.txt', '说明.txt', 'last.txt'];

beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    return new Response(Bun.file('dist' + (path === '/' ? '/index.html' : path)));
  } });
}, 30000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

async function withTabs(check) {
  const folder = join(tmpdir(), 'sidex-tabs');
  const files = names.map(name => join(folder, name));
  const launches = [folder, ...files].map(path => ({ path, isDirectory: path === folder, add: false }));
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  try {
    await page.route('**/*', route => route.request().url().startsWith(server.url.href) ? route.continue() : route.abort());
    await page.addInitScript(installDesktop, { folder, files, launches });
    await page.addInitScript(() => {
      window.popupAttempts = 0;
      window.open = () => { window.popupAttempts++; return null; };
    });
    await page.goto(server.url.href, { waitUntil: 'domcontentloaded' });
    const tabs = page.locator('.tabs-container .tab');
    await tabs.nth(2).waitFor();
    expect(await tabs.allInnerTexts()).toEqual(names);
    await check(page, tabs);
    expect(await page.evaluate(() => window.popupAttempts)).toBe(0);
    expect(await page.getByText(/browser blocked opening a new window/i).count()).toBe(0);
  } finally {
    await page.close();
  }
}

test('dragging editor tabs in either direction applies a normal drop exactly once', () => withTabs(async (_, tabs) => {
  const last = await tabs.last().boundingBox();
  await tabs.first().dragTo(tabs.last(), { targetPosition: { x: last.width - 10, y: 14 } });
  expect(await tabs.allInnerTexts()).toEqual(['说明.txt', 'last.txt', 'first.txt']);
  await tabs.last().dragTo(tabs.first(), { targetPosition: { x: 10, y: 14 } });
  expect(await tabs.allInnerTexts()).toEqual(names);
}), 45000);

test('Escape cancels a drag even when the pointer is over a different tab', () => withTabs(async (page, tabs) => {
  const from = await tabs.last().boundingBox();
  const to = await tabs.first().boundingBox();
  await page.mouse.move(from.x + 18, from.y + 12);
  await page.mouse.down();
  await page.mouse.move(to.x + 12, to.y + 12, { steps: 6 });
  await page.keyboard.press('Escape');
  await page.mouse.up();
  expect(await tabs.allInnerTexts()).toEqual(names);
}), 45000);

// Tauri's native drag handler can consume the DOM drop. WebKit may also report
// screen coordinates outside the window while the client point is over a tab.
async function endWithoutDrop(page, target) {
  const types = await page.evaluate(target => {
    const strip = document.querySelector('.tabs-container');
    const tabs = strip.querySelectorAll('.tab');
    const source = target === 'group' ? strip : (target === 'last' ? tabs[0] : tabs[2]);
    const rect = (target === 'last' ? tabs[2] : tabs[0]).getBoundingClientRect();
    const dataTransfer = new DataTransfer();
    const init = { bubbles: true, cancelable: true, dataTransfer, screenX: -500, screenY: -500 };
    source.dispatchEvent(new DragEvent('dragstart', init));
    const types = [...dataTransfer.types];
    if (target === 'last') {
      // Some webviews report the accepted move but omit the final DOM drop.
      tabs[2].dispatchEvent(new DragEvent('dragenter', { ...init, clientX: rect.right - 8, clientY: rect.top + 10 }));
      // Chromium ignores the setter on a script-created transfer.
      Object.defineProperty(dataTransfer, 'dropEffect', { value: 'move' });
    }
    source.dispatchEvent(new DragEvent('dragend', {
      ...init, clientX: target === 'last' ? rect.right - 8 : rect.left + 8,
      clientY: target === 'first' || target === 'last' ? rect.top + 10 : rect.bottom + 100
    }));
    return types;
  }, target);
  await page.waitForTimeout(200);
  return types;
}

test('a desktop drag ending on the first tab still reorders when native drag handling consumes drop', () => withTabs(async (page, tabs) => {
  await tabs.last().click();
  const types = await endWithoutDrop(page, 'first');
  // A regular tab reorder must not advertise a file drop to the OS.
  expect(types).not.toContain('text/uri-list');
  expect(await page.evaluate(() => window.popupAttempts)).toBe(0);
  expect(await tabs.allInnerTexts()).toEqual(['last.txt', 'first.txt', '说明.txt']);
  expect(await page.locator('.tabs-container .tab.active').innerText()).toBe('last.txt');
}), 45000);

test('abandoned desktop tab and group drags do not detach editors or open a popup', () => withTabs(async (page, tabs) => {
  await endWithoutDrop(page, 'outside');
  await endWithoutDrop(page, 'group');
  expect(await tabs.allInnerTexts()).toEqual(names);
}), 45000);

test('a desktop move accepted over the right half of the last tab finishes without a DOM drop', () => withTabs(async (page, tabs) => {
  await tabs.first().click();
  await endWithoutDrop(page, 'last');
  expect(await tabs.allInnerTexts()).toEqual(['说明.txt', 'last.txt', 'first.txt']);
}), 45000);
