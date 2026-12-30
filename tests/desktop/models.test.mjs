// Run after bun run build. Exercise the settings panel with a persistent native settings stub.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

test('Enabled models appear first, and Disable All includes filtered models without reordering the registry', async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage();
    const origin = 'https://tauri.localhost/';
    const custom = ['local/c', { id: 'openai/a', name: 'Alpha' }, 'local/b'];
    const settings = { 'sidex.models.custom': custom, 'sidex.models.enabled': ['local/b', 'openai/a'] };
    const writes = [];
    let rejectSave = true;
    let rejectRegistryRead = false;
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      const path = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
      return route.fulfill({ path }).catch(() => route.abort());
    });
    await page.addInitScript(installDesktop, { folder: '/project', files: [], launches: [] });
    await page.exposeFunction('modelSettings', (command, args) => {
      if (rejectRegistryRead && args.section === 'sidex.models.custom') throw new Error('Test registry unavailable');
      if (command === 'settings_get') return settings[args.section] ?? null;
      if (rejectSave) throw new Error('Test write failed');
      writes.push(args);
      settings[args.key] = args.value;
    });
    const section = page.locator('#section-models');
    const rows = section.locator('.sidex-settings-model-item');
    const visibleIds = () => rows.filter({ visible: true }).evaluateAll(items => items.map(item => item.dataset.modelId));
    const enabled = rows.locator('.sidex-settings-toggle.on');
    const disable = section.getByRole('button', { name: 'Disable All', exact: true });
    async function openModels() {
      await page.goto(origin, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.__sidex_commandService);
      await page.evaluate(async () => {
        const native = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = async (cmd, args, options) => {
          if (cmd === 'settings_get' || cmd === 'settings_update') return window.modelSettings(cmd, args);
          if (cmd.startsWith('providers_') || cmd === 'accounts_list') return [];
          return native(cmd, args, options);
        };
        window.changes = 0;
        window.addEventListener('sidex-models-changed', () => window.changes++);
        await window.__sidex_commandService.executeCommand('sidex.backup.open');
      });
      await page.locator('.sidex-settings-nav-item[data-id="models"]').click();
      await rows.first().waitFor();
    }
    await openModels();
    expect(await enabled.count()).toBe(2);
    expect(await disable.count()).toBe(1);
    const search = section.getByPlaceholder('Search your models');
    // Keep registry order within each group, even when models were enabled in reverse order.
    expect(await visibleIds()).toEqual(['openai/a', 'local/b', 'local/c']);
    await search.fill('local/');
    expect(await visibleIds()).toEqual(['local/b', 'local/c']);
    await search.fill('alpha');
    await disable.click();
    await section.getByRole('alert').waitFor({ timeout: 3000 });
    expect(await enabled.count()).toBe(2);
    expect(await page.evaluate(() => window.changes)).toBe(0);
    rejectSave = false;
    await disable.click();
    await page.waitForFunction(() => window.changes === 1);
    expect(await enabled.count()).toBe(0);
    expect(await disable.isDisabled()).toBe(true);
    expect(await search.inputValue()).toBe('alpha');
    expect(await rows.filter({ visible: true }).count()).toBe(1);
    expect(writes).toEqual([{ key: 'sidex.models.enabled', value: [], scope: 'user' }]);
    await openModels();
    expect(await disable.isDisabled()).toBe(true);
    expect(await rows.count()).toBe(3);
    expect(await visibleIds()).toEqual(['local/c', 'openai/a', 'local/b']);
    expect(await enabled.count()).toBe(0);
    await rows.filter({ hasText: 'Alpha' }).locator('.sidex-settings-toggle').click();
    await page.waitForFunction(() => window.changes === 1);
    expect(await disable.isEnabled()).toBe(true);
    expect(await visibleIds()).toEqual(['openai/a', 'local/c', 'local/b']);
    expect(settings['sidex.models.enabled']).toEqual(['openai/a']);
    expect(settings['sidex.models.custom']).toEqual(custom);

    // A failed registry read must not turn the enabled subset into the whole registry.
    rejectRegistryRead = true;
    await openModels();
    await disable.click();
    await page.waitForFunction(() => window.changes === 1);
    expect(settings['sidex.models.enabled']).toEqual([]);
    expect(settings['sidex.models.custom']).toEqual(custom);
  } finally {
    await browser.close();
  }
}, 60000);
