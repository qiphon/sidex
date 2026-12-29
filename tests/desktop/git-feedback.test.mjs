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
const content = 'sample\n\nlast line\n';
const git = (...args) => execFileSync('git', args, { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
let browser, page, server;
let changes = [{ path: 'notes.txt', staged: false, status: 'untracked' }, { path: 'app.ts', staged: true, status: 'added' }];
const calls = [];

beforeAll(async () => {
  git('init', '-q', '-b', 'main');
  writeFileSync(files[0], content);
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
  await page.addInitScript(installDesktop, { folder, files, content, launches: [{ path: files[0], isDirectory: false }] });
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
  expect(await popup.locator('h3').filter({ hasText: '修复权限' }).count()).toBe(1);
  for (const part of ['Alice', 'alice@example.org', '修复权限', git('rev-parse', 'HEAD').slice(0, 7), 'source.txt', '说明 文档.md']) {
    expect(text).toContain(part);
  }
}, 14000);

async function messageBox(match) {
  const handle = await page.waitForFunction(text => {
    const message = [...document.querySelectorAll('.view-line span')].find(node =>
      getComputedStyle(node, '::after').content.includes(text));
    if (!message) return;
    const { x, y, width, height } = message.getBoundingClientRect();
    return { x, y: y + height / 2, width };
  }, match, { timeout: 3500 });
  return handle.jsonValue();
}

async function leaveMessage() {
  await page.keyboard.press('Escape');
  await page.mouse.move(10, 10);
  await page.locator('.monaco-hover:visible').first().waitFor({ state: 'hidden', timeout: 1500 });
}

test('hovering the subject on a blank line works without activating the empty space after it', async () => {
  await leaveMessage();
  await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.setPosition({ lineNumber: 2, column: 1 }));
  try {
    const box = await messageBox('修复权限');
    await page.mouse.move(box.x + box.width + 45, box.y);
    await page.waitForTimeout(600);
    expect(await page.locator('.monaco-hover:visible').count()).toBe(0);
    await page.mouse.move(box.x + box.width - 8, box.y);
    await page.locator('.monaco-hover:visible').filter({ hasText: '说明 文档.md' }).first().waitFor({ timeout: 3500 });
  } finally {
    await leaveMessage();
    await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.setPosition({ lineNumber: 1, column: 1 }));
    await messageBox('修复权限');
  }
}, 16000);

async function showExtensionMessage(mode) {
  await leaveMessage();
  await page.evaluate(({ mode, hash }) => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    const hover = editor.getContribution('editor.contrib.contentHover')._getOrCreateContentWidget();
    const languages = hover._participants.find(p => p._languageFeaturesService)._languageFeaturesService;
    const column = editor.getModel().getLineMaxColumn(1);
    const range = { startLineNumber: 1, startColumn: column, endLineNumber: 1, endColumn: column };
    editor._codeEditorService.registerDecorationType('sidex-exthost', 'test-githd', { after: { fontStyle: 'italic' } });
    editor.setDecorationsByType('sidex-exthost', 'test-githd', [{
      range: { startLineNumber: 1, startColumn: Number.MAX_SAFE_INTEGER, endLineNumber: 1, endColumn: Number.MAX_SAFE_INTEGER },
      renderOptions: { after: { contentText: '\u00a0\u00a0\u00a0\u00a0Alice [11 months ago]\u00a0•\u00a0修复权限' } }
    }]);
    window.extensionHover = languages.hoverProvider.register({ scheme: 'file' }, {
      provideHover: () => {
        if (mode === 'busy') return new Promise(() => {});
        // GitHD registers its statistics provider before the commit provider.
        const header = { value: '[' + hash.slice(0, 9) + '](command:githd.openCommit) Alice, file history', isTrusted: { enabledCommands: ['githd.openCommit'] } };
        if (mode === 'complete') {
          header.value += ' (history: [*file*](command:githd.viewFileHistory) || [*line*](command:githd.viewLineHistory))';
          header.isTrusted.enabledCommands.push('githd.viewFileHistory', 'githd.viewLineHistory');
        }
        return { range, contents: mode === 'partial' ? [header] : [{ value: 'Committed Files\n\nextension-stats' }, header] };
      }
    });
  }, { mode, hash: git('rev-parse', 'HEAD') });
  return messageBox('11 months ago');
}

