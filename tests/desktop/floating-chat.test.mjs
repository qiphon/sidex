// Run against the production workbench. Only native services and model transport are simulated.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

async function inWorkbench(check) {
  const origin = 'https://tauri.localhost/';
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 880 } });
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    const folder = '/project';
    const files = ['/project/main.ts'];
    const launches = [folder, ...files].map(path => ({ path, isDirectory: path === folder }));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      return route.fulfill({ path: 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname) }).catch(() => route.abort());
    });
    await page.addInitScript(installDesktop, { folder, files, launches });
    await page.addInitScript(() => {
      window.chatConnections = 0;
      window.modelRequests = 0;
      const nativeFetch = window.fetch;
      window.fetch = async (url, ...args) => {
        if (!String(url).endsWith('/v1/models')) return nativeFetch(url, ...args);
        window.modelRequests++;
        return Response.json([{ id: 'fixture/review', name: 'Review', provider: 'fixture' }]);
      };
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (cmd, ...args) => cmd === 'server_endpoint'
        ? { running: true, port: 7433, wsUrl: 'ws://127.0.0.1:7433', httpUrl: 'http://127.0.0.1:7433' }
        : invoke(cmd, ...args);
      window.WebSocket = class extends EventTarget {
        static OPEN = 1;
        readyState = 1;
        constructor(url) {
          super();
          if (url.includes('/v1/stream')) {
            window.chatConnections++;
            window.chatSocket = this;
            setTimeout(() => this.onopen?.({}), 1);
          }
        }
        send() {}
        close() {}
      };
    });
    page.setDefaultTimeout(7000);
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    const bubble = page.locator('.sidex-chat-bubble');
    const panel = page.locator('.sidex-chat-floating');
    await page.locator('.monaco-editor .view-lines').filter({ hasText: 'sample' }).first().waitFor({ timeout: 25000 });
    await bubble.waitFor({ timeout: 8000 });
    await check(page, bubble, panel);
    expect(pageErrors).toEqual([]);
  } finally {
    await browser.close();
  }
}

const command = (page, id) => page.evaluate(name => window.__sidex_commandService.executeCommand(name), id);
const drag = async (page, el, dx, dy) => {
  const { x, y, width, height } = await el.boundingBox();
  const a = x + width / 2, b = y + height / 2;
  await page.mouse.move(a, b);
  await page.mouse.down();
  await page.mouse.move(a + dx, b + dy, { steps: 6 });
  await page.mouse.up();
};

test('one lazy floating chat keeps its draft and the split editors intact across all toggle paths', () => inWorkbench(async (page, bubble, panel) => {
  const input = page.locator('.sc-textarea');
  expect(await input.count()).toBe(0);
  expect(await page.evaluate(() => window.chatConnections)).toBe(0);
  await command(page, 'workbench.action.splitEditor');
  const editors = page.locator('.editor-group-container:visible');
  await editors.nth(1).waitFor();
  const widths = () => editors.evaluateAll(els => els.map(el => el.clientWidth));
  const before = await widths();
  await page.evaluate(() => new Promise(resolve => requestIdleCallback(() => resolve(), { timeout: 500 })));
  expect(await page.evaluate(() => window.modelRequests)).toBe(0);
  await bubble.click();
  await input.waitFor();
  expect(await widths()).toEqual(before);
  await page.waitForFunction(() => document.activeElement?.classList.contains('sc-textarea'));
  await page.locator('.sc-model-btn').click();
  await page.locator('.sc-model-menu.visible').waitFor();
  await page.keyboard.press('Escape');
  expect(await page.locator('.sc-model-menu').isVisible()).toBe(false);
  expect(await panel.isVisible()).toBe(true);
  await input.fill('保留这个草稿');
  await input.press('Escape');
  await bubble.waitFor();
  await page.waitForFunction(() => window.__sidex_editorService.activeTextEditorControl.hasTextFocus());
  for (let i = 0; i < 10; i++) {
    await command(page, i % 2 ? 'workbench.action.sidexStatusBarToggle' : 'workbench.action.toggleSidexChat');
    await panel.waitFor();
    expect(await input.inputValue()).toBe('保留这个草稿');
    expect(await widths()).toEqual(before);
    await page.locator('.sidex-chat-minimize').click();
    await bubble.waitFor();
  }
  expect(await panel.count()).toBe(1);
  expect(await input.count()).toBe(1);
  expect(await page.evaluate(() => window.chatConnections)).toBe(1);
}), 60000);

