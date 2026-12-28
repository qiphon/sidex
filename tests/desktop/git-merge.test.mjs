// Run after bun run build with bun test tests/desktop/git-merge.test.mjs.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

for (const choice of ['Current', 'Incoming', 'Both']) {
  test(`resolve a real merge from the diff with Accept ${choice} and commit it from SCM`, async () => {
    const folder = mkdtempSync(join(tmpdir(), 'sidex-merge-'));
    const name = '合并 file.txt';
    const file = join(folder, name);
    const git = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    // Use the packaged desktop origin so the diff editor loads the built editor worker.
    const origin = 'https://tauri.localhost';
    let browser;
    try {
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Alice');
      git('config', 'user.email', 'alice@example.org');
      git('config', 'merge.conflictStyle', 'diff3');
      for (const value of ['base', 'incoming', 'current']) {
        if (value === 'incoming') git('checkout', '-qb', 'feature');
        if (value === 'current') git('checkout', '-q', 'main');
        writeFileSync(file, 'start\n' + value + '\nend\n');
        git('add', name);
        git('commit', '-qm', value);
      }
      expect(() => git('merge', 'feature')).toThrow();
      const merging = () => { try { return !!git('rev-parse', '--verify', 'MERGE_HEAD'); } catch { return false; } };
      browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
      const page = await browser.newPage({ viewport: { width: 1600, height: 850 } });
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        const path = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
        return route.fulfill({ path }).catch(() => route.abort());
      });
      await page.exposeFunction('saveTestFile', data => writeFileSync(file, new Uint8Array(data)));
      await page.exposeFunction('gitInvoke', (cmd, params) => {
        switch (cmd) {
          case 'git_find_repos': return [folder];
          case 'git_is_repo': return true;
          case 'git_status': {
            const conflicted = !!git('ls-files', '-u');
            const changes = git('status', '--porcelain') ? [{ path: name,
              staged: !conflicted, status: conflicted ? 'conflicted' : 'modified' }] : [];
            return { branch: 'main', changes, merge_in_progress: merging() };
          }
          case 'git_log': case 'git_log_graph': return [];
          case 'git_run': return git(...params.args);
          case 'git_add': return git('add', '--', ...params.files);
          case 'git_commit':
            if (params.message) git('commit', '-m', params.message);
            else git('commit', '--no-edit', '--cleanup=strip');
            return git('rev-parse', 'HEAD');
          default: throw new Error(cmd);
        }
      });
      await page.addInitScript(installDesktop, { folder, files: [file], launches: [], content: readFileSync(file, 'utf8') });
      await page.goto(origin + '/?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.__sidex_editorGroupsService?.isReady);
      await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.view.scm'));
      const scm = page.locator('.scm-view');
      const resource = scm.getByText(name, { exact: true }).first();
      await resource.waitFor({ timeout: 5000 });
      const commit = scm.locator('.monaco-button').filter({ hasText: 'Commit Merge' }).first();
      if (choice === 'Current') {
        await commit.waitFor({ timeout: 3000 });
        expect(await commit.isDisabled()).toBe(true);
        await page.evaluate(() => window.__sidex_commandService.executeCommand('git.commitAll'));
        expect(git('ls-files', '-u')).not.toBe('');
      }
      await resource.click();
      const diff = page.locator('.monaco-diff-editor');
      await diff.waitFor({ timeout: 5000 });
      const action = diff.getByRole('button', { name: 'Accept ' + choice, exact: false });
      await action.waitFor({ timeout: 3500 });
      await resource.hover();
      const resolve = scm.getByRole('button', { name: /Mark as Resolved/ }).first();
      await resolve.click({ timeout: 3000 });
      expect(git('ls-files', '-u')).not.toBe('');
      await action.click();
      await action.waitFor({ state: 'detached', timeout: 3000 });
      if (choice === 'Incoming') {
        await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModifiedEditor().getModel().undo());
        await action.waitFor({ timeout: 3500 });
        await action.click();
        await action.waitFor({ state: 'detached', timeout: 3000 });
      }
      await resource.hover();
      await resolve.click({ timeout: 3000 });
      await page.waitForFunction(() => [...document.querySelectorAll('.scm-view .monaco-button')].some(button =>
        button.textContent.includes('Commit Merge') && button.getAttribute('aria-disabled') !== 'true'), null, { timeout: 3500 });
      expect(git('ls-files', '-u')).toBe('');
      const expected = 'start\n' + (choice === 'Both' ? 'current\nincoming' : choice.toLowerCase()) + '\nend\n';
      expect(git('show', ':' + name)).toBe(expected);
      if (choice === 'Both') {
        await scm.locator('.monaco-editor .view-lines').first().click();
        await page.keyboard.insertText('Keep both versions');
      }
      await commit.click({ timeout: 3000 });
      await commit.waitFor({ state: 'detached', timeout: 4000 });
      expect(merging()).toBe(false);
      expect(git('log', '-1', '--format=%P').trim().split(' ')).toHaveLength(2);
      expect(git('show', 'HEAD:' + name)).toBe(expected);
      if (choice === 'Both') expect(git('log', '-1', '--format=%s').trim()).toBe('Keep both versions');
    } finally {
      await browser?.close();
      rmSync(folder, { recursive: true, force: true });
    }
  }, 45000);
}
