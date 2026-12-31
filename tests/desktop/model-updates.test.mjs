// Run against the production bundle. Only the native settings and remote catalogs are fixtures.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

async function withModels(check, locked = false) {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined});
  try {
    const page = await browser.newPage({viewport:{width:1440,height:900}});
    const origin = 'https://tauri.localhost/';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      return route.fulfill({path: 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname)}).catch(() => route.abort());
    });
    await page.addInitScript(installDesktop, {folder:'/project', files:[], launches:[]});
    await page.addInitScript(locked => {
      window.locked = Boolean(locked);
      window.keychainReady = locked === 'transient';
      window.unlockCalls = [];
      window.silentRetries = 0;
      window.restarts = 0;
      window.settings = {
        'sidex.models.enabled':['test/b','test/a'],
        'sidex.models.custom':[{id:'test/a',name:'Alpha'},'test/c'],
        'sidex.general.defaultModel':'test/a',
      };
      const realTime = Date.now;
      window.elapsed = 0;
      Date.now = () => realTime() + window.elapsed;
      const models = () => ['a','b','c',...(window.elapsed ? ['new'] : [])]
        .map(id => ({id:'test/'+id,name:id.toUpperCase(),provider:'test'}));
      window.checks = 0;
      const invoke = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (cmd, args, options) => {
        if (cmd === 'settings_get') return window.settings[args.section] ?? null;
        if (cmd === 'settings_update') {
          if (window.failEnable && args.key === 'sidex.models.enabled') throw Error('Test save failure');
          window.settings[args.key] = args.value;
          return;
        }
        if (cmd === 'server_endpoint') return {running:true, port:7433, wsUrl:'ws://127.0.0.1:7433', httpUrl:'http://127.0.0.1:7433'};
        if (cmd === 'providers_status' && locked === 'openai') {
          return [{id:'openai',label:'OpenAI',enabled:true,configured:true,source:'settings',requiresUnlock:window.locked}];
        }
        if (cmd === 'providers_status') return [{id:'test',label:'Test API',enabled:true,configured:true,source:'settings',requiresUnlock:window.locked}];
        if (cmd === 'providers_catalog') return [{id:'test',label:'Test API',defaultBaseUrl:'https://example.invalid/',envVars:[],consoleUrl:'',keyless:false}];
        if (cmd === 'providers_retry_locked') {
          window.silentRetries++;
          if (!window.locked || !window.keychainReady) return false;
          window.locked = false;
          return true;
        }
        if (cmd === 'accounts_list' && locked) return [{ provider:'test',displayName:'Codex',location:'/test',connected:true,available:true,credentialKind:'oauth' }];
        if (cmd === 'providers_unlock') {
          window.unlockCalls.push(args.provider);
          if (!window.allowKeychain) throw Error('cancelled');
          window.locked = false;
          return;
        }
        if (cmd === 'server_restart') { window.restarts++; return invoke('server_endpoint'); }
        if (cmd === 'providers_list_models') { window.checks++; return models(); }
        if (cmd.startsWith('providers_') || cmd === 'accounts_list') return [];
        return invoke(cmd,args,options);
      };
      const fetch = window.fetch;
      window.fetch = (input, ...args) => String(input).endsWith('/v1/models')
        ? Promise.resolve(Response.json(window.locked || (locked && !window.restarts) ? [] : models())) : fetch(input, ...args);
    }, locked);
    await page.goto(origin,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => window.__sidex_commandService);
    if (!await page.locator('.sc-model-btn').isVisible()) {
      await page.evaluate(() => window.__sidex_commandService.executeCommand('workbench.action.toggleSidexChat'));
    }
    await page.locator('.sc-model-btn').waitFor({timeout:8000});
    await check(page);
  } finally { await browser.close(); }
}

test('only enabled models are default options and the selected default starts each new chat', () => withModels(async page => {
  await page.evaluate(() => window.__sidex_commandService.executeCommand('sidex.backup.open'));
  const general = page.locator('#section-general .sidex-settings-row').first();
  const trigger = general.locator('.sidex-custom-select-trigger');
  await trigger.click();
  expect(await general.getByRole('option').allTextContents()).toEqual(['test/b','Alpha (test/a)']);
  expect(await trigger.textContent()).toContain('Alpha');
  await general.getByRole('option',{name:'test/b'}).click();
  await page.waitForFunction(() => window.settings['sidex.general.defaultModel'] === 'test/b');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('.sc-model-menu-item.active')?.dataset.modelId === 'test/b');
  await page.locator('.sc-model-btn').click();
  await page.locator('.sc-model-menu-item[data-model-id="test/a"]').click();
  await page.locator('[title="New Chat"]').first().click();
  expect(await page.locator('.sc-model-menu-item.active').getAttribute('data-model-id')).toBe('test/b');
  await page.evaluate(() => window.__sidex_commandService.executeCommand('sidex.backup.open'));
  await page.locator('#section-models [data-model-id="test/b"] .sidex-settings-toggle').click();
  await general.getByText('Alpha (test/a)',{exact:true}).first().waitFor();
  await page.locator('#section-models').getByRole('button',{name:'Disable All'}).click();
  await general.getByRole('button',{name:'Configure Models'}).waitFor();
}),90000);

