// Run after bun run build with bun test tests/desktop/git-feedback.test.mjs.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const folder = mkdtempSync(join(tmpdir(), 'sidex-git-ui-'));
const files = ['source.txt', '说明 文档.md'].map(file => join(folder, file));
const git = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let browser, page, server;
let changes = [{ path: 'notes.txt', staged: false, status: 'untracked' }, { path: 'app.ts', staged: true, status: 'added' }];
const calls = [];

beforeAll(async () => {
  git('init', '-q', '-b', 'main');
  writeFileSync(files[0], 'sample\n');
  writeFileSync(files[1], 'docs\n');
  git('add', '.');
  git('-c', 'user.name=Alice', '-c', 'user.email=alice@example.org', 'commit', '-qm', '修复权限');
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
    const path = new URL(req.url).pathname;
    return new Response(Bun.file('dist' + (path === '/' ? '/index.html' : path)));
  } });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
  await page.route('**/*', r => r.request().url().startsWith(server.url.href) ? r.continue() : r.abort());
  await page.exposeFunction('gitInvoke', (cmd, params) => {
    switch (cmd) {
      case 'git_find_repos': return [folder];
      case 'git_is_repo': return true;
      case 'git_status': return { branch: 'main', changes };
      case 'git_log': case 'git_log_graph': return [];
      case 'git_run': calls.push(params.args); return git(...params.args);
      default: throw new Error(cmd);
    }
  });
  await page.addInitScript(installDesktop, { folder, files, launches: [{ path: files[0], isDirectory: false }] });
  await page.goto(server.url.href + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
  await page.locator('.tabs-container .tab.active').filter({ hasText: 'source.txt' }).waitFor();
  await page.waitForFunction(() => window.__sidex_editorGroupsService?.isReady);
}, 45000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
  rmSync(folder, { recursive: true, force: true });
});

test('SCM shows the actual pending count and removes it when the repository is clean', async () => {
  const badge = page.locator('.activitybar .codicon-source-control-view-icon + .badge .badge-content');
  await badge.filter({ hasText: /^2$/ }).waitFor({ state: 'attached', timeout: 5000 });
  expect(await badge.isVisible()).toBe(true);
  await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.view.scm'));
  await page.locator('.scm-view').filter({ hasText: 'app.ts' }).first().waitFor({ timeout: 3000 });
  expect(await badge.isVisible()).toBe(true);
  for (const count of [1, 0]) {
    changes = changes.slice(0, count);
    await page.evaluate(() => window.__sidex_commandService.executeCommand('git.refresh'));
    expect(await badge.isVisible()).toBe(count > 0);
    if (count) expect(await badge.innerText()).toBe(String(count));
  }
}, 12000);

test('hovering inline blame shows commit details and the changed files on demand', async () => {
  const editor = page.locator('.monaco-editor .view-lines .view-line').filter({ hasText: 'sample' }).first();
  await page.waitForFunction(() => [...document.querySelectorAll('.view-line span')].some(s =>
    (s.textContent + getComputedStyle(s, '::after').content).includes('修复权限')), null, { timeout: 5000 });
  expect(calls.some(args => args.includes('--numstat'))).toBe(false);
  const point = await editor.evaluate(node => {
    const text = [...node.querySelectorAll('span')].find(s => getComputedStyle(s, '::after').content.includes('Alice') ||
      (!s.children.length && s.textContent.includes('Alice')));
    const box = text.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  await page.mouse.move(point.x, point.y);
  const popup = page.locator('.monaco-hover:visible').filter({ hasText: 'Committed Files' }).first();
  await popup.waitFor({ timeout: 5500 });
  const text = await popup.innerText();
  for (const part of ['Alice', 'alice@example.org', '修复权限', git('rev-parse', 'HEAD').slice(0, 7), 'source.txt', '说明 文档.md']) {
    expect(text).toContain(part);
  }
}, 14000);

test('a late extension annotation takes precedence and edits clear stale blame', async () => {
  await page.keyboard.press('Escape');
  await page.mouse.move(10, 10);
  const nativeVisible = visible => page.waitForFunction(expected =>
    [...document.querySelectorAll('.view-line span')].some(s =>
      getComputedStyle(s, '::after').content.includes('修复权限')) === expected, visible, { timeout: 3500 });
  await page.evaluate(() => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    const column = editor.getModel().getLineMaxColumn(1);
    editor._codeEditorService.registerDecorationType('sidex-exthost', 'extension-blame', { after: { fontStyle: 'italic' } });
    editor.setDecorationsByType('sidex-exthost', 'extension-blame', [{
      range: { startLineNumber: 1, endLineNumber: 1, startColumn: column, endColumn: column },
      renderOptions: { after: { contentText: 'Extension history' } }
    }]);
  });
  await nativeVisible(false);
  await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.removeDecorationsByType('extension-blame'));
  await nativeVisible(true);
  await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel().setValue('edited'));
  await nativeVisible(false);
}, 13000);

test('saving an edit refreshes the SCM badge without a manual Git refresh', async () => {
  changes = [{ path: 'source.txt', staged: false, status: 'modified' }];
  await page.evaluate(async () => {
    window.__sidex_editorService.activeTextEditorControl.getModel().setValue('saved edit');
    await window.__sidex_commandService.executeCommand('workbench.action.files.save');
  });
  const badge = page.locator('.activitybar .codicon-source-control-view-icon + .badge .badge-content');
  await badge.filter({ hasText: /^1$/ }).waitFor({ state: 'visible', timeout: 2500 });
}, 6500);
