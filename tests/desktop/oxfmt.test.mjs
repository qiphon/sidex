// Keep the JS extension host pending. Formatting must work without a marketplace extension.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URI } from '../../src/vs/base/common/uri.ts';
import { installDesktop } from './workbench.mjs';

const folder = join(tmpdir(), 'sidex-oxfmt');
const path = join(folder, 'sample.ts');
const origin = 'https://tauri.localhost/';
const text = 'const x="文"';
const result = "const x = '文'\n";
const userSettings = '{\n  // 注释\n  "editor.formatOnSave": true\n}\n';
let browser;
beforeAll(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
}, 30000);
afterAll(async () => { await browser?.close(); });

async function open(settings) {
  const page = await browser.newPage();
  page.formatLog = [];
  page.on('console', message => {
    if (message.text().includes('[SideX-Format]')) page.formatLog.push(message.text());
  });
  await page.context().route('**/*', async route => {
    const url = new URL(route.request().url());
    if (!url.href.startsWith(origin)) return route.abort();
    const file = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
    return route.fulfill(await Bun.file(file).exists() ? { path: file } : { status: 404 });
  });
  await page.addInitScript(installDesktop, {
    folder, files: [path, '/data/User/settings.json'], launches: [{ path, isDirectory: false }], content: 'const saved = true;'
  });
  await page.addInitScript(({ settings, result, userSettings }) => {
    window.requests = [];
    window.saveTestFile = bytes => { window.saved = new TextDecoder().decode(new Uint8Array(bytes)); };
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, opts) => {
      if (cmd === 'settings_get' && args.scope === 'user') return { 'files.autoSave': 'off', ...settings };
      if (cmd !== 'oxfmt_format') return invoke(cmd, args, opts);
      window.requests.push(args);
      if (args.text === 'wait') await new Promise(resolve => { window.finish = resolve; });
      if (args.configPath === 'missing.json') throw { message: 'Could not read missing.json', reason: 'config-not-found', configPath: args.root + '/missing.json' };
      if (args.configPath === 'secret.json') throw { message: 'private-cli-stderr', reason: 'private-cli-reason' };
      if (args.configPath === 'custom.jsonc') return { formatted: result, configPath: args.root + '/custom.jsonc' };
      if (!args.configPath) return { formatted: result, configPath: args.root + '/.oxfmtrc.json' };
      return args.file === '/data/User/settings.json' ? userSettings : result;
    };
  }, { settings, result, userSettings });
  await page.goto(origin + '?folder=' + encodeURIComponent(URI.file(folder).toString()), { waitUntil: 'domcontentloaded' });
  await page.locator('.tab.active').filter({ hasText: 'sample.ts' }).first().waitFor({ timeout: 15000 });
  return page;
}

async function run(page, value = text, command = 'editor.action.formatDocument') {
  await page.evaluate(({ value, command }) => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    editor.getModel().setValue(value);
    editor.focus();
    window.done = window.__sidex_commandService.executeCommand(command);
  }, { value, command });
  await page.waitForFunction(() => window.requests.length, null, { timeout: 4000 });
}

test('existing Oxc defaults format the unsaved document using the configured local path', async () => {
  const page = await open({ '[typescript]': { 'editor.defaultFormatter': 'oxc.oxc-vscode' },
    'oxc.fmt.configPath': '格式 rules.jsonc', 'oxc.fmt.disableNestedConfig': true });
  try {
    await run(page);
    await page.evaluate(() => window.done);
    expect(await page.evaluate(() => window.requests)).toEqual([{ root: folder, file: path, text,
      configPath: '格式 rules.jsonc', disableNestedConfig: true }]);
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue())).toBe(result);
    expect(await page.evaluate(() => window.saved)).toBeUndefined();
  } finally { await page.close(); }
}, 30000);