async function removeExtensionMessage() {
  await leaveMessage();
  await page.evaluate(() => {
    window.extensionHover.dispose();
    window.__sidex_editorService.activeTextEditorControl.removeDecorationsByType('test-githd');
  });
  await messageBox('修复权限');
}

test('GitHD can own the inline message without supplying a hover', async () => {
  const box = await showExtensionMessage('busy');
  try {
    expect(await page.locator('.view-line [class*="ced-sidex-git-line-history-"]').count()).toBe(0);
    for (const offset of [box.width - 8, 42]) {
      await page.mouse.move(box.x + offset, box.y);
      const popup = page.locator('.monaco-hover:visible').filter({ hasText: 'Committed Files' }).first();
      await popup.waitFor({ timeout: 3500 });
      const text = await popup.innerText();
      expect(text.match(/Committed Files/g)).toHaveLength(1);
      for (const part of ['Alice', 'alice@example.org', '修复权限', git('rev-parse', 'HEAD').slice(0, 7), '说明 文档.md']) {
        expect(text).toContain(part);
      }
      await leaveMessage();
    }
  } finally {
    await removeExtensionMessage();
  }
}, 15000);

for (const mode of ['working', 'partial', 'complete']) {
  test('GitHD ' + mode + ' hover keeps the link above a single file list', async () => {
    const box = await showExtensionMessage(mode);
    try {
      await page.mouse.move(box.x + box.width - 10, box.y);
      const popup = page.locator('.monaco-hover:visible').filter({ hasText: 'file history' }).first();
      await popup.waitFor({ timeout: 3500 });
      const text = await popup.innerText();
      expect(text.match(/Committed Files/g)).toHaveLength(1);
      expect(text.indexOf('file history')).toBeLessThan(text.indexOf('Committed Files'));
      expect(text).toContain(mode === 'partial' ? '说明 文档.md' : 'extension-stats');
      expect(await popup.locator('a').first().innerText()).toBe(git('rev-parse', 'HEAD').slice(0, 9));
      for (const kind of ['file', 'line']) {
        const link = popup.getByRole('link', { name: kind, exact: true });
        expect(await link.count()).toBe(1);
        const prefix = mode === 'complete' ? 'command:githd.' : 'command:sidex.git.';
        expect(await link.getAttribute('data-href')).toStartWith(prefix);
      }
    } finally {
      await removeExtensionMessage();
    }
  }, 12000);
}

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
  const box = await messageBox('Extension history');
  await page.mouse.move(box.x + box.width / 2, box.y);
  await page.waitForTimeout(600);
  expect(await page.locator('.monaco-hover:visible').filter({ hasText: 'Committed Files' }).count()).toBe(0);
  await leaveMessage();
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

test('after a project reload file and line links open the matching history before GitHD starts', async () => {
  for (const kind of ['file', 'line']) {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('.tab.active').filter({ hasText: 'source.txt' }).first().waitFor();
    await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.setPosition({ lineNumber: 3, column: 1 }));
    await leaveMessage();
    const box = await messageBox('修复权限');
    await page.mouse.move(box.x + box.width / 2, box.y);
    const popup = page.locator('.monaco-hover:visible').filter({ hasText: 'Committed Files' }).first();
    await popup.waitFor({ timeout: 4000 });
    expect(await popup.innerText()).toContain('(history: file || line)');
    const before = calls.length;
    await popup.getByRole('link', { name: kind, exact: true }).click({ timeout: 3500 });
    await page.waitForFunction(() => window.__sidex_editorService.activeTextEditorControl?.getModel()?.uri.scheme === 'sidex-git-history',
      null, { timeout: 5000 });
    const history = await page.evaluate(() => {
      const editor = window.__sidex_editorService.activeTextEditorControl;
      return { text: editor.getModel().getValue(), readOnly: editor.getRawOptions().readOnly };
    });
    expect(history.readOnly).toBe(true);
    expect(history.text).toContain('修复权限');
    const log = calls.slice(before).find(args => args[0] === 'log');
    if (kind === 'file') {
      expect(log).toContain('--follow');
      expect(log.at(-1)).toBe(':(literal)source.txt');
    } else {
      expect(log).toContain('3,3:source.txt');
      expect(history.text).toContain('+last line');
      expect(history.text).not.toContain('+sample');
    }
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.closeActiveEditor'));
  }
}, 70000);
