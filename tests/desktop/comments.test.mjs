// Exercise the packaged workbench's keybinding resolver with the JS extension host still starting.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const folder = join(tmpdir(), 'sidex-comments');
let browser, server;

beforeAll(async () => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    return new Response(Bun.file('dist' + (path === '/' ? '/index.html' : path)));
  } });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
}, 30000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

for (const [name, shortcut, content, cases] of [
  ['example.ts', 'Meta+Slash', 'if (ok) {\n  run();\n  save();\n}', [
    [2, 2, '  // run();'],
    [2, 3, '  // run();\n  // save();']
  ]],
  ['example.vue', 'Meta+Slash', '<template>\n  <div>Hello</div>\n</template>\n<script setup lang="ts">\nconst id = ref(1);\n</script>', [
    [2, 2, '  <!-- <div>Hello</div> -->'],
    [5, 5, '// const id = ref(1);']
  ]],
  ['example.py', 'Control+Slash', 'if ready:\n    run()\n', [
    [2, 2, '    # run()']
  ]]
]) {
  test(shortcut + ' toggles comments in ' + name, async () => {
    const mac = shortcut.startsWith('Meta');
    const page = await browser.newPage({
      userAgent: mac ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'
        : 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
    });
    try {
      await page.addInitScript(platform => Object.defineProperty(navigator, 'platform', { value: platform }), mac ? 'MacIntel' : 'Linux x86_64');
      await page.route('**/*', r => r.request().url().startsWith(server.url.href) ? r.continue() : r.abort());
      const path = join(folder, name);
      await page.addInitScript(installDesktop, { folder, files: [path], content, launches: [{ path, isDirectory: false }] });
      await page.goto(server.url.href + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
      // Bracket colorization confirms the language configuration was loaded.
      await page.locator('.view-line .bracket-highlighting-0').first().waitFor({ timeout: 15000 });
      const value = () => page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue());
      for (const [start, end, commented] of cases) {
        await page.evaluate(([start, end]) => {
          const editor = window.__sidex_editorService.activeTextEditorControl;
          editor.focus();
          editor.setSelection({ startLineNumber: start, startColumn: 3, endLineNumber: end,
            endColumn: start === end ? 3 : editor.getModel().getLineMaxColumn(end) });
        }, [start, end]);
        const expected = content.split('\n');
        expected.splice(start - 1, end - start + 1, commented);
        await page.keyboard.press(shortcut);
        expect(await value()).toBe(expected.join('\n'));
        await page.keyboard.press(shortcut);
        expect(await value()).toBe(content);
      }
    } finally { await page.close(); }
  }, 30000);
}