test('format on save uses the bundled formatter and leaves config discovery enabled', async () => {
  const page = await open({ 'editor.defaultFormatter': 'sidex.oxfmt', 'editor.formatOnSave': true });
  try {
    await run(page, text, 'workbench.action.files.save');
    await page.evaluate(() => window.done);
    expect(await page.evaluate(() => window.requests)).toEqual([{ root: folder, file: path, text,
      configPath: null, disableNestedConfig: false }]);
    expect(await page.evaluate(() => window.saved)).toBe(result);
    expect(page.formatLog.join('\n')).toContain('source=auto');
    expect(page.formatLog.join('\n')).toContain(join(folder, '.oxfmtrc.json'));
    expect(page.formatLog.join('\n')).toContain('result=applied');
  } finally { await page.close(); }
}, 30000);

test('saving user settings formats the dirty JSONC with the user configuration before writing', async () => {
  const configPath = '/Users/test/cfg/.oxfmtrc.json';
  const page = await open({ 'editor.defaultFormatter': 'sidex.oxfmt', 'editor.formatOnSave': true,
    'oxc.fmt.configPath': configPath, 'oxc.fmt.disableNestedConfig': true });
  try {
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.openSettingsJson'));
    const dirty = '{\n// 注释\n       "editor.formatOnSave":true,\n}';
    await run(page, dirty, 'workbench.action.files.save');
    await page.evaluate(() => window.done);
    expect(await page.evaluate(() => window.requests)).toEqual([{ root: '/data/User', file: '/data/User/settings.json',
      text: dirty, configPath, disableNestedConfig: true }]);
    expect(await page.evaluate(() => window.saved)).toBe(userSettings);
    expect(page.formatLog.join('\n')).toContain(configPath);
    expect(page.formatLog.join('\n')).not.toContain('注释');
  } finally { await page.close(); }
}, 30000);

test('user settings have a local JSONC formatter even with Oxfmt disabled', async () => {
  const page = await open({ 'oxc.enable.oxfmt': false, 'json.format.enable': true });
  try {
    await page.evaluate(async () => {
      await window.__sidex_commandService.executeCommand('workbench.action.openSettingsJson');
      const editor = window.__sidex_editorService.activeTextEditorControl;
      editor.getModel().setValue('{\n// 注释\n"editor.fontSize":14,\n}');
      editor.focus();
      await window.__sidex_commandService.executeCommand('editor.action.formatDocument');
    });
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue()))
      .toMatch(/\n[ \t]+\/\/ 注释\n[ \t]+"editor.fontSize": 14,\n/);
    expect(await page.evaluate(() => window.requests)).toEqual([]);
  } finally { await page.close(); }
}, 30000);

test('a delayed format cannot overwrite subsequent typing', async () => {
  const page = await open({});
  try {
    await run(page, 'wait');
    await page.evaluate(() => {
      window.__sidex_editorService.activeTextEditorControl.setValue('newer');
      window.finish();
      return window.done;
    });
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue())).toBe('newer');
    expect(page.formatLog.join('\n')).toContain('result=cancelled');
  } finally { await page.close(); }
}, 30000);

test('changing Oxfmt configuration discards an in-flight result and uses the new path immediately', async () => {
  const page = await open({ 'editor.defaultFormatter': 'sidex.oxfmt', 'oxc.fmt.configPath': 'first.json' });
  try {
    await run(page, 'wait');
    await page.evaluate(async () => {
      await window.__sidex_editorService.configurationService.updateValue('oxc.fmt.configPath', 'custom.jsonc', 8 /* MEMORY */);
      window.finish();
      await window.done;
    });
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue())).toBe('wait');
    expect(page.formatLog.join('\n')).toContain('result=cancelled');
    expect(page.formatLog.join('\n')).toContain('reason=settings-changed');
    await run(page);
    await page.evaluate(() => window.done);
    expect(await page.evaluate(() => window.requests.map(request => request.configPath))).toEqual(['first.json', 'custom.jsonc']);
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue())).toBe(result);
  } finally { await page.close(); }
}, 30000);

