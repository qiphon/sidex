// Mount the production collaboration controls with a deterministic, multi-window task directory.
import { expect, test } from 'bun:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';

async function withControls(check) {
  const bundle = await build({
    entryPoints: ['src/vs/workbench/contrib/sidexChat/browser/teamControls.ts'],
    bundle: true, format: 'iife', globalName: 'ui', outfile: 'team.js', write: false,
    external: ['./settings/sidexSettingsPanel.js']
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(2500);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<main style="width:340px;height:550px;display:flex;flex-direction:column"><div class="sc-messages" style="flex:1"></div></main><input id="editor">');
    await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.css')).text });
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith('.js')).text });
    await page.evaluate(() => {
      const idle = () => ({ dispose() {} });
      window.calls = [];
      window.running = Array.from({length: 20}, (_, i) => ({
        session: 's'+i, turn: 't'+i, title: '分析 ' + i, root: '/projects/Repo' + i, pending: 0, running: ['执行项 ' + i],
        active: !i, isOwner: i < 2, done: 1, total: 4, status: 'running'
      }));
      Object.assign(running[2], { root:'C:\\Repos\\数据', title:'<b>验证</b>', pending:2, running:['分解逻辑','交叉测试'] });
      window.teams = {
        running, background: [], onChange: fn => { window.update = fn; return idle(); },
        active: {
          cancel: id => calls.push(['cancel',id]), supplement: (id, text) => { calls.push(['update',id,text]); return true; },
          original: () => new Promise(resolve => { window.resolveOriginal = resolve; })
        }
      };
      window.service = {
        teams, workspacePath: '/projects/Repo0', onDidChangeModels: idle, onDidChangeStreaming: idle, availableModels: [],
        loadSession: id => calls.push(['load',id]),
        takeOverTeam: (session, turn) => new Promise(resolve => {
          calls.push(['take',session,turn]);
          window.resolveTake = resolve;
        })
      };
      document.getElementById('editor').focus();
      window.controls = new ui.TeamControls(document.querySelector('main'), service, (...args) => calls.push(['open',...args]));
    });
    await check(page);
    await page.evaluate(() => controls.dispose());
    expect(await page.locator('.sc-team-running').count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}

test('all running conversations are visible, searchable, height limited and keyed by turn', () => withControls(async page => {
  const directory = page.locator('.sc-team-running');
  const rows = directory.locator('.sc-team-running-row');
  expect(await rows.count()).toBe(20);
  expect(await page.evaluate(() => document.activeElement.id)).toBe('editor');
  expect((await directory.boundingBox()).height).toBeLessThanOrEqual(165);
  expect(await directory.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await directory.locator('b').count()).toBe(0);
  const pending = rows.first();
  for (const text of ['数据','<b>验证</b>','分解逻辑','交叉测试','2 待审批','1/4','接管']) {
    expect(await pending.textContent()).toContain(text);
  }
  expect(await rows.locator('.sc-team-takeover:disabled').count()).toBe(1);
  const search = directory.locator('.sc-team-running-search');
  await search.fill('repo17');
  expect(await directory.locator('.sc-team-running-row:visible').count()).toBe(1);
  await page.evaluate(() => { running[17].done = 3; update(); });
  expect(await search.evaluate(el => el === document.activeElement)).toBe(true);
  expect(await directory.locator('.sc-team-running-row:visible').textContent()).toContain('3/4');
  await search.fill('交叉');
  const toggle = directory.locator('.sc-team-running-toggle');
  await toggle.click();
  expect(await pending.isVisible()).toBe(false);
  await toggle.click();
  expect(await pending.isVisible()).toBe(true);
  await page.evaluate(() => { teams.running = []; update(); });
  expect(await directory.isVisible()).toBe(false);
}), 30000);

test('a takeover targets one session and turn, handles failures and flags cross-project operations', () => withControls(async page => {
  const button = page.locator('[data-turn="t2"] .sc-team-takeover');
  expect(await button.count()).toBe(1);
  await button.evaluate(el => { el.click(); el.click(); });
  expect(await page.evaluate(() => calls)).toEqual([['take','s2','t2']]);
  await page.evaluate(() => resolveTake(false));
  expect(await page.locator('.sc-team-running-error').isVisible()).toBe(true);
  await button.click();
  await page.evaluate(() => {
    running[0].active = false;
    Object.assign(running[2], { isOwner:true, active:true });
    resolveTake(true);
    update();
  });
  expect(await page.locator('.sc-team-remote-notice').textContent()).toContain('任务仍在原项目执行');
  expect(await button.isDisabled()).toBe(true);
  expect(await page.locator('.sc-team-running-error').isVisible()).toBe(false);
  await page.evaluate(() => {
    running[2].isOwner = false;
    update();
  });
  expect(await button.isEnabled()).toBe(true);
}), 30000);

test('losing control revokes stale approvals and followups and ignores a late comparison after switching', () => withControls(async page => {
  await page.evaluate(() => {
    const task = {id:'w',title:'worker',goal:'test',model:'m',role:'worker',status:'running',paths:[],dependsOn:[],usage:{},supplements:[]};
    teams.state = {
      id:'t0', cwd:'/projects/Repo0', controlled:true, files:['a.ts'], tools:[], busy:true,
      approvals:[{ id:'p', taskId:'w', title:'worker', name:'edit', detail:'change', decide:ok=>calls.push(['approve',ok]) }],
      snapshot:{ status:'running', tasks:[task], usage:{} }
    };
    update();
    window.oldApprove = document.querySelector('.sc-team-approve');
    document.querySelector('.sc-team-file').click();
    document.querySelector('.sc-team-add').click();
    document.querySelector('.sc-team-followup textarea').value = 'follow up';
    teams.state.controlled = false;
    running[0].isOwner = false;
    update();
    oldApprove.click();
    document.querySelector('.sc-team-submit').click();
    document.querySelector('.sc-team-cancel').click();
  });
  expect(await page.locator('.sc-team-approval').count()).toBe(0);
  expect(await page.locator('.sc-team-main:visible,.sc-team-followup:visible,.sc-team-file:visible').count()).toBe(0);
  await page.evaluate(() => {
    teams.state = undefined;
    update();
    resolveOriginal('before');
  });
  expect(await page.evaluate(() => calls)).toEqual([]);
}), 30000);

