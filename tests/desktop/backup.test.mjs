// Run after bun run build. Only the native dialog, vault and network boundary are simulated.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

async function withBackup(check) {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined });
  try {
    const page = await browser.newPage({viewport:{width:1200,height:850}});
    const origin = 'https://tauri.localhost/';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      const path = 'dist' + (url.pathname === '/' ? '/index.html' : url.pathname);
      return route.fulfill({ path }).catch(() => route.abort());
    });
    await page.addInitScript(installDesktop, { folder: '/project', files: [], launches: [] });
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__sidex_commandService);
    await page.evaluate(async () => {
      const orig = window.__TAURI_INTERNALS__.invoke;
      const options = { settings:true, extensions:true, intervalMinutes:5, folders:[] };
      window.calls = [];
      let provider = 'baidu';
      let linked = false;
      let attempts = 0;
      let appName = 'sidex';
      window.__TAURI_INTERNALS__.invoke = async (cmd, args, ...rest) => {
        if (!cmd.startsWith('backup_')) return orig(cmd,args,...rest);
        window.calls.push([cmd,args]);
        switch (cmd) {
          case 'backup_configure_app': appName = args.appName; return;
          case 'backup_select_provider': provider = args.provider; linked = false; return;
          case 'backup_connect_webdav': linked = true; return;
          case 'backup_status':
            if (window.stallStatus) return new Promise(resolve => { window.resumeStatus = resolve; });
            if (window.locked && !args?.unlock) return { provider, state:'locked' };
            if (window.locked && !window.allowUnlock) throw '未能解锁备份凭据，请重试。';
            if (window.locked) { linked = true; window.locked = false; }
            return { provider, appName, linked, authConfigured:true, cloudAvailable:linked, keyConfigured:linked };
          case 'backup_options': return options;
          case 'backup_coverage': return { schemaVersion:2, categories:[{id:'extensions', count:3, bytes:500}], excluded:2 };
          case 'backup_run_now': return { state:'success', excluded:1 };
          case 'backup_list': return { items:[{ snapshotId:'entry', size:4096 }] };
          case 'backup_begin_auth':
            if (args.device !== true) throw Error('unexpected redirect login');
            return { attemptId:'a' + ++attempts, userCode:'BAIDU-' + attempts, retryAfterMs:5000, deviceCode:'never-render' };
          case 'backup_open_auth': case 'backup_cancel_auth': return;
          case 'backup_poll_auth':
            if (window.retryLogin && args.attemptId === 'a1') {
              const count = window.calls.filter(([c]) => c === 'backup_poll_auth').length;
              if (count < 3) return { linked:false, state:'pending', verifying:true, retryAfterMs:count === 1 ? 20000 : 1000 };
            } else if (args.attemptId !== 'a2') throw Error('unexpected attempt');
            linked = true;
            return { linked };
          case 'backup_import_login': linked = !window.keysOnly; return { linked, accessToken:'never-render' };
          case 'backup_add_folder': options.folders.push('/chosen/用户数据'); return true;
          case 'backup_remove_folder': options.folders.splice(args.index,1); return;
          case 'backup_set_options': Object.assign(options,args); return;
          default: throw Error(cmd);
        }
      };
      await window.__sidex_commandService.executeCommand('sidex.backup.open');
    });
    const box = page.locator('#section-backup');
    const button = name => box.getByRole('button', {name,exact:true});
    await button('登录百度网盘').waitFor();
    await check({page, box, button});
  } finally { await browser.close(); }
}

