// Run after bun run build. Exercise the settings panel with the real workbench wheel and Escape handlers.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

test('settings lists scroll, collapse and filter independently across scope changes and refreshes', async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
    const origin = 'https://tauri.localhost/';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      return route.fulfill({ path: 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname) }).catch(() => route.abort());
    });
    await page.addInitScript(installDesktop, { folder: '/project', files: [], launches: [{ path: '/project', isDirectory: true }] });
    await page.addInitScript(() => {
      const native = window.__TAURI_INTERNALS__.invoke;
      const ids = Array.from({ length: 28 }, (_, i) => `item-${i}`);
      window.__TAURI_INTERNALS__.invoke = async (cmd, args = {}, options) => {
        if (cmd === 'get_os_info') return { platform: 'macos', homedir: '/home/test' };
        if (cmd === 'customization_locations') return { overrides: {}, defaultHooks: '/data/hooks.json' };
        if (cmd === 'hooks_list') return ids.map((name, i) => ({ name, events: [i === 0 ? 'after_edit' : 'startup'] }));
        if (/\/\.sidex\/(skills|rules)$/.test(args.path)) {
          if (cmd === 'exists') return true;
          if (cmd === 'read_dir') {
            const names = args.path.endsWith('/skills')
              ? ['add-dsl-page', 'agent_log_analyze', 'bi-assets-discovery', 'bi-data-fetch', 'code-review', ...ids.slice(5)]
              : ids;
            return (args.path.startsWith('/project') ? ['项目规范'] : [...names, 'A'.repeat(160)])
              .map(name => ({ name: name + '.md', is_dir: false }));
          }
        }
        if (cmd === 'settings_get' && args.section === 'sidex.models.custom') return ids;
        if (cmd === 'settings_get' && args.section === 'sidex.cascade') return { allowedOrigins: JSON.stringify(ids) };
        if (cmd === 'providers_catalog') return ids.map(id => ({ id, label: `Vendor ${id}`, envVars: [], defaultBaseUrl: 'https://example.org' }));
        if (cmd === 'providers_status') return [{ id: ids[0], label: 'Vendor', configured: true, enabled: false }];
        if (cmd === 'providers_detect_local') return ids.map(label => ({ label, models: [], baseUrl: 'http://localhost' }));
        if (cmd === 'accounts_list') return [];
        if (cmd === 'auth_get_usage') return { accounts: ids.map(id => ({ id, label: id })) };
        if (cmd === 'backup_options') return { settings: true, extensions: false, folders: ids, intervalMinutes: 10 };
        if (cmd === 'backup_status') return { linked: true, keyConfigured: true, cloudAvailable: true };
        if (cmd === 'backup_list') return args.cursor ? { items: [{ snapshotId: 'later-page', size: 1024 }] }
          : { items: ids.map(snapshotId => ({ snapshotId, size: 2048 })), cursor: 'next' };
        return native(cmd, args, options);
      };
    });
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__sidex_commandService);
    await page.evaluate(() => window.__sidex_commandService.executeCommand('sidex.backup.open'));
    await page.locator('.sidex-settings-nav-item[data-id="rules"]').click();
    const panel = page.locator('.sidex-settings-content');
    const region = name => panel.getByRole('region', { name, exact: true });
    const button = name => panel.getByRole('button', { name, exact: true });
    const search = name => panel.getByRole('searchbox', { name, exact: true });
    await button('New Skill').waitFor();
    expect(await panel.getByText('Data Sharing', { exact: true }).count()).toBe(0);
    expect(await page.locator('.sidex-settings-nav-item[data-id="privacy"], #section-privacy').count()).toBe(0);
    page.setDefaultTimeout(4500);
    const skills = region('Skills');
    const regionStats = el => [el.clientHeight, el.scrollHeight, el.clientWidth, el.scrollWidth];
    const [height, total] = await skills.evaluate(regionStats);
    expect(height).toBeLessThanOrEqual(360);
    expect(total).toBeGreaterThan(height);
    await skills.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await skills.hover();
    const before = await panel.evaluate(el => el.scrollTop);
    await page.mouse.wheel(0, 160);
    await page.waitForFunction(() => document.querySelector('[role="region"][aria-label="Skills"]').scrollTop > 0);
    expect(await panel.evaluate(el => el.scrollTop)).toBe(before);

    await skills.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(y => document.querySelector('.sidex-settings-content').scrollTop > y, before);

    await search('Search skills').fill(' ITEM-27 ');
    expect(await skills.getByText('item-27').isVisible()).toBe(true);
    expect(await skills.getByRole('button', { name: 'Edit' }).count()).toBe(1);
    expect(await region('Rules').getByRole('button', { name: 'Edit' }).count()).toBeGreaterThan(20);
    await button('Skills').press('Enter');
    expect(await button('Skills').getAttribute('aria-expanded')).toBe('false');
    expect(await search('Search skills').isVisible()).toBe(false);
    expect(await button('New Skill').isVisible()).toBe(true);
    await button('Project').click();
    await button('Skills').press('Space');
    expect(await search('Search skills').inputValue()).toBe(' ITEM-27 ');
    await panel.getByText('No matches', { exact: true }).filter({ visible: true }).waitFor();
    await search('Search skills').press('Escape');
    expect(await skills.getByText('项目规范').isVisible()).toBe(true);
    await button('All').click();
    await search('Search hooks').fill('after_edit');
    expect(await region('Hooks').getByText('item-0').isVisible()).toBe(true);
    expect(await region('Hooks').getByText('item-1', { exact: true }).isVisible()).toBe(false);
    await search('Search rules').fill('/home/test/.sidex/rules/item-12.md');
    expect(await region('Rules').getByRole('button', { name: 'Edit' }).count()).toBe(1);
    await search('Search rules').fill('项目');
    expect(await region('Rules').getByText('项目规范').isVisible()).toBe(true);
    await button('Clear search rules').click();
    expect(await search('Search rules').inputValue()).toBe('');
    await search('Search providers').fill('item-27');
    await region('API Keys').getByText('Vendor item-27', { exact: true }).filter({ visible: true }).waitFor();
    await search('Search providers').fill('');
    expect(await region('API Keys').getByText('Vendor item-27', { exact: true }).isVisible()).toBe(false);

    await button('查看历史备份').click();
    await search('搜索已加载的备份').fill('later-page');
    await panel.getByText('没有匹配项', { exact: true }).filter({ visible: true }).waitFor();
    await button('下一页备份').click();
    await region('历史备份').getByText(/later-page/).first().waitFor();
    await search('搜索已加载的备份').fill('');
    for (const [name, query] of [
      ['Usage', 'Search usage accounts'], ['Models', 'Search your models'],
      ['Detected on this machine', 'Search servers and accounts'], ['Allowed origins', 'Search allowed origins'],
      ['指定文件夹', '搜索文件夹'], ['历史备份', '搜索已加载的备份']]) {
      const list = region(name);
      const [height, total] = await list.evaluate(regionStats);
      expect(total, name).toBeGreaterThan(height);
      await search(query).fill('item-27');
      expect(await list.getByText(/item-27/).first().isVisible()).toBe(true);
      expect(await list.getByText(/item-26/).first().isVisible()).toBe(false);
      await button(name).click();
      expect(await list.isVisible()).toBe(false);
    }
    await page.setViewportSize({ width: 760, height: 620 });
    for (const list of [skills, region('Rules'), region('API Keys')]) {
      const [height, , width, fullWidth] = await list.evaluate(regionStats);
      expect(fullWidth).toBeLessThanOrEqual(width);
      expect(height).toBeLessThanOrEqual(270);
    }
    if (process.env.SETTINGS_CAPTURE) {
      await page.setViewportSize({ width: 1320, height: 1130 });
      await button('Rules').click();
      await page.mouse.move(0, 0);
      await button('Rules').evaluate(el => el.scrollIntoView({ block: 'start', behavior: 'instant' }));
      await panel.evaluate(el => { el.scrollTop -= 28; });
      await page.locator('.modal-editor-part.has-sidebar').screenshot({ path: process.env.SETTINGS_CAPTURE });
    }
  } finally {
    await browser.close();
  }
}, 90000);