test('drag, resize, restore, hide and small window clamping do not leave the floating chat unreachable', () => inWorkbench(async (page, bubble, panel) => {
  const before = await bubble.boundingBox();
  await drag(page, bubble, -90, -150);
  expect((await bubble.boundingBox()).y).toBeLessThan(before.y - 100);
  await bubble.click();
  const initial = await panel.boundingBox();
  await drag(page, page.locator('.sidex-chat-grip'), -130, -55);
  expect((await panel.boundingBox()).x).toBeLessThan(initial.x - 90);
  await drag(page, page.locator('.sidex-chat-resize-se'), 80, 40);
  const resized = await panel.boundingBox();
  expect(resized.width).toBeGreaterThan(initial.width + 55);
  await page.locator('.sidex-chat-maximize').click();
  expect((await panel.boundingBox()).width).toBeGreaterThan(resized.width);
  await page.locator('.sidex-chat-maximize').click();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await bubble.click();
  await panel.waitFor();
  expect((await panel.boundingBox()).width).toBeCloseTo(resized.width, 0);
  await page.setViewportSize({ width: 600, height: 420 });
  await page.waitForFunction(() => {
    const el = document.querySelector('.sidex-chat-floating').getBoundingClientRect();
    return el.width > 0 && el.x >= 0 && el.y >= 0 && el.right <= innerWidth && el.bottom <= innerHeight;
  });
  await page.locator('.sidex-chat-minimize').click();
  await command(page, 'workbench.action.toggleSidexBubble');
  expect(await bubble.isVisible()).toBe(false);
  await command(page, 'workbench.action.toggleSidexChat');
  await panel.waitFor();
  await page.locator('.sidex-chat-minimize').click();
  await bubble.waitFor();
}), 60000);

test('team approval beats progress, completion does not steal focus and reopening clears unread', () => inWorkbench(async (page, bubble) => {
  await bubble.click();
  await page.locator('.sidex-chat-minimize').click();
  const update = patch => page.evaluate(values => {
    const detail = { pending: 0, running: 0, completed: false, failed: false, ...values };
    window.dispatchEvent(new CustomEvent('sidex-team-status', { detail }));
  }, patch);
  await update({ running: 2 });
  expect(await bubble.getAttribute('data-state')).toBe('running');
  expect(await bubble.textContent()).toContain('2');
  await update({ running: 1, pending: 1, failed: true });
  expect(await bubble.getAttribute('data-state')).toBe('pending');
  await update({ failed: true });
  expect(await bubble.getAttribute('data-state')).toBe('failed');
  await update({ completed: true });
  expect(await bubble.getAttribute('data-state')).toBe('unread');
  expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.hasTextFocus())).toBe(true);
  await bubble.click();
  await page.locator('.sidex-chat-minimize').click();
  expect(await bubble.getAttribute('data-state')).toBe('idle');
}), 60000);

test('an incoming approval cannot steal focus or preselect allow while working in a file', () => inWorkbench(async (page, bubble) => {
  await bubble.click();
  await page.waitForFunction(() => window.chatSocket?.onmessage);
  await page.evaluate(() => {
    window.__sidex_editorService.activeTextEditorControl.focus();
    window.chatSocket.onmessage({ data: JSON.stringify({
      type: 'permission_request', tool_name: 'shell', args: { command: 'pwd' }, tool_call_id: 'test'
    }) });
  });
  await page.locator('.sc-permission-allow').waitFor();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await page.evaluate(() => window.__sidex_editorService.activeTextEditorControl.hasTextFocus())).toBe(true);
  await page.locator('.sidex-chat-minimize').click();
  expect(await bubble.getAttribute('data-state')).toBe('pending');
  await bubble.click();
  await page.waitForFunction(() => document.activeElement?.classList.contains('sc-permission-deny'));
}), 60000);