test('a stale Oxfmt registration cannot apply edits after being disabled and re-enabled', async () => {
  const page = await open({ 'editor.defaultFormatter': 'sidex.oxfmt' });
  try {
    await run(page, 'wait');
    await page.evaluate(async () => {
      const config = window.__sidex_editorService.configurationService;
      await config.updateValue('oxc.enable.oxfmt', false, 8 /* MEMORY */);
      await config.updateValue('oxc.enable.oxfmt', true, 8 /* MEMORY */);
      window.finish();
      await window.done;
    });
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue())).toBe('wait');
    expect(page.formatLog.join('\n')).toContain('result=cancelled');
  } finally { await page.close(); }
}, 30000);

test('an unexpected native failure reason or message is never copied into the format log', async () => {
  const page = await open({ 'editor.defaultFormatter': 'sidex.oxfmt', 'oxc.fmt.configPath': 'secret.json' });
  try {
    await run(page);
    await page.evaluate(() => window.done);
    const log = page.formatLog.join('\n');
    expect(log).toContain('result=failed');
    expect(log).toContain('requestedConfigPath="secret.json"');
    expect(log).not.toContain('private-cli');
  } finally { await page.close(); }
}, 30000);

test('a broken config surfaces the path without changing the file', async () => {
  const page = await open({ 'editor.defaultFormatter': 'sidex.oxfmt', 'oxc.fmt.configPath': 'missing.json' });
  try {
    await run(page);
    await page.evaluate(() => window.done);
    await page.getByText(/Could not read missing.json/).first().waitFor({ timeout: 3000 });
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue())).toBe(text);
    expect(page.formatLog.join('\n')).toContain(join(folder, 'missing.json'));
    expect(page.formatLog.join('\n')).toContain('result=failed');
    expect(page.formatLog.join('\n')).toContain('reason=config-not-found');
    expect(page.formatLog.join('\n')).toContain('requestedConfigPath="missing.json"');
    expect(page.formatLog.join('\n')).not.toContain('result=unchanged');
  } finally { await page.close(); }
}, 30000);

test('language-specific config wins and Window logs the resolved path and final result without buffer text', async () => {
  const page = await open({
    'editor.defaultFormatter': 'sidex.oxfmt', 'oxc.fmt.configPath': 'other.json',
    '[typescript]': { 'oxc.fmt.configPath': 'custom.jsonc', 'oxc.fmt.disableNestedConfig': true }
  });
  try {
    await run(page, 'const privateValue="never-log-this"');
    await page.evaluate(() => window.done);
    expect(await page.evaluate(() => window.requests[0])).toMatchObject({ configPath: 'custom.jsonc', disableNestedConfig: true });
    expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue())).toBe(result);
    await run(page, result);
    await page.evaluate(() => window.done);
    const log = page.formatLog.join('\n');
    expect(log).toContain('provider=sidex.oxfmt');
    expect(log).toContain('source=explicit');
    expect(log).toContain('requestedConfigPath="custom.jsonc"');
    expect(log).toContain(join(folder, 'custom.jsonc'));
    expect(log).toContain('disableNestedConfig=true');
    expect(log).toContain('result=applied');
    expect(log).toContain('result=unchanged');
    expect(log).not.toContain('never-log-this');
    // Both the command and the Output view are registered during startup.
    // Use a synchronous predicate. Playwright treats even a Promise resolving to false as truthy.
    await page.waitForFunction(() => {
      if (document.querySelector('.panel .view-lines')) return true;
      void window.__sidex_commandService.executeCommand('workbench.action.showWindowLog').catch(() => {});
      return false;
    }, null, { timeout: 8000, polling: 300 });
    // Startup messages can scroll earlier results out of the virtualized view.
    await page.locator('.panel').getByPlaceholder(/^Filter/).fill('SideX-Format', { timeout: 3000 });
    await page.locator('.panel .view-lines').filter({ hasText: 'SideX-Format' })
      .filter({ hasText: 'custom.jsonc' }).first().waitFor({ timeout: 6000 });
  } finally { await page.close(); }
}, 30000);
