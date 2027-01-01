import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

function disk() {
  const native = window.__TAURI_INTERNALS__.invoke;
  const dirs = new Set(['/data/User', '/data/User/profiles', '/shared']);
  const files = (window.disk = {});
  const encode = value => new TextEncoder().encode(value);
  window.__TAURI_INTERNALS__.invoke = async (command, args = {}, opts = {}) => {
    const path = args.path ?? decodeURIComponent(opts.headers?.['x-sidex-path'] ?? '');
    switch (command) {
      case 'profiles_load':
        return window.profiles ?? [];
      case 'profiles_save':
        window.profiles = args.profiles;
        return;
      case 'profiles_load_associations':
        return window.associations ?? { workspaces: {}, emptyWindows: {} };
      case 'profiles_save_associations':
        window.associations = args.value;
        return;
      case 'plugin:dialog|open':
        return '/shared';
      case 'mkdir':
        dirs.add(path);
        return;
      case 'exists':
        if (dirs.has(path) || path in files) return true;
        break;
      case 'stat':
        if (dirs.has(path) || path in files)
          return {
            is_dir: dirs.has(path),
            is_file: !dirs.has(path),
            size: encode(files[path] ?? '').length,
            modified: 1700000000,
            created: 1700000000
          };
        break;
      case 'write_file_binary':
        files[path] = new TextDecoder().decode(new Uint8Array(args));
        return;
      case 'read_file_binary':
      case 'read_file_chunk':
        if (path in files) return encode(files[path]).slice(args.offset || 0).buffer;
        break;
    }
    return native(command, args, opts);
  };
}

test('workbench creates and switches profiles, syncs only on request and imports a remote edit', async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined
  });
  try {
    const page = await browser.newPage();
    const origin = 'https://tauri.localhost/';
    await page.route('**/*', r => {
      const url = new URL(r.request().url());
      if (!url.href.startsWith(origin)) return r.abort();
      return r.fulfill({ path: 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname) }).catch(() => r.abort());
    });
    const folder = '/example',
      file = folder + '/main.ts';
    const fixture = {
      folder,
      files: [file],
      launches: [
        { path: folder, isDirectory: true },
        { path: file, isDirectory: false }
      ]
    };
    await page.addInitScript({ content: `(${installDesktop})(${JSON.stringify(fixture)}); (${disk})();` });
    page.setDefaultTimeout(12000);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.sidex-chat-bubble');
    const run = id => page.evaluate(id => window.__sidex_commandService.executeCommand(id), id);
    const input = page.locator('.quick-input-widget input:visible').first();
    const profile = async (action, name) => {
      const result = run('workbench.profiles.actions.' + action + 'Profile');
      await input.fill(name);
      await input.press('Enter');
      await result;
    };
    await profile('create', 'Android');
    expect(await page.evaluate(() => window.profiles.map(p => p.name))).toEqual(['Android']);
    expect(await page.evaluate(() => window.associations.workspaces['file:///example'])).not.toBe(
      '__default__profile__'
    );
    await profile('switch', 'Default');
    expect(await page.evaluate(() => window.associations.workspaces['file:///example'])).toBe('__default__profile__');
    const shared = '/shared/sidex-settings.json';
    expect(await page.evaluate(path => window.disk[path], shared)).toBeUndefined();
    await run('workbench.userDataSync.actions.syncNow');
    expect(JSON.parse(await page.evaluate(path => window.disk[path], shared)).version).toBe(1);
    await page.evaluate(path => {
      window.disk[path] = JSON.stringify({ version: 1, settings: { 'editor.fontSize': 19 } });
    }, shared);
    await run('workbench.userDataSync.actions.syncNow');
    expect(await page.evaluate(() => window.disk['/data/User/settings.json'])).toMatch(/"editor.fontSize"\s*:\s*19/);
    await run('workbench.userDataSync.actions.turnOff');
  } finally {
    await browser.close();
  }
}, 45000);