test('native close requests protect collapsed drafts and stop work only after confirmation', () => inWorkbench(async (page, bubble) => {
  await page.evaluate(() => {
    const bridge = window.__TAURI_INTERNALS__;
    const invoke = bridge.invoke;
    const handlers = new Map();
    bridge.transformCallback = fn => { handlers.set(handlers.size + 1, fn); return handlers.size; };
    window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
    window.confirmations = [];
    window.closedLabels = [];
    bridge.invoke = async (cmd, args = {}, ...rest) => {
      if (cmd === 'plugin:event|listen' && args.event === 'tauri://close-requested') {
        window.closeRequested = handlers.get(args.handler);
        return 12;
      }
      if (cmd === 'plugin:dialog|message') {
        window.confirmations.push(args.message);
        return args.buttons.OkCancelCustom[window.confirmClose ? 0 : 1];
      }
      if (cmd === 'plugin:window|close') { window.closedLabels.push(args.label); return; }
      return invoke(cmd, args, ...rest);
    };
  });
  await bubble.click();
  await page.locator('.sc-textarea').fill('keep me');
  await page.locator('.sidex-chat-minimize').click();
  await page.waitForFunction(() => !!window.closeRequested);
  await page.evaluate(() => window.closeRequested({ event: 'tauri://close-requested', id: 12 }));
  expect(await page.evaluate(() => window.confirmations.length)).toBe(1);
  expect(await page.evaluate(() => window.closedLabels)).toEqual([]);
  await bubble.click();
  expect(await page.locator('.sc-textarea').inputValue()).toBe('keep me');
  await page.locator('.sc-textarea').fill('');
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('sidex-team-status', { detail: { running: 2, pending: 1, completed: false, failed: false } }));
    window.confirmClose = true;
    return window.closeRequested({ event: 'tauri://close-requested', id: 12 });
  });
  expect(await page.evaluate(() => window.confirmations.length)).toBe(2);
  expect(await page.evaluate(() => window.closedLabels)).toEqual(['main']);
}), 60000);

test('Escape closes team settings first and pending work in another chat focuses its shortcut', () => inWorkbench(async (page, bubble, panel) => {
  await bubble.click();
  await page.locator('.sc-team-configure').click();
  await page.locator('.sc-team-options').waitFor();
  await page.keyboard.press('Escape');
  expect(await panel.isVisible()).toBe(true);
  expect(await page.locator('.sc-team-configure').getAttribute('aria-expanded')).toBe('false');
  await page.locator('.sidex-chat-minimize').click();
  await page.evaluate(() => {
    const shortcut = document.querySelector('.sc-team-background');
    shortcut.hidden = false;
    window.dispatchEvent(new CustomEvent('sidex-team-status', { detail: { running: 2, pending: 1, failed: false, completed: false } }));
  });
  await bubble.click();
  expect(await page.locator('.sc-team-background').evaluate(el => el === document.activeElement)).toBe(true);
}), 60000);

test('the title follows this window’s conversation and reopening displays the draft count', () => inWorkbench(async (page, bubble) => {
  await bubble.click();
  const title = page.locator('.sidex-chat-title');
  expect(await title.count()).toBe(1);
  expect(await page.locator('.sidex-chat-project').textContent()).toBe('project');
  await page.waitForFunction(() => window.chatSocket?.onmessage && document.querySelector('.sc-model-btn')?.textContent.includes('Review'));
  const input = page.locator('.sc-textarea');
  await input.fill('检查代码\n保留命名');
  await input.press('Enter');
  await page.waitForFunction(() => document.querySelector('.sidex-chat-title').textContent === '检查代码');
  await page.evaluate(() => window.chatSocket.onmessage({ data: JSON.stringify({ type: 'done' }) }));
  await page.locator('.sidex-chat-minimize').click();
  await page.evaluate(() => {
    const editor = window.__sidex_editorService.activeTextEditorControl;
    editor.focus();
    editor.setPosition({ lineNumber: 1, column: 1 });
  });
  await page.keyboard.press('Control+Alt+m');
  const comment = page.locator('.sc-code-comment-editor textarea');
  await comment.fill('补测试');
  await comment.press('Control+Enter');
  await page.locator('.sidex-chat-minimize').click();
  expect(await bubble.getAttribute('data-state')).toBe('drafts');
  expect(await bubble.textContent()).toContain('1');
  await bubble.click();
  expect(await title.textContent()).toBe('检查代码');
}), 60000);

test('no enabled model keeps ordinary and team drafts editable with a settings shortcut', () => inWorkbench(async (page, bubble) => {
  await page.evaluate(() => {
    const base = window.fetch;
    window.fetch = (url,...args) => String(url).endsWith('/v1/models') ? Promise.resolve(Response.json([])) : base(url,...args);
  });
  await bubble.click();
  const input = page.locator('.sc-textarea');
  await input.fill('保留我的问题');
  for (const mode of ['single','team']) {
    await page.selectOption('.sc-team-mode', mode);
    await input.press('Enter');
    await page.locator('.sc-team-model-settings').waitFor();
    expect(await input.inputValue()).toBe('保留我的问题');
    expect(await input.isEditable()).toBe(true);
  }
  expect(await page.evaluate(() => window.chatConnections)).toBe(1);
}), 60000);
