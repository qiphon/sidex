// Run against the packaged workbench after bun run build.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const folder = join(tmpdir(), 'sidex-format');
const file = join(folder, 'demo.ts');
const content = 'let x=1';
const providers = [
  { selector: 'typescript', extensionId: 'ts.preview', displayName: 'TypeScript 7', providerId: 11 },
  { selector: [{ scheme: 'file', pattern: '**/*.{ts,tsx}' }, { language: 'jsonc' }, { language: 'json' }],
    extensionId: 'oxc.oxc-vscode', displayName: 'Oxc', providerId: 17 }
];
const requests = [];
const formatLog = [];
let scopes;
let browser, server, page, formatterError;

beforeAll(async () => {
  const ready = Promise.withResolvers();
  server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request, server) {
      if (server.upgrade(request)) return;
      const path = new URL(request.url).pathname;
      return new Response(Bun.file('dist' + (path === '/' ? '/index.html' : path)));
    },
    websocket: {
      open(socket) {
        socket.send(JSON.stringify({ type: 'sidex:handshake', extensions: [], extensionCount: 2 }));
      },
      message(socket, message) {
        const { id, type, params } = JSON.parse(message);
        if (type === 'getExtensionState') {
          socket.send(JSON.stringify({ id, result: {
            commands: [], webviewViewProviders: [], customEditorProviders: [],
            providerCapabilities: { formatting: providers, rangeFormatting: providers }
          } }));
        } else if (type === 'setConfiguration') {
          scopes = params.scopes;
        } else if (type === 'documentOpened' && params.uri === URI.file(file).toString()) {
          ready.resolve();
        } else if (type === 'provideFormatting' || type === 'provideRangeFormatting') {
          requests.push({ type, ...params });
          const range = params.range ?? { start: { line: 0, character: 0 }, end: { line: 0, character: content.length } };
          if (formatterError) {
            socket.send(JSON.stringify({ id, error: formatterError }));
            return;
          }
          const newText = params.providerId === 17 ? 'let x = 1;' : 'let x = 1';
          socket.send(JSON.stringify({ id, result: [{ range, newText }] }));
        } else if (type === 'resetPanels') {
          socket.send(JSON.stringify({ id, result: true }));
        }
      }
    }
  });
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  page = await browser.newPage({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' });
  page.on('console', message => {
    if (message.text().includes('[SideX-Format]')) formatLog.push(message.text());
  });
  await page.route('**/*', route => route.request().url().startsWith(server.url.href) ? route.continue() : route.abort());
  await page.addInitScript(installDesktop, {
    folder, files: [file, '/data/User/settings.json', '/logs/format.log'], launches: [{ path: file, isDirectory: false }], content
  });
  await page.addInitScript(endpoint => {
    Object.defineProperty(navigator, 'platform', { value: 'Linux x86_64' });
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.localLogs = [];
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, opts) => {
      if (cmd === 'log_create_logger' && args.name === 'format') {
        window.formatLogger = args;
        return 'test-format';
      }
      if (cmd === 'log_write' && args.loggerId === 'test-format') {
        window.localLogs.push(args);
        return;
      }
      if (cmd === 'settings_get' && args.scope === 'user') {
        return { '[typescript]': { 'editor.defaultFormatter': 'oxc.oxc-vscode', 'oxc.fmt.configPath': 'config/local.jsonc' }, 'oxc.fmt.configPath': 'config/local.json',
          'editor.defaultFormatter': 'oxc.oxc-vscode', 'editor.formatOnSave': true, 'files.autoSave': 'off',
          'json.format.enable': true, 'oxc.fmt.disableNestedConfig': true };
      }
      if (cmd === 'oxfmt_format') {
        window.oxfmtRequest = args;
        return '{\n  // Keep this\n  "editor.formatOnSave": true\n}\n';
      }
      if (cmd === 'extension_platform_bootstrap') {
        return { runtime: { engine: 'bun' }, transport: { kind: 'websocket', endpoint }, extensions: [] };
      }
      return invoke(cmd, args, opts);
    };
  }, server.url.href.replace('http:', 'ws:'));
  await page.goto(server.url.href + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
  await page.locator('.tab.active').filter({ hasText: 'demo.ts' }).first().waitFor();
  await ready.promise;
}, 45000);

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

async function format(command, choice) {
  requests.length = 0;
  formatLog.length = 0;
  await page.evaluate(({ command, content }) => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    editor.setValue(content);
    editor.focus();
    if (command.includes('Selection')) editor.setSelection(editor.getModel().getFullModelRange());
    window.formatDone = window.__sidex_commandService.executeCommand(command);
  }, { command, content });
  if (choice) {
    await page.locator('.quick-input-widget .monaco-list-row').filter({ hasText: choice }).first().click({ timeout: 5000 });
  }
  await page.evaluate(() => window.formatDone);
  return page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue());
}

test('the installed Oxc provider receives the user config path for its workspace', () => {
  expect(scopes.find(scope => scope.folder === folder)?.settings['oxc.fmt.configPath']?.value).toBe('config/local.json');
});