async function checkButtons(root) {
  const problems = await root.evaluate(panel => {
    // Sample the computed colors, including color-mix(), in sRGB.
    const context = document.createElement('canvas').getContext('2d', {willReadFrequently:true});
    const surface = getComputedStyle(panel).getPropertyValue('--vscode-sideBar-background');
    function paint(color) {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [r,g,b] = context.getImageData(0,0,1,1).data;
      const linear = v => v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4;
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    }
    const errors = [];
    if (panel.scrollWidth > panel.clientWidth) errors.push('horizontal overflow');
    for (const b of panel.querySelectorAll('button')) {
      if (!b.getClientRects().length) continue;
      const style = getComputedStyle(b);
      paint(surface);
      const bg = paint(style.backgroundColor);
      const fg = paint(style.webkitTextFillColor || style.color);
      const contrast = (Math.max(fg,bg) + 0.05) / (Math.min(fg,bg) + 0.05);
      if (contrast < 4.5 || style.opacity !== '1' || parseFloat(style.fontSize) < 13 ||
          b.offsetHeight < 32 || b.scrollWidth > b.clientWidth || b.scrollHeight > b.clientHeight) {
        errors.push([b.textContent, style.fontSize, b.offsetHeight, style.opacity, contrast]);
      }
    }
    return errors;
  });
  expect(problems).toEqual([]);
}

test('backup buttons remain legible in dark, light and narrow layouts', () => withBackup(async ({page, box, button}) => {
  expect(await button('立即备份').isDisabled()).toBe(true);
  await box.locator('summary').click();
  await page.addStyleTag({content: `
    #section-backup button { transition: none; }
    #section-backup {
      --vscode-foreground: #abb2bf;
      --vscode-sideBar-background: #21252b;
      --vscode-button-background: #0e639c;
      --vscode-button-foreground: white;
    }
  `});
  await checkButtons(box);
  await page.addStyleTag({content: `
    #section-backup {
      width: 340px;
      --vscode-foreground: #333;
      --vscode-sideBar-background: #f3f3f3;
      --vscode-button-background: #005fb8;
    }
  `});
  await checkButtons(box);
  await button('登录百度网盘').focus();
  await page.keyboard.press('Tab');
  expect(await box.locator('button:focus-visible').count()).toBe(1);
}),60000);

test('returning from Baidu verifies the same attempt and hides sign-in once linked', () => withBackup(async ({page, box, button}) => {
    await page.evaluate(() => { window.retryLogin = true; });
    await box.getByLabel('应用目录名（可选）').fill(' 编辑器配置 ',{timeout:3000});
    await button('保存应用目录').click();
    await page.waitForFunction(() => window.calls.some(([cmd,args]) => cmd === 'backup_configure_app' && args.appName === '编辑器配置'), null, {timeout:3000});
    await button('登录百度网盘').click({timeout:4000});
    const dialog = page.getByRole('dialog', {name:'登录百度网盘'});
    await dialog.getByText('BAIDU-1', {exact:true}).waitFor({timeout:4000});
    expect(await dialog.textContent()).toContain('/apps/编辑器配置');
    await dialog.getByRole('button',{name:'打开百度授权页'}).click();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await dialog.getByText(/已收到百度授权，正在验证账号/).waitFor({timeout:3000});
    expect(await dialog.textContent()).not.toContain('BAIDU-1');
    await dialog.getByRole('button',{name:'已授权，检查连接'}).click({timeout:3000});
    await box.getByText(/已连接/).first().waitFor({timeout:4000});
    expect(await button('登录百度网盘').isVisible()).toBe(false);
    expect(await box.locator('summary').isVisible()).toBe(false);
    expect(await button('退出登录').isEnabled()).toBe(true);
    expect(await page.evaluate(() => window.calls.filter(([c]) => c === 'backup_poll_auth' || c === 'backup_cancel_auth')))
      .toEqual(Array(3).fill(['backup_poll_auth',{attemptId:'a1'}]));
}),60000);

