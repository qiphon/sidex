// Run after bun run build. Only the native and AI server boundaries are simulated.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

async function workbench(check, available = true) {
  // The packaged editor loads its worker bundle only on a desktop origin.
  const origin = 'https://tauri.localhost/';
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 880 } });
    const folder = '/project';
    const files = ['/project/one.ts', '/project/说明.ts'];
    const content = 'const hidden = 42;\nconst a = 1;\nconst b = 2;\nrun(a, b);';
    const launches = [folder, ...files].map(path => ({ path, isDirectory: path === folder }));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      const path = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
      return route.fulfill({ path }).catch(() => route.abort());
    });
    await page.addInitScript(installDesktop, { folder, files, launches, content });
    await page.addInitScript(available => {
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (cmd, ...args) => cmd === 'server_endpoint'
        ? { running: true, port: 7433, wsUrl: 'ws://127.0.0.1:7433', httpUrl: 'http://127.0.0.1:7433' }
        : invoke(cmd, ...args);
      const nativeFetch = window.fetch;
      window.fetch = async (input, ...args) => String(input).endsWith('/v1/models')
        ? Response.json(!available ? [] : [{ id: 'fixture/review', name: 'Review', provider: 'fixture' }])
        : nativeFetch(input, ...args);
      window.sent = [];
      window.failSend = true;
      window.WebSocket = class extends EventTarget {
        static OPEN = 1;
        readyState = 1;
        constructor(url) {
          super();
          if (url.includes('/v1/stream')) {
            window.chatSocket = this;
            setTimeout(() => this.onopen?.({}), 5);
          }
        }
        send(data) {
          const msg = JSON.parse(data);
          if (msg.message) {
            if (window.failSend) throw Error('simulate disconnected socket');
            window.sent.push(msg);
          }
        }
        close() {}
      };
    }, available);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    const tabs = page.locator('.tabs-container .tab');
    await tabs.nth(1).waitFor();
    await check(page, tabs, content);
  } finally {
    await browser.close();
  }
}

