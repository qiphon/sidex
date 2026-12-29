// Run after bun run build. All pushes are confined to a temporary bare repository.
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

for (const tracked of [true, false]) {
  test(tracked ? 'commit offers Push until the outgoing commit reaches the upstream'
    : 'a new branch can be pushed from the detected nested repository', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sidex-push-'));
    const repo = join(root, 'project');
    const remote = join(root, 'remote.git');
    const file = join(repo, 'sample.txt');
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    const local = (...args) => git('-C', repo, ...args);
    const transfers = [];
    let browser;
    try {
      git('init', '-q', '--bare', remote);
      git('init', '-q', '-b', 'main', repo);
      local('config', 'user.name', 'Alice');
      local('config', 'user.email', 'alice@example.org');
      local('remote', 'add', 'origin', remote);
      writeFileSync(file, 'one\n');
      local('add', 'sample.txt');
      local('commit', '-qm', 'first');
      local('push', '-qu', 'origin', 'main');
      if (!tracked) local('switch', '-qc', 'topic/test');
      writeFileSync(file, 'two\n');
      local('add', 'sample.txt');

      browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
      const page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
      const origin = 'https://tauri.localhost/';
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (!url.href.startsWith(origin)) return route.abort();
        const path = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
        return route.fulfill({ path }).catch(() => route.abort());
      });
      await page.exposeFunction('gitInvoke', (cmd, params) => {
        switch (cmd) {
          case 'git_find_repos': return [repo];
          case 'git_is_repo': return true;
          case 'git_status': {
            const status = local('status', '--porcelain');
            const changes = status ? [{ path: 'sample.txt', status: 'modified', staged: status.startsWith('M') }] : [];
            return { branch: local('branch', '--show-current').trim() || 'HEAD', changes };
          }
          case 'git_log': case 'git_log_graph': return [];
          case 'git_commit':
            local('commit', '-qm', params.message);
            return local('rev-parse', 'HEAD').trim();
          case 'git_run':
          case 'git_pull':
          case 'git_push': {
            const args = params.args ?? [cmd.slice(4)];
            if (['pull', 'push'].includes(args[0])) {
              transfers.push(args[0]);
              if (params.path !== repo) throw Error('Wrong repository');
              if (tracked && transfers.length === 1) throw Error('Test push rejected');
            }
            return local(...args);
          }
          default: throw Error(cmd);
        }
      });
      await page.addInitScript(installDesktop, { folder: root, files: [file], launches: [] });
      await page.goto(origin + '?folder=' + encodeURIComponent(URI.file(root).toString()), { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.__sidex_editorGroupsService?.isReady);
      const execute = id => page.evaluate(command => window.__sidex_commandService.executeCommand(command), id);
      await execute('workbench.view.scm');
      const scm = page.locator('.scm-view');
      const button = text => scm.locator('.monaco-button').filter({ hasText: text }).first();
      const commit = button('Commit');
      const push = button('Push');
      await commit.waitFor({ timeout: 5000 });
      await scm.locator('.monaco-editor .view-lines').first().click();
      await page.keyboard.insertText('second');
      await commit.click();
      await scm.getByText('sample.txt', { exact: true }).first().waitFor({ state: 'detached', timeout: 3500 });
      expect(local('log', '-1', '--format=%s').trim()).toBe('second');
      expect(transfers).toEqual([]);
      await push.waitFor({ timeout: 3000 });
      if (tracked) {
        expect(await push.innerText()).toContain('1');
        writeFileSync(file, 'three\n');
        await execute('git.refresh');
        await commit.waitFor({ timeout: 2500 });
        local('restore', 'sample.txt');
        await execute('git.refresh');
        await push.click({ timeout: 2500 });
        await page.getByText(/Test push rejected/).first().waitFor({ timeout: 3000 });
        expect(await push.isVisible()).toBe(true);
      }
      await push.click({ timeout: 2500 });
      await commit.waitFor({ timeout: 3000 });
      expect(transfers).toEqual(tracked ? ['push', 'push'] : ['push']);
      expect(local('rev-parse', '@{upstream}')).toBe(local('rev-parse', 'HEAD'));
      expect(git('-C', remote, 'rev-parse', tracked ? 'main' : 'topic/test')).toBe(local('rev-parse', 'HEAD'));
    } finally {
      await browser?.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 45000);
}