test('a daily change is reviewable from chat and enabling a new model requires a click', () => withModels(async page => {
  await page.waitForFunction(() => window.checks === 1, null, {timeout:8000});
  const notice = page.locator('.sc-model-updates');
  expect(await notice.isVisible()).toBe(false);
  await page.evaluate(() => {
    window.elapsed = 86400001;
    window.dispatchEvent(new Event('focus'));
  });
  await notice.waitFor({timeout:5000});
  expect(await notice.textContent()).toContain('Test API');
  expect(await notice.textContent()).toContain('test/new');
  expect(await page.evaluate(() => window.settings['sidex.models.enabled'])).toEqual(['test/b','test/a']);
  await notice.getByRole('button',{name:'查看模型'}).click();
  const models = page.locator('#section-models');
  const enable = models.getByRole('button',{name:'Enable test/new'});
  await page.evaluate(() => { window.failEnable = true; });
  await enable.click();
  await models.getByRole('alert').waitFor({timeout:4000});
  expect(await models.locator('[data-model-id="test/new"] .sidex-settings-toggle.on').count()).toBe(0);
  await page.evaluate(() => { window.failEnable = false; });
  await enable.click();
  await page.waitForFunction(() => window.settings['sidex.models.enabled'].includes('test/new'));
  await page.keyboard.press('Escape');
  await notice.waitFor({state:'hidden'});
  expect(await page.evaluate(() => window.checks)).toBe(2);
}),90000);

test('locked credentials are only requested by a click and denial leaves a retry', () => withModels(async page => {
  const settings = page.getByRole('button', { name: '管理钥匙串授权' });
  await settings.waitFor({timeout:4000});
  await settings.click();
  const unlock = page.getByRole('button', { name:'解锁 Test API' });
  await unlock.waitFor({timeout:4000});
  expect(await page.evaluate(() => [window.unlockCalls,window.checks])).toEqual([[],0]);
  await unlock.click();
  await page.getByText('未能解锁，请重试。').waitFor({timeout:4000});
  expect(await page.evaluate(() => [window.unlockCalls,window.restarts])).toEqual([['test'],0]);
  await page.evaluate(() => { window.allowKeychain = true; });
  await unlock.click();
  await page.waitForFunction(() => window.restarts === 1 && window.checks === 1, null, {timeout:4000});
  expect(await page.evaluate(() => window.unlockCalls)).toEqual(['test','test']);
  expect(await unlock.count()).toBe(0);
}, true), 30000);