test('inline drafts across editors go out as one chat turn and survive a failed send', () => workbench(async (page, tabs, content) => {
  await tabs.first().click();
  const select = (start, end = start) => page.evaluate(([start, end]) => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    editor.focus();
    editor.setSelection({ startLineNumber: start, startColumn: 1, endLineNumber: end, endColumn: 1 });
  }, [start, end]);
  const value = () => page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getValue());
  const composer = page.locator('.sc-code-comment-editor textarea');
  const rows = page.locator('.sc-code-comment-row');
  const input = page.locator('.sc-textarea');
  const start = () => page.evaluate(() => window.__sidex_commandService.executeCommand('sidex.addCodeComment'));
  const messages = () => page.evaluate(() => window.sent);
  await select(2, 4);
  await start();
  await composer.waitFor({ timeout: 4000 });
  expect(await composer.evaluate(el => el === document.activeElement)).toBe(true);
  await composer.fill('   ');
  await composer.press('Control+Enter');
  expect(await rows.count()).toBe(0);
  await composer.fill('改为常量');
  await composer.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true });
  expect(await rows.count()).toBe(0);
  await composer.press('Control+Enter');
  await rows.first().waitFor({ timeout: 8000 });
  expect(await value()).toBe(content);
  expect(await rows.first().textContent()).toContain('one.ts:2-3');
  await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.executeEdits('test', [{
    range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 }, text: '// new\n'
  }]));
  await rows.getByText(/one.ts:3-4/).waitFor();
  await tabs.nth(1).click();
  await page.locator('.monaco-editor:visible .line-numbers').filter({ hasText: /^4$/ }).first().hover();
  const add = page.locator('.sc-code-comment-add:visible').first();
  await add.waitFor({ timeout: 4000 });
  expect(await add.evaluate(button => getComputedStyle(button, '::before').fontFamily)).toContain('codicon');
  await add.click({ timeout: 4000 });
  await composer.waitFor();
  expect(await composer.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await page.locator('.sc-code-comment-editor').textContent()).toContain('Line 4');
  await composer.fill('handle errors');
  await page.locator('.sc-code-comment-editor button[type=submit]').click();
  await rows.nth(1).waitFor();
  expect(await value()).toBe(content);
  await select(1);
  await page.keyboard.press('Control+Alt+m');
  await composer.fill('discard');
  await composer.press('Escape');
  expect(await rows.count()).toBe(2);
  await start();
  await composer.fill('remove this');
  await composer.press('Control+Enter');
  await rows.nth(2).getByRole('button', { name: /Remove/ }).click();
  await rows.first().getByRole('button', { name: /Edit/ }).click();
  await rows.first().locator('textarea').fill('只修改这里');
  await rows.first().locator('textarea').press('Control+Enter');
  await rows.first().getByRole('button', { name: /one.ts:3-4/ }).click();
  await page.waitForFunction(() => window.__sidex_editorService.activeTextEditorControl.getModel().uri.path.endsWith('one.ts'));
  expect(await messages()).toHaveLength(0);
  expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel()
    .getLineDecorations(3).find(d => d.options.description === 'sidex-code-comment')?.options.hoverMessage.value)).toContain('只修改这里');
  await select(2, 3);
  await input.fill('Please review together');
  const send = page.locator('.sc-code-comments-send');
  await send.click();
  await page.locator('.sc-code-comments [role=alert]').waitFor({ timeout: 4000 });
  expect(await rows.count()).toBe(2);
  expect(await input.inputValue()).toBe('Please review together');
  await page.evaluate(() => { window.failSend = false; });
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  expect(await messages()).toHaveLength(0);
  await page.locator('.sc-send-btn').click();
  await page.waitForFunction(() => window.sent.length === 1);
  const [turn] = await messages();
  expect(turn.model).toBe('fixture/review');
  expect(turn.context.selection).toBeNull();
  expect(turn.context.selection_range).toBeNull();
  for (const text of ['one.ts:3-4', '说明.ts:4', '只修改这里', 'const a = 1;', 'const b = 2;', 'run(a, b);', 'handle errors', 'Please review together']) {
    expect(turn.message).toContain(text);
  }
  expect(turn.message).not.toMatch(/hidden = 42|改为常量|remove this|discard/);
  expect(await rows.count()).toBe(0);
  expect(await input.inputValue()).toBe('');
  await select(2);
  await start();
  await composer.fill('next turn');
  await composer.press('Control+Enter');
  await input.press('Enter');
  expect(await messages()).toHaveLength(1);
  await page.evaluate(() => window.chatSocket.onmessage({ data: JSON.stringify({ type: 'done' }) }));
  await input.press('Enter');
  await page.waitForFunction(() => window.sent.length === 2);
  expect((await messages())[1].message).toContain('next turn');
  expect((await messages())[1].message).not.toContain('handle errors');
  expect(await rows.count()).toBe(0);
  await page.evaluate(() => window.chatSocket.onmessage({ data: JSON.stringify({ type: 'done' }) }));
  await input.fill('ordinary follow-up');
  await page.locator('.sc-send-btn').click();
  await page.waitForFunction(() => window.sent.length === 3);
  expect((await messages())[2].message).toContain('ordinary follow-up');
  expect((await messages())[2].message).not.toContain('Code comments');
}), 90000);

test('AI edit preview comments distinguish removed and added snippets in the same batch', () => workbench(async page => {
  if (!await page.locator('.sc-textarea').isVisible()) {
    await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.toggleSidexChat'));
  }
  await page.waitForFunction(() => window.chatSocket?.onmessage, null, { timeout: 8000 });
  await page.evaluate(() => {
    const emit = event => window.chatSocket.onmessage({ data: JSON.stringify(event) });
    window.failSend = false;
    emit({ type: 'tool_call', tool_calls: [{ id: 'test-edit', function: {
      name: 'edit_file',
      arguments: JSON.stringify({ path: '/project/one.ts', old_string: 'slow();', new_string: 'fast();' })
    } }] });
    emit({ type: 'tool_result', tool_call_id: 'test-edit', content: 'ok' });
    emit({ type: 'done' });
  });
  for (const [kind, body] of [['removed', 'keep fallback'], ['added', 'check errors']]) {
    const line = page.locator('.ui-default-diff__line.' + kind).first();
    await line.hover({ timeout: 6000 });
    await line.getByRole('button', { name: /Add AI comment/ }).click({ timeout: 3500 });
    const composer = page.locator('.sc-code-comment-editor textarea');
    await composer.fill(body);
    await composer.press('Meta+Enter');
  }
  expect(await page.locator('.sc-code-comment-row').count()).toBe(2);
  expect(await page.evaluate(() => window.sent.length)).toBe(0);
  await page.locator('.sc-code-comments-send').click();
  await page.waitForFunction(() => window.sent.length === 1, null, { timeout: 4000 });
  const message = await page.evaluate(() => window.sent[0].message);
  for (const text of ['one.ts', 'original excerpt', 'modified excerpt', 'slow();', 'fast();', 'keep fallback', 'check errors']) {
    expect(message).toContain(text);
  }
  expect(await page.locator('.sc-code-comment-row').count()).toBe(0);
}), 60000);

