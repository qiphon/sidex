// Run after bun run build with bun test tests/desktop/git-staged.test.mjs.
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const origin = 'https://tauri.localhost/';

async function createPage(browser) {
  const page = await browser.newPage({ viewport: { width: 1540, height: 900 } });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (!url.href.startsWith(origin)) return route.abort();
    const path = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
    return route.fulfill({ path }).catch(() => route.abort());
  });
  return page;
}

test('saving after staging shows one file in both SCM groups with separate diffs', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'sidex-staged-'));
  const name = '说明 file.txt';
  const file = join(folder, name);
  const git = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: 'pipe' });
  let browser;
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(file, 'base\n');
    git('add', name);
    git('-c', 'user.name=Alice', '-c', 'user.email=alice@example.org', 'commit', '-qm', 'base');
    writeFileSync(file, 'staged\n');
    git('add', name);
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
    const page = await createPage(browser);
    await page.exposeFunction('saveTestFile', data => writeFileSync(file, new Uint8Array(data)));
    await page.exposeFunction('gitInvoke', (cmd, params) => {
      switch (cmd) {
        case 'git_find_repos': return [folder];
        case 'git_is_repo': return true;
        case 'git_status': {
          const [index, worktree] = git('status', '--porcelain').slice(0, 2);
          const entry = { path: name, status: 'modified', head_oid: git('rev-parse', 'HEAD:' + name).trim(),
            index_oid: git('rev-parse', ':' + name).trim() };
          const changes = [];
          if (index === 'M') changes.push({ ...entry, staged: true });
          if (worktree === 'M') changes.push({ ...entry, staged: false });
          return { branch: 'main', changes };
        }
        case 'git_log': case 'git_log_graph': return [];
        case 'git_run': return git(...params.args);
        case 'git_show': return [...execFileSync('git', ['cat-file', 'blob', params.oid], { cwd: folder })];
        case 'git_add': return git('add', '--', ...params.files);
        default: throw new Error(cmd);
      }
    });
    await page.addInitScript(installDesktop, {
      folder, files: [file], launches: [{ path: file, isDirectory: false }], content: 'staged\n'
    });
    await page.goto(origin + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
    await page.locator('.tab.active').filter({ hasText: name }).first().waitFor();
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.view.scm'));
    const rows = page.locator('.scm-view').getByText(name, { exact: true });
    const badge = page.locator('.activitybar .codicon-source-control-view-icon + .badge .badge-content');
    await rows.first().waitFor({ timeout: 5000 });
    expect(await rows.count()).toBe(1);
    await page.evaluate(async () => {
      window.__sidex_editorService.activeTextEditorControl.getModel().setValue('latest\n');
      await window.__sidex_commandService.executeCommand('workbench.action.files.save');
    });
    await rows.nth(1).waitFor({ timeout: 5000 });
    expect(await rows.count()).toBe(2);
    expect(git('status', '--porcelain').slice(0, 2)).toBe('MM');
    await badge.filter({ hasText: /^1$/ }).waitFor({ timeout: 3000 });
    expect(await badge.innerText()).toBe('1');
    const checkDiff = async (row, original, modified) => {
      await row.click();
      await page.waitForFunction(([left, right]) => {
        const editor = window.__sidex_editorService.activeTextEditorControl;
        return editor?.getOriginalEditor?.().getValue() === left && editor.getModifiedEditor().getValue() === right;
      }, [original, modified], { timeout: 6000 });
    };
    await checkDiff(rows.first(), 'base\n', 'staged\n');
    await checkDiff(rows.last(), 'staged\n', 'latest\n');
    await rows.last().hover();
    await page.locator('.scm-view').getByRole('button', { name: /^Stage Changes/ }).first().click({ timeout: 3500 });
    await rows.nth(1).waitFor({ state: 'detached', timeout: 4000 });
    expect(git('show', ':' + name)).toBe('latest\n');
    await checkDiff(rows.first(), 'base\n', 'latest\n');
  } finally {
    await browser?.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 50000);

test('SCM tree stages the whole compact folder and can unstage a nested folder independently', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'sidex-scm-tree-'));
  const git = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: 'pipe' });
  const parent = 'apps/live-family/src/i18n';
  const nested = parent + '/@types/resources.d.ts';
  const direct = parent + '/index.json';
  const names = [nested, direct, 'outside.txt'];
  let browser;
  try {
    git('init', '-q', '-b', 'main');
    mkdirSync(join(folder, parent, '@types'), { recursive: true });
    for (const name of names) writeFileSync(join(folder, name), 'base\n');
    git('add', '.');
    git('-c', 'user.name=Alice', '-c', 'user.email=alice@example.org', 'commit', '-qm', 'base');
    for (const name of names) writeFileSync(join(folder, name), 'changed\n');
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
    const page = await createPage(browser);
    const calls = [];
    await page.exposeFunction('gitInvoke', (cmd, params) => {
      switch (cmd) {
        case 'git_find_repos': return [folder];
        case 'git_is_repo': return true;
        case 'git_log': case 'git_log_graph': return [];
        case 'git_run': return git(...params.args);
        case 'git_status':
          return {
            branch: 'main',
            changes: git('status', '--porcelain', '-z')
              .split('\0')
              .filter(Boolean)
              .map(row => ({ path: row.slice(3), status: 'modified', staged: row[0] === 'M' }))
          };
        case 'git_add':
        case 'git_reset': {
          calls.push([cmd, params.files.slice().sort()]);
          const args = cmd === 'git_add' ? ['add'] : ['reset', 'HEAD'];
          return git('--literal-pathspecs', ...args, '--', ...params.files);
        }
        default: throw new Error(cmd);
      }
    });
    await page.addInitScript(installDesktop, { folder, files: names.map(name => join(folder, name)), launches: [] });
    await page.goto(origin + '?folder=' + encodeURIComponent(URI.file(folder).toString()), {
      waitUntil: 'domcontentloaded'
    });
    await page.waitForFunction(() => window.__sidex_editorGroupsService?.isReady);
    await page.evaluate(async () => {
      await window.__sidex_commandService.executeCommand('workbench.view.scm');
      await window.__sidex_commandService.executeCommand('workbench.scm.action.setTreeViewMode');
    });
    const rows = page.locator('.scm-view .monaco-list-row');
    const compact = rows.filter({ hasText: /apps.*live-family.*src.*i18n/ });
    const child = rows.filter({ hasText: '@types' });
    const action = async (row, name) => {
      await row.hover({ timeout: 5000 });
      await row.getByRole('button', { name }).click({ timeout: 3000 });
    };
    await child.first().waitFor({ timeout: 5000 });
    await action(compact, /^Stage Changes/);
    await rows.filter({ hasText: /Staged Changes/i }).first().waitFor({ timeout: 5000 });
    expect(git('diff', '--cached', '--name-only').trim().split('\n')).toEqual([nested, direct]);
    expect(git('diff', '--name-only').trim()).toBe('outside.txt');
    await action(child.first(), /^Unstage Changes/);
    await child.locator('.codicon-add').waitFor({ state: 'attached', timeout: 5000 });
    expect(git('diff', '--cached', '--name-only').trim()).toBe(direct);
    await action(child, /^Stage Changes/);
    await child.locator('.codicon-remove').waitFor({ state: 'attached', timeout: 5000 });
    expect(calls).toEqual([
      ['git_add', [join(folder, nested), join(folder, direct)]],
      ['git_reset', [join(folder, nested)]],
      ['git_add', [join(folder, nested)]]
    ]);
  } finally {
    await browser?.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 60000);
