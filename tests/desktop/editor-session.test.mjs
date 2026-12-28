// Run after bun run build with bun test tests/desktop/editor-session.test.mjs.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URI } from '../../src/vs/base/common/uri.ts';

const folder = URI.file(join(tmpdir(), 'SideX 测试')).fsPath;
const files = ['说明.txt', 'notes.txt', 'closed.txt'].map(name => join(folder, name));

// Only stub the native boundary. The workbench creates, serializes and restores its own editors.
function installDesktop({ folder, files, launches }) {
  const bytes = new TextEncoder().encode('sample\n');
  const invoke = async (command, args = {}) => {
    const directory = args.path === folder || args.path === '/data';
    const file = files.includes(args.path);
    switch (command) {
      case 'take_cli_launch': return launches.shift() ?? null;
      case 'storage_get': return localStorage.getItem(args.key);
      case 'storage_set': return localStorage.setItem(args.key, args.value);
      case 'storage_delete': return localStorage.removeItem(args.key);
      case 'get_user_data_dir': return '/data';
      case 'exists': return directory || file;
      case 'stat':
        if (!directory && !file) throw Error('ENOENT');
        return { is_dir: directory, is_file: file, size: bytes.length, modified: 1700000000, created: 1700000000 };
      case 'read_dir': case 'git_find_repos': return [];
      case 'read_file_chunk': case 'read_file_binary':
        if (!file) throw Error('ENOENT');
        return bytes.slice(args.offset || 0).buffer;
      case 'plugin:event|listen': case 'watch_start': return 1;
      case 'extension_platform_bootstrap': return new Promise(() => {});
      default: return null;
    }
  };
  window.__TAURI_INTERNALS__ = {
    invoke, transformCallback: () => 1, unregisterCallback() {}, convertFileSrc: s => s,
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } }
  };
}

test('desktop restores open tabs, order and active file after an immediate restart', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'sidex-restart-'));
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      return new Response(Bun.file('dist' + (path === '/' ? '/index.html' : path)));
    }
  });
  const url = server.url.href;

  async function start(launches, check) {
    const context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined, headless: true
    });
    try {
      const page = context.pages()[0];
      await page.route('**/*', r => r.request().url().startsWith(url) ? r.continue() : r.abort());
      await page.addInitScript(installDesktop, { folder, files, launches });
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await check(page, page.locator('.tabs-container .tab'));
    } finally {
      await context.close();
    }
  }

  try {
    const launches = [folder, ...files].map(path => ({ path, isDirectory: path === folder, add: false }));
    await start(launches, async (_, tabs) => {
      const closed = tabs.filter({ hasText: 'closed.txt' });
      await closed.click({ button: 'middle' });
      await closed.waitFor({ state: 'detached' });
      await tabs.filter({ hasText: '说明.txt' }).click();
    });
    await start([], async (page, tabs) => {
      await page.waitForSelector('.activitybar .action-item');
      expect(new URL(page.url()).searchParams.get('folder')).toBe(URI.file(folder).toString());
      await page.locator('.tabs-container .tab.active').filter({ hasText: '说明.txt' }).waitFor({ timeout: 8000 });
      expect(await tabs.allInnerTexts()).toEqual(['说明.txt', 'notes.txt']);
      await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.closeAllEditors'));
      await tabs.waitFor({ state: 'detached' });
    });
    await start([], async (page, tabs) => {
      await page.waitForFunction(() => !!window.__sidex_editorGroupsService);
      await page.evaluate(() => window.__sidex_editorGroupsService.whenRestored);
      expect(new URL(page.url()).searchParams.get('folder')).toBe(URI.file(folder).toString());
      expect(await tabs.filter({ hasText: /\.txt/ }).count()).toBe(0);
    });
  } finally {
    server.stop(true);
    rmSync(profile, { recursive: true, force: true });
  }
}, 60000);