test('Baidu backup uses native pickers and saves the chosen scope and minute interval', () => withBackup(async ({page, box, button}) => {
    await button('登录百度网盘').click({timeout:4000});
    const dialog = page.getByRole('dialog', {name:'登录百度网盘'});
    await dialog.getByText('BAIDU-1', {exact:true}).waitFor({timeout:4000});
    await checkButtons(dialog);
    expect(await dialog.textContent()).not.toContain('never-render');
    expect(await dialog.textContent()).toContain('应用目录');
    await dialog.getByRole('button',{name:'打开百度授权页'}).click();
    await page.waitForFunction(() => window.calls.some(([c,a]) => c === 'backup_open_auth' && a.attemptId === 'a1'));
    await dialog.getByRole('button',{name:'取消登录'}).click();
    await page.waitForFunction(() => window.calls.some(([c,a]) => c === 'backup_cancel_auth' && a.attemptId === 'a1'));
    await page.evaluate(() => { window.keysOnly = true; });
    await button('选择配置文件登录').click({timeout:3000});
    await dialog.getByText('BAIDU-2', {exact:true}).waitFor({timeout:4000});
    await dialog.getByRole('button',{name:'打开百度授权页'}).click();
    await box.getByText(/已连接/).first().waitFor({timeout:9000});
    expect(await page.evaluate(() => window.calls.filter(([c]) => c === 'backup_poll_auth')))
      .toEqual([['backup_poll_auth',{attemptId:'a2'}]]);
    await page.evaluate(() => { window.keysOnly = false; });
    page.once('dialog', d => d.accept());
    await button('选择配置文件登录').click({timeout:3000});
    await page.waitForFunction(() => window.calls.filter(([c])=>c==='backup_import_login').length === 2);
    expect(await page.evaluate(() => window.calls.filter(([c]) => c === 'backup_begin_auth').length)).toBe(2);
    await box.getByText(/已连接/).first().waitFor({timeout:3000});
    expect(await box.textContent()).not.toContain('never-render');
    await button('添加文件夹').click();
    await box.getByText('/chosen/用户数据', {exact:true}).waitFor();
    await checkButtons(box);
    const interval = box.getByRole('spinbutton');
    await interval.fill('0');
    await button('保存范围和频率').click();
    expect(await page.evaluate(() => window.calls.some(([c])=>c==='backup_set_options'))).toBe(false);
    await interval.fill('37');
    await box.getByRole('checkbox',{name:/所有扩展/}).uncheck();
    await button('保存范围和频率').click();
    await page.waitForFunction(() => window.calls.some(([c])=>c==='backup_set_options'));
    expect(await page.evaluate(() => window.calls.find(([c])=>c==='backup_set_options')[1]))
      .toEqual({settings:true,extensions:false,intervalMinutes:37});
    await button('移除').click();
    await box.getByText('/chosen/用户数据', {exact:true}).waitFor({state:'detached'});
    await button('查看历史备份').click();
    await button('恢复').waitFor();
    await checkButtons(box);
}),60000);

test('backup scope and manual upload show how many entries were skipped', () => withBackup(async ({box, button}) => {
  await button('选择配置文件登录').click();
  await box.getByText(/已连接/).first().waitFor();
  await button('查看备份范围').click();
  await box.getByText(/扩展 3 项.*已跳过 2 项/).waitFor({timeout:3000});
  await button('立即备份').click();
  await box.getByText(/备份已加密上传.*已跳过 1 项/).waitFor({timeout:3000});
}),60000);

test('cloud backup switches providers, clears credentials and retains the Baidu login UI', () => withBackup(async ({page, box, button}) => {
  const select = box.getByRole('combobox', { name:'备份服务' });
  await select.waitFor({timeout:3000});
  expect(await select.locator('option').allTextContents()).toEqual(['百度网盘','123 云盘','坚果云','群晖 NAS','自定义 WebDAV']);
  const endpoint = box.getByLabel('WebDAV 地址', {exact:true});
  const password = box.getByLabel('应用密码', {exact:true});
  for (const [provider, url] of [['123pan','https://webdav.123pan.cn/webdav/'],['jianguoyun','https://dav.jianguoyun.com/dav/']]) {
    await select.selectOption(provider);
    await endpoint.waitFor({timeout:3000});
    expect(await endpoint.inputValue()).toBe(url);
    expect(await endpoint.isEditable()).toBe(false);
    expect(await button('登录百度网盘').isVisible()).toBe(false);
    expect(await password.inputValue()).toBe('');
    await password.fill('clear-on-switch');
  }
  await select.selectOption('synology');
  expect(await endpoint.isEditable()).toBe(true);
  await select.selectOption('webdav');
  await endpoint.fill('https://nas.example/dav/');
  await box.getByLabel('WebDAV 账号').fill('user');
  await password.fill('app-secret');
  await button('验证并连接').click();
  await box.getByText(/已连接.*自定义 WebDAV/).first().waitFor({timeout:3000});
  expect(await password.inputValue()).toBe('');
  expect(await page.evaluate(() => window.calls.find(([c])=>c==='backup_connect_webdav')[1]))
    .toEqual({provider:'webdav',endpoint:'https://nas.example/dav/',username:'user',password:'app-secret'});
  await button('立即备份').click();
  await box.getByText(/备份已加密上传.*自定义 WebDAV/).waitFor({timeout:3000});
  await button('查看历史备份').click();
  await button('恢复').waitFor({timeout:3000});
  await select.selectOption('baidu');
  await button('登录百度网盘').waitFor({timeout:3000});
  expect(await button('恢复').count()).toBe(0);
  expect(await endpoint.isVisible()).toBe(false);
}),60000);

