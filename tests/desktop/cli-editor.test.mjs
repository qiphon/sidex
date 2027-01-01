// Run against the built workbench. Only Tauri's invocation boundary is replaced.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

const folder = '/project';
const paths = ['left.ts', 'right.ts', 'base.ts', 'result.ts'].map(name => folder + '/' + name);

async function withCli(request, check) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
    const origin = 'https://tauri.localhost/';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      return route.fulfill({ path: 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname) }).catch(() => route.abort());
    });
    const fixture = { folder, files: paths, content: 'original\n', launches: [{ path: paths[0], isDirectory: false, ...request }] };
    await page.addInitScript({ content: `(${installDesktop})(${JSON.stringify(fixture)});
      window.receipts = []; window.saves = [];
      window.saveTestFile = bytes => window.saves.push(new TextDecoder().decode(Uint8Array.from(bytes)));
      const native = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (command, args, opts) => {
        if (command === 'finish_cli_wait') { window.receipts.push(args); return Promise.resolve(); }
        return native(command, args, opts);
      };` });
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__sidex_editorService?.activeEditor, null, { timeout: 15000 });
    await check(page);
  } finally { await browser.close(); }
}

test('CLI diff waits for the diff tab itself, even with unrelated tabs open', async () => {
  await withCli({ mode: 'diff', paths: paths.slice(0, 2), waitId: 'review' }, async page => {
    await page.waitForFunction(() => window.__sidex_editorService.activeEditor?.modified);
    const sides = await page.evaluate(() => {
      const diff = window.__sidex_editorService.activeEditor;
      return [diff.original.resource.path, diff.modified.resource.path];
    });
    expect(sides).toEqual(paths.slice(0, 2));
    await page.evaluate(async () => {
      await window.__sidex_commandService.executeCommand('workbench.action.files.newUntitledFile');
      await window.__sidex_commandService.executeCommand('workbench.action.closeActiveEditor');
    });
    expect(await page.evaluate(() => window.receipts)).toEqual([]);
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.closeActiveEditor'));
    await page.waitForFunction(() => window.receipts.length === 1, null, { timeout: 4000 });
    expect(await page.evaluate(() => window.receipts)).toEqual([{ waitId: 'review', success: true }]);
  });
}, 40000);

test('CLI merge displays an editable three-way draft with conflict actions and saves only the result', async () => {
  const mergeDraft = '<<<<<<< Current\nours\n||||||| Base\nbase\n=======\ntheirs\n>>>>>>> Incoming\n';
  await withCli({ mode: 'merge', paths, mergeDraft, waitId: 'merge' }, async page => {
    await page.getByText('Accept Incoming Change', { exact: true }).first().waitFor({ timeout: 10000 });
    expect(await page.evaluate(() => window.__sidex_editorService.activeEditor.resource.path)).toBe(paths[3]);
    expect(await page.evaluate(() => window.saves)).toEqual([]);
    await page.getByText('Accept Incoming Change', { exact: true }).first().click();
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.files.save'));
    expect(await page.evaluate(() => window.saves)).toEqual(['theirs\n']);
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.closeActiveEditor'));
    await page.waitForFunction(() => window.receipts.length === 1, null, { timeout: 4000 });
    expect(await page.evaluate(() => window.receipts)).toEqual([{ waitId: 'merge', success: true }]);
  });
}, 40000);

test('CLI merge --wait rejects a reverted draft even when the previous file has no conflict markers', async () => {
  await withCli({ mode: 'merge', paths, mergeDraft: 'combined\n', waitId: 'discard' }, async page => {
    await page.waitForFunction(() => window.__sidex_editorService.activeEditor?.isDirty(), null, { timeout: 5000 });
    await page.evaluate(async () => {
      const editors = window.__sidex_editorService;
      await editors.activeEditor.revert(editors.activeEditorPane.group.id);
      await window.__sidex_commandService.executeCommand('workbench.action.closeActiveEditor');
    });
    await page.waitForFunction(() => window.receipts.length === 1, null, { timeout: 4000 });
    expect(await page.evaluate(() => window.receipts)).toEqual([{ waitId: 'discard', success: false }]);
  });
}, 40000);