test('changed code keeps the original snapshot and a missing model leaves the queue intact', () => workbench(async (page, tabs) => {
  await tabs.first().click();
  await page.evaluate(() => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    editor.focus();
    editor.setPosition({ lineNumber: 2, column: 2 });
    return window.__sidex_commandService.executeCommand('sidex.addCodeComment');
  });
  const composer = page.locator('.sc-code-comment-editor textarea');
  await composer.fill('check value');
  await composer.press('Control+Enter');
  const row = page.locator('.sc-code-comment-row');
  await row.waitFor({ timeout: 5000 });
  await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.executeEdits('test', [{
    range: { startLineNumber: 2, startColumn: 11, endLineNumber: 2, endColumn: 12 }, text: '9'
  }]));
  expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.getModel()
    .getLineDecorations(2).find(d => d.options.description === 'sidex-code-comment')?.options.hoverMessage.value)).toContain('check');
  await row.locator('.codicon-warning').waitFor({ timeout: 4000 });
  await row.locator('summary').click();
  expect(await row.locator('pre').textContent()).toBe('const a = 1;');
  await page.waitForFunction(() => window.chatSocket?.onmessage);
  await page.evaluate(() => { window.failSend = false; });
  await page.locator('.sc-code-comments-send').click();
  await page.locator('.sc-code-comments [role=alert]').waitFor({ timeout: 4000 });
  expect(await row.count()).toBe(1);
  expect(await page.evaluate(() => window.sent.length)).toBe(0);
}, false), 60000);

test('a read-only original and the modified diff editor share a queue without editing either file', () => workbench(async (page, tabs, content) => {
  await tabs.first().click();
  await page.evaluate(async () => {
    const service = window.__sidex_editorService;
    const resource = service.activeTextEditorControl.getModel().uri;
    await service.openEditor({
      original: { resource: resource.with({ path: '/project/one.ts' }) },
      modified: { resource: resource.with({ path: '/project/说明.ts' }) }
    });
  });
  await page.waitForFunction(() => !!window.__sidex_editorService.activeTextEditorControl?.getOriginalEditor?.().getModel());
  for (const side of ['original', 'modified']) {
    await page.evaluate(side => {
      const diff = window.__sidex_editorService.activeTextEditorControl;
      const editor = side === 'original' ? diff.getOriginalEditor() : diff.getModifiedEditor();
      editor.focus();
      editor.setPosition({ lineNumber: 3, column: 4 });
    }, side);
    await page.keyboard.press('Control+Alt+m');
    const input = page.locator('.sc-code-comment-editor textarea');
    await input.waitFor({ timeout: 5000 });
    await input.fill('look at ' + side);
    await input.press('Control+Enter');
  }
  expect(await page.evaluate(() => {
    const diff = window.__sidex_editorService.activeTextEditorControl;
    return [diff.getOriginalEditor().getValue(), diff.getModifiedEditor().getValue()];
  })).toEqual([content, content]);
  expect(await page.locator('.sc-code-comment-row').count()).toBe(2);
  await page.waitForFunction(() => window.chatSocket?.onmessage);
  await page.evaluate(() => { window.failSend = false; });
  await page.locator('.sc-code-comments-send').click();
  await page.waitForFunction(() => window.sent.length === 1, null, { timeout: 4000 });
  const message = await page.evaluate(() => window.sent[0].message);
  expect(message).toContain('one.ts:3 (original)');
  expect(message).toContain('说明.ts:3 (modified)');
}), 60000);