test('refresh reads status once and recovers after a stalled or late native response', () => withBackup(async ({page, box, button}) => {
  const refresh = button('刷新状态');
  await box.getByText(/请先登录百度网盘/).first().waitFor();
  await page.evaluate(() => { window.calls.length = 0; });
  await refresh.click();
  await box.getByText(/请先登录百度网盘/).first().waitFor();
  expect(await page.evaluate(() => window.calls.filter(([c]) => c === 'backup_status').length)).toBe(1);

  await page.evaluate(() => { window.stallStatus = true; });
  await refresh.click();
  expect(await refresh.isDisabled()).toBe(true);
  await box.getByText(/状态.*超时/).first().waitFor({timeout:12000});
  expect(await refresh.isEnabled()).toBe(true);
  await page.evaluate(() => { window.stallStatus = false; });
  await refresh.click();
  await box.getByText(/请先登录百度网盘/).first().waitFor({timeout:2000});
  await page.evaluate(() => window.resumeStatus({provider:'webdav', linked:true, accountLabel:'obsolete'}));
  expect(await box.getByRole('combobox', { name:'备份服务' }).inputValue()).toBe('baidu');
  expect(await box.innerText()).not.toContain('obsolete');
  await button('选择配置文件登录').click();
  await box.getByText(/已连接/).first().waitFor({timeout:2000});
}),60000);

test('locked backup credentials require a separate explicit action and a denied read can be retried', () => withBackup(async ({page, box, button}) => {
  await box.getByText(/请先登录百度网盘/).first().waitFor();
  await page.evaluate(() => { window.locked = true; });
  await button('刷新状态').click();
  const unlock = button('解锁备份凭据');
  await unlock.waitFor({timeout:2000});
  expect(await page.evaluate(() => window.calls.some(([cmd,args]) => cmd === 'backup_status' && args?.unlock))).toBe(false);
  await unlock.click();
  await box.getByText(/未能解锁/).first().waitFor({timeout:2000});
  await page.evaluate(() => { window.allowUnlock = true; });
  await unlock.click();
  await box.getByText(/已连接/).first().waitFor({timeout:2000});
  expect(await unlock.isVisible()).toBe(false);
  expect(await button('立即备份').isEnabled()).toBe(true);
}),60000);

test('history retention validates counts and saves zero for unlimited', () => withBackup(async ({page, box, button}) => {
  const count = box.getByLabel(/历史备份保留数量/);
  expect(await count.count()).toBe(1);
  for (const invalid of ['-1', '1.5', '', '1001']) {
    await count.fill(invalid);
    await button('保存范围和频率').click();
  }
  expect(await page.evaluate(() => window.calls.some(([c]) => c === 'backup_set_options'))).toBe(false);
  for (const n of [2, 0]) {
    await count.fill(String(n));
    await button('保存范围和频率').click();
    await page.waitForFunction(n => window.calls.some(([c, a]) => c === 'backup_set_options' && a.retentionCount === n), n);
    expect(await count.inputValue()).toBe(String(n));
  }
}));