test('Format Document With applies the one-off choice, including a non-default provider', async () => {
  expect(await format('editor.action.formatDocument.multiple', 'TypeScript 7')).toBe('let x = 1');
  expect(requests.map(r => r.providerId)).toEqual([11]);
  expect(formatLog.join('\n')).toContain('provider=ts.preview');
  expect(formatLog.join('\n')).not.toContain('local.json');
  expect(await format('editor.action.formatDocument.multiple', 'Oxc')).toBe('let x = 1;');
  expect(requests.map(r => r.providerId)).toEqual([17]);
}, 15000);

test('Format Selection uses the requested provider and sends a zero-based range', async () => {
  expect(await format('editor.action.formatSelection.multiple', 'Oxc')).toBe('let x = 1;');
  expect(requests).toHaveLength(1);
  expect(formatLog.join('\n')).toContain('provider=oxc.oxc-vscode');
  expect(formatLog.join('\n')).toContain('source=extension-setting');
  expect(formatLog.join('\n')).toContain('config/local.json');
  expect(formatLog.join('\n')).toContain('kind=selection');
  expect(formatLog.join('\n')).toContain('result=applied');
  expect(requests[0]).toMatchObject({ type: 'provideRangeFormatting', providerId: 17,
    text: content, scopedSettings: { 'oxc.fmt.configPath': 'config/local.jsonc', 'oxc.fmt.disableNestedConfig': true },
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: content.length } } });
}, 10000);

test('a formatting failure is visible and keeps the buffer unchanged', async () => {
  formatterError = 'Formatting service offline';
  try {
    expect(await format('editor.action.formatDocument.multiple', 'Oxc')).toBe(content);
    expect(formatLog.join('\n')).toContain('result=failed');
    expect(formatLog.join('\n')).not.toContain('result=unchanged');
    await page.getByText(/Formatting service offline/).first().waitFor({ timeout: 3000 });
  } finally {
    formatterError = undefined;
  }
}, 10000);

test('Format Document honors the language default without reopening the picker', async () => {
  expect(await format('editor.action.formatDocument')).toBe('let x = 1;');
  expect(requests.map(r => r.providerId)).toEqual([17]);
}, 8000);

test('the Linux format shortcut reaches the default formatter when editing text', async () => {
  requests.length = 0;
  formatLog.length = 0;
  await page.evaluate(text => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    editor.setValue(text);
    editor.focus();
  }, content);
  await page.keyboard.press('Control+Shift+i');
  await page.waitForFunction(() => window.__sidex_editorService.activeTextEditorControl.getValue() === 'let x = 1;', null, { timeout: 4500 });
  expect(requests.map(r => r.providerId)).toEqual([17]);
}, 8000);

test('provider commands return edits without applying them and persist an independent result for each request', async () => {
  const result = await page.evaluate(async text => {
    const model = window.__sidex_editorService.activeTextEditorControl.getModel();
    model.setValue(text);
    const result = await Promise.all([0, 1].map(() => window.__sidex_commandService.executeCommand('_executeFormatDocumentProvider', model.uri)));
    return { count: result.filter(edits => edits?.length).length, text: model.getValue() };
  }, content);
  expect(result).toEqual({ count: 2, text: content });
  await page.waitForFunction(() => window.localLogs.filter(e => e.message.includes('result=provided')).length === 2, null, { timeout: 3000 });
  const { logs, logger } = await page.evaluate(() => ({ logs: window.localLogs, logger: window.formatLogger }));
  expect(logger).toMatchObject({ filepath: '/logs/format.log', rotating: true });
  expect(logs.some(e => e.level === 2 && e.message.includes('result=applied') && e.message.includes('requestedConfigPath="config/local.jsonc"'))).toBe(true);
  expect(logs.some(e => e.level === 4 && e.message.includes('result=failed'))).toBe(true);
  expect(JSON.stringify(logs)).not.toContain(content);
  expect(JSON.stringify(logs)).not.toContain('Formatting service offline');
}, 10000);

test('open log command opens the same file used by the local writer', async () => {
  await page.evaluate(() => window.__sidex_commandService.executeCommand('sidex.format.openLog'));
  await page.locator('.tab.active').filter({ hasText: 'format.log' }).first().waitFor({ timeout: 4000 });
  expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel().uri.fsPath)).toBe('/logs/format.log');
}, 10000);

test('user settings use the profile path and stay out of the external Oxc host', async () => {
  requests.length = 0;
  formatLog.length = 0;
  const value = '{\n// Keep this\n         "editor.formatOnSave":true,\n}';
  const state = await page.evaluate(async value => {
    await window.__sidex_commandService.executeCommand('workbench.action.openSettingsJson');
    const editor = window.__sidex_editorService.activeTextEditorControl;
    editor.getModel().setValue(value);
    editor.focus();
    await window.__sidex_commandService.executeCommand('editor.action.formatDocument');
    return { uri: editor.getModel().uri.toString(), text: editor.getValue(), request: window.oxfmtRequest };
  }, value);
  expect(state.uri).toBe('vscode-userdata:/User/settings.json');
  expect(requests).toHaveLength(0);
  expect(state.request).toMatchObject({ root: '/data/User', file: '/data/User/settings.json', text: value,
    configPath: 'config/local.json', disableNestedConfig: true });
  expect(state.text).toBe('{\n  // Keep this\n  "editor.formatOnSave": true\n}\n');
}, 15000);
