// Run against the built workbench. Keep the translation service pending until the editor is usable.
import { test, expect } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

async function expectPreloaded(names) {
  const html = await Bun.file('dist/index.html').text();
  const hints = [...html.matchAll(/<link [^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)].map(match => match[1]);
  for (const name of names) {
    const paths = hints.filter(path => path.startsWith('/assets/' + name + '-'));
    expect(paths).toHaveLength(1);
    expect(await Bun.file('dist' + paths[0]).exists()).toBeTrue();
    expect(html).not.toContain('src="' + paths[0] + '"');
  }
}

test('the built entry preloads both workbench entrypoints without evaluating them before localization', async () => {
  await expectPreloaded(['workbench.common.main', 'workbench.web.main']);
});

test('the desktop preloads split registrations and the creation path, without executing them as scripts', async () => {
  await expectPreloaded(['workbench.core.main', 'workbench.views.main', 'shellCommand.contribution', 'web.main', 'web.factory', 'sidexServices']);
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
      window.iconWrites = 0;
      new MutationObserver(records => {
        for (const { target } of records) {
          if (target.id === 'codiconStyles-fallback') window.iconWrites++;
        }
      }).observe(document, { childList: true, subtree: true });
      requestAnimationFrame(function checkIcons() {
        const icon = document.querySelector('.activitybar .codicon-search-view-icon');
        if (!icon) { requestAnimationFrame(checkIcons); return; }
        window.firstSearchIcon = getComputedStyle(icon, '::before').content;
      });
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
    const marks = await page.evaluate(() => performance.getEntriesByType('mark').map(mark => mark.name));
    const stages = ['code/didLayoutWorkbench', 'code/willRestoreEditors', 'code/didRestoreEditors'];
    expect(marks.filter(name => stages.includes(name))).toEqual(stages);
    // The CLI file can start resolving while the sidebar is still queued.
    expect(marks.indexOf('code/willSetInputToTextFileEditor')).toBeGreaterThan(0);
    expect(marks.indexOf('code/willSetInputToTextFileEditor')).toBeLessThan(marks.indexOf('code/willRestoreViewlet'));
    const icons = await page.evaluate(() => ({
      first: window.firstSearchIcon, writes: window.iconWrites,
      sheets: [...document.querySelectorAll('style[id^="codiconStyles"]')].map(style => style.id)
    }));
    expect(icons.first).toBeTruthy();
    expect(icons.first).not.toBe('none');
    expect(icons.writes).toBeLessThanOrEqual(1);
    expect(icons.sheets).toEqual(['codiconStyles']);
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

test('localization stays independent of the editor and worker bundles', async () => {
  const runtime = Bun.file('dist/assets/nls.js');
  expect(runtime.size).toBeLessThan(32 * 1024);
  const js = await runtime.text();
  expect(js).not.toContain('sidex_tfidf_wasm');
  expect(js).not.toContain('document.createElement(');
});

test('the production HTML hints at critical workbench styles without applying them out of order', async () => {
  const html = await Bun.file('dist/index.html').text();
  const styles = [...html.matchAll(/<link [^>]*rel="preload"[^>]*as="style"[^>]*href="([^"]+\.css)"/g)].map(match => match[1]);
  expect(styles.some(style => style.startsWith('/assets/workbench.common'))).toBeTrue();
  expect(new Set(styles).size).toBe(styles.length);
  for (const style of styles) {
    expect(await Bun.file('dist' + style).exists()).toBeTrue();
  }
});

test('editor and TextMate workers boot and answer the workbench handshake without the DOM', async () => {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    return path === '/' ? new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } })
      : new Response(Bun.file('dist' + path));
  } });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage();
    await page.goto(server.url.href);
    for (const name of ['editorWorker', 'textMateWorker']) {
      const reply = await page.evaluate(name => new Promise((resolve, reject) => {
        const worker = new Worker('/assets/' + name + '.js', { type: 'module' });
        worker.onerror = event => reject(new Error(name + ': ' + event.message));
        worker.onmessage = event => {
          if (event.data.seq === 'init' && !event.data.err && name === 'textMateWorker') {
            worker.postMessage({ type: 0, vsWorker: 1, req: 'grammar', channel: 'default', method: '$init',
              args: [{ grammarDefinitions: [], onigurumaWASMUri: new URL('/onig.wasm', location.href).href }] });
            return;
          }
          if (!['init', 'grammar'].includes(event.data.seq)) return;
          resolve(event.data);
          worker.terminate();
        };
        worker.postMessage(null); // bootstrapWebWorker installs the handler on first contact
        worker.postMessage({ type: 0, vsWorker: 1, req: 'init', channel: 'default', method: '$initialize', args: [1] });
      }), name);
      expect(reply).toMatchObject({ seq: name === 'textMateWorker' ? 'grammar' : 'init', vsWorker: 1, type: 1 });
      expect(reply.err).toBeUndefined();
    }
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 20000);

test('early resource hints stay bounded, unique and exclude the optional TypeScript compiler', async () => {
  const html = await Bun.file('dist/index.html').text();
  const hints = [...html.matchAll(/<link [^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)].map(match => match[1]);
  expect(new Set(hints).size).toBe(hints.length);
  expect(hints.length).toBeLessThan(25);
  const compiler = await Array.fromAsync(new Bun.Glob('typescript-*.js').scan('dist/assets'));
  expect(compiler.length).toBeGreaterThan(0);
  for (const name of compiler) expect(hints).not.toContain('/assets/' + name);
});

test('built-in metadata is ready for the workbench without runtime re-serialization', async () => {
  const html = await Bun.file('dist/index.html').text();
  expect(html).toContain('defer src="/builtin-extensions.js"');
  const script = await Bun.file('dist/builtin-extensions.js').text();
  const descriptors = await Bun.file('dist/extensions-meta.json').json();
  const settings = {};
  const meta = { setAttribute: (key, value) => { settings[key] = value; } };
  const head = [];
  new Function('document', 'JSON', script)({ createElement: () => meta, head: { appendChild: item => head.push(item) } }, {});
  expect(head).toEqual([meta]);
  expect(meta.id).toEqual('vscode-workbench-builtin-extensions');
  expect(JSON.parse(settings['data-settings'])).toEqual(descriptors);
});

test('the extension worker owns its lifecycle service, isolated from the workbench', async () => {
  const html = await Bun.file('dist/index.html').text();
  const scripts = [...html.matchAll(/<link [^>]*rel="modulepreload"[^>]*href="([^"]+)"/g)].map(match => match[1]);
  for (const script of scripts) {
    const js = await Bun.file('dist' + script).text();
    expect(js.includes('IExtHostInitDataService')).toBeFalse();
  }
});
