// Run against the packaged workbench after bun run build.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const folder = join(tmpdir(), 'sidex-brackets');
const files = [join(folder, 'example.ts')];
const content = [
  'function example(value: number) {',
  '    if (value) {',
  '        const values = [',
  '            value,',
  '        ];',
  '        return values;',
  '    }',
  '    return [];',
  '}',
  ''
].join('\n');
let browser, page, server;

beforeAll(async () => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    return new Response(Bun.file('dist' + (path === '/' ? '/index.html' : path)));
  } });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  page = await browser.newPage({ viewport: { width: 1440, height: 850 } });
  await page.route('**/*', r => r.request().url().startsWith(server.url.href) ? r.continue() : r.abort());
  await page.addInitScript(installDesktop, { folder, files, content, launches: [{ path: files[0], isDirectory: false }] });
  await page.goto(server.url.href + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
  await page.locator('.tabs-container .tab.active').filter({ hasText: 'example.ts' }).waitFor();
  await page.waitForFunction(() => window.__sidex_editorService?.activeTextEditorControl?.getModel()?.getLanguageId() === 'typescript');
}, 45000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

async function cursor(lineNumber, column) {
  await page.evaluate(position => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    editor.focus();
    editor.setPosition(position);
  }, { lineNumber, column });
}

test('TypeScript uses matching colors per level and only the enclosing bracket guide follows the cursor', async () => {
  await cursor(4, 14);
  const options = await page.evaluate(() => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    return [editor.getModel().getOptions().bracketPairColorizationOptions.enabled, editor.getRawOptions().guides.bracketPairs];
  });
  expect(options).toEqual([true, 'active']);
  await page.locator('.view-line .bracket-highlighting-2').first().waitFor({ timeout: 5000 });
  const colors = await page.evaluate(() => [0, 1, 2].map(level =>
    [...document.querySelectorAll('.view-line .bracket-highlighting-' + level)]
      .filter(span => /[{}\[\]]/.test(span.textContent))
      .map(span => getComputedStyle(span).color)));
  for (const level of colors) {
    expect(level.length).toBeGreaterThanOrEqual(2);
    expect(new Set(level).size).toBe(1);
  }
  expect(new Set(colors.map(level => level[0])).size).toBe(3);
  for (const [line, column, level] of [[4, 14, 2], [6, 12, 1], [8, 8, 0]]) {
    await cursor(line, column);
    await page.locator('.bracket-indent-guide.indent-active.lvl-' + level).first().waitFor({ timeout: 3000 });
    expect(await page.locator('.bracket-indent-guide:not(.lvl-' + level + ')').count()).toBe(0);
  }
}, 18000);

test('typing pairs, skipping a closer, deleting a pair, and surrounding a selection use the language rules', async () => {
  await cursor(10, 1);
  const lastLine = () => page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel().getLineContent(10));
  await page.keyboard.type('([{');
  expect(await lastLine()).toBe('([{}])');
  await page.keyboard.press('Backspace');
  expect(await lastLine()).toBe('([])');
  await page.keyboard.type('])');
  expect(await lastLine()).toBe('([])');
  await page.keyboard.type('x');
  expect(await lastLine()).toBe('([])x');
  await page.keyboard.press('Shift+ArrowLeft');
  await page.keyboard.type('(');
  expect(await lastLine()).toBe('([])(x)');
});

test('Enter splits a new brace pair and TypeScript avoids pairing single quotes in comments', async () => {
  const value = () => page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue());
  await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel().setValue('if (ok) '));
  await cursor(1, 9);
  await page.keyboard.type('{');
  await page.keyboard.press('Enter');
  expect(await value()).toMatch(/^if \(ok\) \{\n[ \t]+\n\}$/);
  await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel().setValue('// note '));
  await cursor(1, 9);
  await page.keyboard.type("'");
  expect(await value()).toBe("// note '");
});

test('explicit editor overrides still disable pairing and bracket guides', async () => {
  await page.evaluate(() => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    editor.updateOptions({ autoClosingBrackets: 'never', guides: { bracketPairs: false } });
    editor.getModel().setValue('function f() {\n    \n}');
  });
  await cursor(2, 5);
  await page.keyboard.type('(');
  expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel().getLineContent(2))).toBe('    (');
  await page.locator('.bracket-indent-guide').first().waitFor({ state: 'detached', timeout: 2500 });
});
