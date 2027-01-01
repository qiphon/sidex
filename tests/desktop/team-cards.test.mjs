import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

test('team cards keep approvals reachable, protect drafts, filter long lists, and disable actions in history', async () => {
  const bundle = await build({
    entryPoints: ['src/vs/workbench/contrib/sidexChat/browser/teamCards.ts'],
    bundle: true, format: 'iife', globalName: 'team', outfile: 'team.js', write: false
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(2000);
    await page.setContent('<main style="width:350px;height:500px;display:flex;flex-direction:column"></main><input id="editor">');
    await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css')).text });
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js')).text });
    await page.evaluate(() => {
      const tasks = Array.from({ length: 12 }, (_, i) => ({
        id: 'w' + i, title: 'Worker-' + i, goal: 'Review file ' + i, model: 'test/model',
        attempt: 1, startedAt: Date.now(), dependsOn: [], paths: [], usage: {}, supplements: [], role: 'worker',
        status: i === 1 ? 'failed' : 'running', output: '<img src=x onerror="alert(1)">'
      }));
      window.state = {
        id: 'one', cwd: '/project', isolated: true, tools: [{ taskId: 'w2', name: 'read_file', path: '文件.ts', status: 'done' }],
        files: ['helper.ts'], busy: true, approvals: [], snapshot: { status: 'running', tasks, usage: {}, summary: '' }
      };
      window.events = [];
      window.cards = new team.TeamCards(document.querySelector('main'), {
        cancel: id => events.push(['cancel', id]),
        retry: id => events.push(['retry', id]),
        supplement(id, text) { events.push(['add', id, text]); return true; },
        openFile: path => events.push(['open', path])
      });
      document.getElementById('editor').focus();
      cards.update(state);
    });
    const root = page.locator('.sc-team-cards');
    expect(await page.evaluate(() => document.activeElement.id)).toBe('editor');
    expect((await root.boundingBox()).height).toBeLessThanOrEqual(200);
    const filter = page.locator('.sc-team-search');
    await filter.fill('文件.ts');
    expect(await page.locator('.sc-team-task:visible').count()).toBe(1);
    await page.locator('.sc-team-task:visible summary').click();
    await page.locator('.sc-team-task:visible .sc-team-add').click();
    const input = page.locator('.sc-team-followup textarea');
    await input.fill('keep comments');
    await page.evaluate(() => {
      state.approvals = ['x', 'y'].map(id => ({
        id, taskId: 'w2', title: 'Worker-2', name: 'update', detail: 'x'.repeat(1000),
        decide: allowed => events.push([id, allowed])
      }));
      cards.update(state);
    });
    expect(await input.inputValue()).toBe('keep comments');
    expect(await page.locator('.sc-team-approval').textContent()).toContain('2 项待确认');
    expect((await page.locator('.sc-team-list').boundingBox()).height).toBeGreaterThan(20);
    expect(await input.evaluate(el => el === document.activeElement)).toBe(true);
    expect(await root.locator('img').count()).toBe(0);
    await page.locator('.sc-team-collapse').click();
    await page.locator('.sc-team-approve').evaluate(btn => { btn.click(); btn.click(); });
    expect(await page.evaluate(() => events)).toEqual([['x', true]]);
    await page.evaluate(() => { state.approvals.shift(); cards.update(state); });
    await page.locator('.sc-team-deny').click();
    await page.evaluate(() => { state.approvals = []; cards.update(state); });
    await page.locator('.sc-team-collapse').click();
    await input.press('Enter');
    await page.locator('.sc-team-task:visible .sc-team-cancel').click();
    await page.evaluate(() => { state.busy = false; state.snapshot.status = 'partial'; cards.update(state); });
    await filter.fill('Worker-1');
    await page.locator('[data-id="w1"] summary').click();
    await page.locator('.sc-team-retry').click();
    await page.locator('.sc-team-file').click();
    expect(await page.evaluate(() => events)).toEqual([
      ['x', true], ['y', false], ['add', 'w2', 'keep comments'], ['cancel', 'w2'], ['retry', 'w1'], ['open', 'helper.ts']
    ]);
    await page.evaluate(() => { state.snapshot.retryable = false; cards.update(state); });
    expect(await page.locator('.sc-team-retry').count()).toBe(0);
    await page.evaluate(() => { state.restored = true; state.id = 'two'; cards.update(state); });
    expect(await filter.inputValue()).toBe('');
    expect(await page.locator('.sc-team-retry:visible,.sc-team-cancel:visible,.sc-team-add:visible').count()).toBe(0);
    await page.evaluate(() => cards.update(undefined));
    expect(await root.isVisible()).toBe(false);
    await page.evaluate(() => cards.dispose());
    expect(await root.count()).toBe(0);
  } finally {
    await browser.close();
  }
}, 15000);
