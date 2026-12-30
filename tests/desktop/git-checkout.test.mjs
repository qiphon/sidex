// Run after bun run build. Only the native bridge is substituted for the Git operations.
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

test('title bar and checkout commands switch the selected repository without reloading', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sidex-checkout-'));
  const repo = join(root, 'project');
  const file = join(repo, 'sample.txt');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  const local = (...args) => git('-C', repo, ...args).trim();
  const checkouts = [];
  let browser;
  try {
    git('init', '-q', '-b', 'main', repo);
    local('config', 'user.name', 'Alice');
    local('config', 'user.email', 'alice@example.org');
    writeFileSync(file, 'first\n');
    local('add', '.');
    local('commit', '-qm', 'first');
    local('branch', 'topic/test');
    local('tag', 'v1');
    writeFileSync(file, 'second\n');
    local('commit', '-qam', 'second');

    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
    const page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
    page.setDefaultTimeout(6000);
    const origin = 'https://tauri.localhost/';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      return route.fulfill({ path: 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname) }).catch(() => route.abort());
    });
    await page.exposeFunction('gitInvoke', (cmd, params) => {
      switch (cmd) {
        case 'git_find_repos': return [repo];
        case 'git_is_repo': return true;
        case 'git_status': return { branch: local('branch', '--show-current') || 'HEAD', changes: [] };
        case 'git_log': case 'git_log_graph': return [];
        case 'git_run':
          if (params.args[0] === 'checkout') checkouts.push(params.path);
          return git('-C', params.path, ...params.args);
        default: throw Error(cmd);
      }
    });
    await page.addInitScript(installDesktop, { folder: root, files: [file], launches: [] });
    await page.goto(origin + '?folder=' + encodeURIComponent(URI.file(root).toString()), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForFunction(() => window.__sidex_editorGroupsService?.isReady, undefined, { timeout: 30000 });
    const select = async name => {
      await page.locator('.sidex-branch-container').first().click();
      await page.locator('.sidex-git-popup').getByText(name, { exact: true }).click();
    };
    await page.evaluate(() => { window.checkoutTest = true; });
    await page.locator('.sidex-branch-name', { hasText: 'main' }).first().waitFor();
    const cancel = page.evaluate(() => window.__sidex_commandService.executeCommand('git.checkout')).then(() => '', err => err.message);
    const picker = page.locator('.quick-input-widget');
    expect(await Promise.race([cancel, picker.waitFor().then(() => 'visible')])).toBe('visible');
    await page.keyboard.press('Escape');
    expect(await cancel).toBe('');
    expect(checkouts).toEqual([]);
    await select('topic/test');
    await page.locator('.sidex-branch-name', { hasText: 'topic/test' }).first().waitFor();
    expect(local('branch', '--show-current')).toBe('topic/test');
    expect(readFileSync(file, 'utf8')).toBe('first\n');

    const pick = page.evaluate(() => window.__sidex_commandService.executeCommand('git.checkoutTo'));
    await picker.getByText('main', { exact: true }).first().click();
    await pick;
    expect(local('branch', '--show-current')).toBe('main');

    writeFileSync(file, 'keep my edit\n');
    await select('topic/test');
    await page.getByText(/would be overwritten by checkout/).first().waitFor();
    expect(local('branch', '--show-current')).toBe('main');
    expect(readFileSync(file, 'utf8')).toBe('keep my edit\n');
    local('restore', 'sample.txt');
    await select('v1');
    await page.locator('.sidex-branch-name', { hasText: 'HEAD' }).first().waitFor();
    expect(local('branch', '--show-current')).toBe('');
    expect(local('rev-parse', 'HEAD')).toBe(local('rev-parse', 'refs/tags/v1'));
    await select('New Branch...');
    const input = picker.locator('input').first();
    await input.fill('from-tag');
    await input.press('Enter');
    await page.locator('.sidex-branch-name', { hasText: 'from-tag' }).first().waitFor();
    expect(local('branch', '--show-current')).toBe('from-tag');
    expect(checkouts).toEqual([repo, repo, repo, repo, repo]);
    expect(await page.evaluate(() => window.checkoutTest)).toBe(true);
  } finally {
    await browser?.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 60000);