test('a supplement denied after ownership changes keeps the pending text for retry', () => withControls(async page => {
  await page.evaluate(() => {
    const task = {id:'w',title:'worker',goal:'test',model:'m',role:'worker',status:'running',paths:[],dependsOn:[],usage:{},supplements:[]};
    teams.state = {
      id:'t0', cwd:'/projects/Repo0', controlled:true, files:[], tools:[], busy:true, approvals:[],
      snapshot:{ status:'running', tasks:[task], usage:{} }
    };
    teams.active.supplement = (id, text) => new Promise(resolve => {
      calls.push([id,text]); window.resolveSupplement = resolve;
    });
    update();
    document.querySelector('.sc-team-add').click();
    document.querySelector('.sc-team-followup textarea').value = 'keep this';
    document.querySelector('.sc-team-submit').click();
    document.querySelector('.sc-team-submit').click();
  });
  const input = page.locator('.sc-team-followup textarea');
  expect(await input.inputValue()).toBe('keep this');
  await page.evaluate(() => {
    teams.state.controlled = false; update();
    resolveSupplement(false);
  });
  expect(await page.evaluate(() => calls)).toEqual([['w','keep this']]);
  await page.evaluate(() => {
    teams.state.controlled = true; update();
    document.querySelector('.sc-team-add').click();
  });
  expect(await input.inputValue()).toBe('keep this');
  await page.locator('.sc-team-submit').click();
  await page.evaluate(() => resolveSupplement(true));
  expect(await input.isVisible()).toBe(false);
}), 30000);

test('compact chat keeps the task list, approval and composer reachable, including after transfers', () => withControls(async page => {
  await page.addStyleTag({ content: await Bun.file('src/vs/workbench/contrib/sidexChat/browser/media/sidexChatView.css').text() });
  await page.evaluate(() => {
    const main = document.querySelector('main');
    main.className = 'sidex-chat-view';
    main.style.width = '305px';
    main.style.height = '222px';
    main.insertAdjacentHTML('afterbegin', '<div class="sc-header">Chat</div>');
    main.insertAdjacentHTML('beforeend', '<div class="sc-input-area" style="height:110px"><textarea id="composer"></textarea></div>');
    teams.state = {
      id:'t0', cwd:'/projects/Repo0', controlled:true, files:[], tools:[], busy:true,
      approvals:[{ id:'p', taskId:'w', title:'worker', name:'edit', detail:'change', decide:ok=>calls.push(['approve',ok]) }],
      snapshot:{ status:'running', tasks:[], usage:{} }
    };
    update();
    const oldApprove = document.querySelector('.sc-team-approve');
    teams.state.controlled = false;
    update();
    teams.state.controlled = true;
    update();
    oldApprove.click();
  });
  expect(await page.locator('.sc-team-running-list').evaluate(el => el.getBoundingClientRect().bottom <= el.parentElement.getBoundingClientRect().bottom)).toBe(true);
  expect(await page.locator('.sc-team-cards').evaluate(el => el.clientHeight)).toBeGreaterThan(40);
  expect(await page.locator('main').evaluate(el => el.scrollHeight <= el.clientHeight || getComputedStyle(el).overflowY === 'auto')).toBe(true);
  expect(await page.evaluate(() => calls)).toEqual([]);
  await page.locator('.sc-team-approve').click();
  await page.locator('#composer').click();
  await page.locator('.sc-team-background').click();
  expect(await page.evaluate(() => calls)).toEqual([['approve',true],['take','s2','t2']]);
}), 30000);

test('an unconfirmed approval can be retried without double submissions or stale decisions', () => withControls(async page => {
  await page.evaluate(() => {
    teams.state = {
      id:'t0', cwd:'/projects/Repo0', controlled:true, files:[], tools:[], busy:true,
      approvals:[{ id:'p', taskId:'w', title:'worker', name:'edit', detail:'change',
        decide:ok => new Promise(resolve => { calls.push(ok); window.confirmDecision = resolve; }) }],
      snapshot:{ status:'running', tasks:[], usage:{} }
    };
    update();
  });
  const approve = page.locator('.sc-team-approve');
  const deny = page.locator('.sc-team-deny');
  await approve.click();
  expect(await deny.isDisabled()).toBe(true);
  await page.evaluate(() => { update(); confirmDecision(false); });
  expect(await approve.isEnabled()).toBe(true);
  expect(await deny.isEnabled()).toBe(true);
  await deny.click();
  await page.evaluate(() => {
    const late = confirmDecision;
    teams.state.controlled = false;
    update();
    teams.state.controlled = true;
    update();
    document.querySelector('.sc-team-approve').click();
    late(false);
  });
  expect(await approve.isDisabled()).toBe(true);
  expect(await deny.isDisabled()).toBe(true);
  await page.evaluate(() => confirmDecision(true));
  expect(await page.evaluate(() => calls)).toEqual([true,false,true]);
}), 30000);
