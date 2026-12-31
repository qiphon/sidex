// Run after bun run build with bun test tests/desktop/git-staged.test.mjs.
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

async function openScmTree(browser, folder, names, git) {
  const page = await createPage(browser);
  const calls = [];
  await page.exposeFunction('gitInvoke', (cmd, params) => {
    switch (cmd) {
      case 'git_find_repos': return [folder];
      case 'git_is_repo': return true;
      case 'git_log': case 'git_log_graph': return [];
      case 'git_run': return git(...params.args);
      case 'git_status': {
        const changes = [];
        for (const row of git('status', '--porcelain', '-z', '-uall').split('\0').filter(Boolean)) {
          const path = row.slice(3);
          if (row[0] === 'M') changes.push({ path, staged: true, status: 'modified' });
          if (row[1] !== ' ') {
            const status = row[1] === '?' ? 'untracked' : row[1] === 'D' ? 'deleted' : 'modified';
            changes.push({ path, staged: false, status });
          }
        }
        return { branch: 'main', changes };
      }
      case 'git_restore':
        calls.push([cmd, params.files.slice().sort()]);
        return git('--literal-pathspecs', 'restore', ...(params.source ? ['--source=' + params.source] : []),
          ...(params.staged ? ['--staged'] : []), ...(params.worktree ? ['--worktree'] : []), '--', ...params.files);
      case 'git_clean':
        calls.push([cmd, params.files.slice().sort()]);
        return git('--literal-pathspecs', 'clean', '-f', ...(params.dirs ? ['-d'] : []), '--', ...params.files);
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
  return { page, rows: page.locator('.scm-view .monaco-list-row'), calls };
}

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
    const { rows, calls } = await openScmTree(browser, folder, names, git);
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

test('SCM folder discard confirms the scope and keeps staged, ignored and unrelated files', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'sidex-scm-discard-'));
  const git = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: 'pipe' });
  const parent = 'apps/live-family/src/i18n';
  const partial = parent + '/index.json';
  const deleted = parent + '/@types/resources.d.ts';
  const extra = parent + '/@types/新 文件.ts';
  const ignored = parent + '/local.tmp';
  const names = [partial, deleted, 'outside.txt'];
  const read = name => readFileSync(join(folder, name), 'utf8');
  let browser;
  try {
    git('init', '-q', '-b', 'main');
    mkdirSync(join(folder, parent, '@types'), { recursive: true });
    writeFileSync(join(folder, '.gitignore'), '*.tmp\n');
    for (const name of names) writeFileSync(join(folder, name), 'base\n');
    git('add', '.');
    git('-c', 'user.name=Alice', '-c', 'user.email=alice@example.org', 'commit', '-qm', 'base');
    writeFileSync(join(folder, partial), 'staged\n');
    git('add', partial);
    writeFileSync(join(folder, partial), 'unstaged\n');
    rmSync(join(folder, deleted));
    for (const name of [extra, ignored, 'outside.txt']) writeFileSync(join(folder, name), 'keep\n');
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
    const { page, rows, calls } = await openScmTree(browser, folder, [...names, extra, ignored], git);
    const compact = rows.filter({ hasText: /apps.*live-family.*src.*i18n/ });
    const dialog = page.locator('.monaco-dialog-box');
    const discard = async () => {
      await compact.last().hover({ timeout: 5000 });
      await compact.last().getByRole('button', { name: /^Discard Changes/ }).click({ timeout: 3000 });
      await dialog.waitFor({ timeout: 3000 });
      expect(await dialog.innerText()).toContain(extra);
    };
    await compact.nth(1).waitFor({ timeout: 5000 });
    expect(await compact.first().locator('.codicon-discard').count()).toBe(0);
    await discard();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(calls).toEqual([]);
    expect(read(partial)).toBe('unstaged\n');
    await discard();
    await dialog.getByRole('button', { name: /Discard Tracked/ }).click();
    await rows.filter({ hasText: 'resources.d.ts' }).waitFor({ state: 'detached', timeout: 5000 });
    expect(read(partial)).toBe('staged\n');
    expect(read(deleted)).toBe('base\n');
    expect(read(extra)).toBe('keep\n');
    writeFileSync(join(folder, partial), 'again\n');
    await page.evaluate(() => window.__sidex_commandService.executeCommand('git.refresh'));
    // The model refresh finishes before the tree has rendered the second index.json row.
    await rows.filter({ hasText: 'index.json' }).nth(1).waitFor({ timeout: 5000 });
    await compact.last().click({ button: 'right' });
    // MenuActionViewItem intentionally ignores mouse-up for 100 ms after it opens.
    await page.getByRole('menuitem', { name: /Discard Changes/ }).click({ delay: 150, timeout: 3000 });
    await dialog.waitFor({ timeout: 3000 });
    expect(await dialog.innerText()).toContain(extra);
    expect(await dialog.innerText()).toContain(partial);
    await dialog.getByRole('button', { name: /Discard All/ }).click({ timeout: 3000 });
    await rows.filter({ hasText: '新 文件.ts' }).waitFor({ state: 'detached', timeout: 5000 });
    expect(calls).toEqual([
      ['git_restore', [deleted, partial]],
      ['git_restore', [partial]],
      ['git_clean', [extra]]
    ]);
    expect(read(partial)).toBe('staged\n');
    expect(git('show', ':' + partial)).toBe('staged\n');
    expect(existsSync(join(folder, extra))).toBe(false);
    expect(read(ignored)).toBe('keep\n');
    expect(read('outside.txt')).toBe('keep\n');

    // Ordinary child folders act independently, including single-kind selections.
    writeFileSync(join(folder, partial), 'modified\n');
    writeFileSync(join(folder, extra), 'local\n');
    await page.evaluate(() => window.__sidex_commandService.executeCommand('git.refresh'));
    const child = rows.filter({ hasText: '@types' });
    await child.hover({ timeout: 5000 });
    await child.getByRole('button', { name: /^Discard Changes/ }).click();
    await dialog.getByRole('button', { name: /Discard All/ }).click({ timeout: 3000 });
    await child.waitFor({ state: 'detached', timeout: 5000 });
    expect(read(partial)).toBe('modified\n');
    expect(existsSync(join(folder, extra))).toBe(false);
    await compact.last().hover();
    await compact.last().getByRole('button', { name: /^Discard Changes/ }).click();
    await dialog.getByRole('button', { name: 'Discard Changes' }).click({ timeout: 3000 });
    await compact.nth(1).waitFor({ state: 'detached', timeout: 5000 });
    expect(read(partial)).toBe('staged\n');
    expect(calls.slice(3)).toEqual([['git_clean', [extra]], ['git_restore', [partial]]]);
  } finally {
    await browser?.close();
    rmSync(folder, { recursive: true, force: true });
  }
}, 60000);