test('a temporary startup lock recovers silently on focus and reloads the selected model once', () => withModels(async page => {
  const notice = page.locator('.sc-model-updates');
  await notice.waitFor({timeout:4000});
  expect(await page.locator('.sc-model-menu-item.active').count()).toBe(0);
  await page.evaluate(() => {
    window.keychainReady = true;
    window.elapsed += 60000;
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(() => document.querySelector('.sc-model-menu-item.active')?.dataset.modelId === 'test/a', null, {timeout:6000});
  await notice.waitFor({state:'hidden',timeout:3000});
  expect(await page.evaluate(() => [window.unlockCalls, window.restarts, window.checks])).toEqual([[],1,1]);
  expect(await page.evaluate(() => window.silentRetries)).toBeGreaterThan(0);
}, true), 30000);

test('a persistent lock can be unlocked directly in chat without switching to the connected account', () => withModels(async page => {
  const notice = page.locator('.sc-model-updates');
  const unlock = notice.getByRole('button', { name:'立即解锁' });
  await unlock.waitFor({timeout:4000});
  expect(await page.evaluate(() => [window.unlockCalls,window.restarts,window.checks])).toEqual([[],0,0]);
  await unlock.click();
  await notice.getByText(/未能解锁/).waitFor({timeout:3000});
  expect(await page.evaluate(() => [window.unlockCalls,window.restarts])).toEqual([['test'],0]);
  await page.evaluate(() => { window.allowKeychain = true; });
  await unlock.click();
  await page.waitForFunction(() => document.querySelector('.sc-model-menu-item.active')?.dataset.modelId === 'test/a', null, {timeout:5000});
  await notice.waitFor({state:'hidden',timeout:3000});
  expect(await page.evaluate(() => [window.unlockCalls,window.restarts,window.settings['sidex.models.enabled']])).toEqual([['test','test'],1,['test/b','test/a']]);
}, true), 30000);

test('account status explains when a locked provider key takes precedence', () => withModels(async page => {
  await page.getByRole('button', { name: '管理钥匙串授权' }).click();
  const account = page.locator('#section-models .sidex-settings-row').filter({ hasText:'Codex account' });
  await account.waitFor({timeout:4000});
  expect(await account.textContent()).toContain('Test API');
  expect(await account.textContent()).toContain('解锁');
  await page.evaluate(() => {
    window.keychainReady = true;
    window.elapsed += 60000;
    window.dispatchEvent(new Event('focus'));
  });
  await page.waitForFunction(() => window.restarts === 1, null, {timeout:5000});
  await page.getByRole('button', { name:'解锁 Test API' }).waitFor({state:'detached',timeout:4000});
  await account.waitFor({timeout:4000});
  expect(await account.textContent()).not.toContain('解锁');
}, true), 30000);

test('startup retries a temporarily unavailable Keychain without waiting for a focus change', () => withModels(async page => {
  await page.waitForFunction(() => window.restarts === 1, null, {timeout:8000});
  await page.waitForFunction(() => document.querySelector('.sc-model-menu-item.active')?.dataset.modelId === 'test/a', null, {timeout:3000});
  expect(await page.evaluate(() => [window.unlockCalls,window.silentRetries,window.checks])).toEqual([[],1,1]);
}, 'transient'), 30000);

test('a temporarily empty live catalog after unlocking recovers the enabled default without another restart', () => withModels(async page => {
  const unlock = page.locator('.sc-model-updates').getByRole('button', { name:'立即解锁' });
  await unlock.waitFor({timeout:5000});
  await page.evaluate(() => {
    window.allowKeychain = true;
    window.catalogRequests = 0;
    const fetch = window.fetch;
    window.fetch = (input, ...args) => {
      if (window.restarts && String(input).endsWith('/v1/models') && ++window.catalogRequests === 1) {
        return Promise.resolve(Response.json([]));
      }
      return fetch(input, ...args);
    };
  });
  await unlock.click();
  await page.waitForFunction(() => document.querySelector('.sc-model-menu-item.active')?.dataset.modelId === 'test/a', null, {timeout:6000});
  expect(await page.evaluate(() => [window.unlockCalls, window.restarts, window.settings['sidex.models.enabled']])).toEqual([['test'],1,['test/b','test/a']]);
  expect(await page.locator('.sc-model-menu-item[data-model-id]').count()).toBe(2);
}, true), 30000);

test('opening an empty picker after catalog retries have stopped can recover without reading the keychain again', () => withModels(async page => {
  const unlock = page.locator('.sc-model-updates').getByRole('button', {name:'立即解锁'});
  await unlock.waitFor({timeout:5000});
  await page.evaluate(() => {
    window.allowKeychain = true;
    window.catalogRequests = 0;
    const fetch = window.fetch;
    window.fetch = (input, ...args) => {
      if (window.restarts && String(input).endsWith('/v1/models') && !window.catalogReady) {
        window.catalogRequests++;
        return Promise.resolve(new Response(null, {status:503}));
      }
      return fetch(input, ...args);
    };
  });
  await unlock.click();
  await page.waitForFunction(() => window.catalogRequests > 0);
  await page.waitForTimeout(4000);
  expect(await page.locator('.sc-model-btn').textContent()).toContain('No model available');
  await page.evaluate(() => { window.catalogReady = true; });
  await page.locator('.sc-model-btn').click();
  await page.locator('.sc-model-menu-item.active[data-model-id="test/a"]').waitFor({timeout:2000});
  expect(await page.evaluate(() => [window.catalogRequests, window.unlockCalls, window.restarts])).toEqual([3,['test'],1]);
}, true), 30000);

test('after OpenAI unlock a persistently empty local catalog recovers only enabled IDs verified by the provider', () => withModels(async page => {
  const unlock = page.locator('.sc-model-updates').getByRole('button', {name:'立即解锁'});
  await unlock.waitFor({timeout:5000});
  await page.evaluate(() => {
    window.allowKeychain = true;
    window.settings['sidex.models.enabled'] = ['openai/removed','openai/active'];
    window.settings['sidex.general.defaultModel'] = 'openai/active';
    const invoke = window.__TAURI_INTERNALS__.invoke;
    window.__TAURI_INTERNALS__.invoke = async (cmd, args, options) => {
      if (cmd === 'providers_list_models' && args.provider === 'openai') {
        return [{id:'openai/active',name:'Active'}, {id:'openai/disabled',name:'Disabled'}];
      }
      return invoke(cmd, args, options);
    };
    const fetch = window.fetch;
    window.fetch = (input, ...args) => String(input).endsWith('/v1/models')
      ? Promise.resolve(Response.json([])) : fetch(input, ...args);
  });
  await unlock.click();
  await page.locator('.sc-model-menu-item.active[data-model-id="openai/active"]').waitFor({state:'attached',timeout:7000});
  expect(await page.locator('.sc-model-menu-item[data-model-id]').count()).toBe(1);
  expect(await page.evaluate(() => [window.unlockCalls.length, window.restarts])).toEqual([1,1]);
  expect(await page.evaluate(() => window.unlockCalls)).toEqual(['openai']);
}, 'openai'), 30000);
