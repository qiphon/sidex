// Run against the built workbench. Keep the translation service pending until the editor is usable.
import { test, expect } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

test('the built entry preloads both workbench entrypoints without evaluating them before localization', async () => {
  const html = await Bun.file('dist/index.html').text();
  const hints = [...html.matchAll(/<link [^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)].map(match => match[1]);
  for (const name of ['workbench.common.main', 'workbench.web.main']) {
    const paths = hints.filter(path => path.startsWith('/assets/' + name + '-'));
    expect(paths).toHaveLength(1);
    expect(await Bun.file('dist' + paths[0]).exists()).toBeTrue();
    expect(html).not.toContain('src="' + paths[0] + '"');
  }
});

test('a missing language pack and unresponsive gallery allow CLI launch, restore and typing', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    return new Response(Bun.file('dist' + (path === '/' ? '/index.html' : path)));
  } });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  const release = Promise.withResolvers();
  try {
    const page = await browser.newPage();
    await page.route('**/*', async route => {
      const url = route.request().url();
      if (url.startsWith(server.url.href)) return route.continue();
      if (url.includes('/vsextensions/') || url.startsWith('https://open-vsx.org/api/')) await release.promise;
      await route.abort();
    });
    const folder = '/project', file = folder + '/notes.txt';
    const fixture = { folder, files: [file], launches: [folder, file].map(path => ({ path, isDirectory: path === folder, add: false })) };
    await page.addInitScript({ content: '(' + installDesktop.toString() + ')(' + JSON.stringify(fixture) + ');' + `
      localStorage.setItem('vscode.nls.locale', 'zh-cn');
      localStorage.setItem('vscode.nls.languagePackExtensionId', 'MS-CEINTL.vscode-language-pack-zh-hans');
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.events = [];
      window.__TAURI_INTERNALS__.invoke = (command, args, options) => {
        if (command === 'startup_report') window.events.push(args.service + '/' + args.state);
        if (command === 'take_cli_launch') window.events.push(command);
        return invoke(command, args, options);
      };
    ` });
    await page.goto(server.url.href, { waitUntil: 'domcontentloaded' });
    await page.locator('.monaco-editor .view-lines').filter({ hasText: 'sample' }).first().waitFor({ timeout: 15000 });
    await page.keyboard.type('z');
    await page.locator('.monaco-editor .view-lines').filter({ hasText: 'zsample' }).first().waitFor({ timeout: 3000 });
    const events = await page.evaluate(() => window.events);
    expect(events.indexOf('take_cli_launch')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('take_cli_launch')).toBeLessThan(events.indexOf('workbench-modules/ready'));
    for (const event of ['frontend-entry/ready', 'workbench-restored/ready', 'first-text-editor/ready']) {
      expect(events.filter(e => e === event)).toHaveLength(1);
    }
  } finally {
    release.resolve();
    await browser.close();
    server.stop(true);
  }
}, 35000);

test('the terminal engine stays in its own lazy chunk and packaged worker entries remain available', async () => {
  const engines = await Array.fromAsync(new Bun.Glob('xterm-*.js').scan('dist/assets'));
  expect(engines.length).toBeGreaterThan(0);
  const html = await Bun.file('dist/index.html').text();
  for (const engine of engines) expect(html).not.toContain(engine);
  for (const worker of ['outputLinkComputerMain', 'editorWorker', 'textMateWorker', 'extensionHostWorker']) {
    expect(await Bun.file('dist/assets/' + worker + '.js').exists()).toBeTrue();
  }
});
