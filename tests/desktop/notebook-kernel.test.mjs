import { test, expect } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

test('desktop IPYNB uses the selected extension kernel and saves edits with output', async () => {
  const requests = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      const path = new URL(req.url).pathname;
      return new Response(Bun.file('dist' + (path === '/' ? '/index.html' : path)));
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: 'sidex:handshake', extensions: [], extensionCount: 1 }));
      },
      message(ws, msg) {
        const { id, type, params } = JSON.parse(msg);
        let result;
        if (type === 'getExtensionState')
          result = { commands: [], webviewViewProviders: [], customEditorProviders: [], workbenchProviders: [] };
        if (type === 'workbenchProvider') {
          requests.push(params);
          if (params.op === 'kernels') result = [{ key: 'kernel:1', label: 'Example' }];
          if (params.op === 'sessions') result = [];
          if (params.op === 'run')
            result = { success: true, order: 3, outputs: [[{ mime: 'text/plain', value: 'example result' }]] };
        }
        if (id != null) ws.send(JSON.stringify({ id, result }));
      }
    }
  });
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined
  });
  try {
    const page = await browser.newPage();
    const file = '/example/main.ipynb';
    await page.route('**/*', r => (r.request().url().startsWith(server.url.href) ? r.continue() : r.abort()));
    const content = JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { keep: true },
      cells: [{ cell_type: 'code', source: ['print(1)'], metadata: {}, outputs: [], execution_count: null }]
    });
    await page.addInitScript(installDesktop, {
      folder: '/example',
      files: [file],
      launches: [{ path: file, isDirectory: false }],
      content
    });
    await page.addInitScript(
      endpoint => {
        const call = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = (cmd, args, opts) =>
          cmd === 'extension_platform_bootstrap'
            ? { runtime: { engine: 'bun' }, transport: { kind: 'websocket', endpoint }, extensions: [] }
            : call(cmd, args, opts);
        window.saveTestFile = data => {
          window.lastSaved = new TextDecoder().decode(new Uint8Array(data));
        };
      },
      server.url.href.replace('http', 'ws')
    );
    await page.goto(server.url.href, { waitUntil: 'domcontentloaded' });
    page.setDefaultTimeout(7500);
    await page.locator('.sidex-notebook textarea').fill('print(2)');
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const list = await page
        .evaluate(() => window.__sidex_commandService.executeCommand('_sidex.kernel', { op: 'kernels' }))
        .catch(() => []);
      if (list?.length) break;
      await Bun.sleep(80);
    }
    expect(requests.some(r => r.op === 'kernels')).toBe(true);
    await page
      .evaluate(() => window.__sidex_commandService.executeCommand('_sidex.kernel', { op: 'sessions', key: 'auth:1' }))
      .catch(() => {});
    expect(requests.some(r => r.op === 'sessions')).toBe(false);
    await page.locator('.sidex-notebook .cell-run').first().click();
    await page.locator('.sidex-notebook pre').filter({ hasText: 'example result' }).waitFor();
    expect(requests.find(x => x.op === 'run').cells[0].value).toBe('print(2)');
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.files.save'));
    await page.waitForFunction(() => window.lastSaved);
    const saved = JSON.parse(await page.evaluate(() => window.lastSaved));
    expect(saved.metadata.keep).toBe(true);
    expect(saved.cells[0].execution_count).toBe(3);
    expect(saved.cells[0].outputs[0].data['text/plain']).toBe('example result');
  } finally {
    await browser.close();
    server.stop(true);
  }
}, 30000);
