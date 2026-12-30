// Run after bun run build. Only the native dialog, vault and network boundary are simulated.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

test('Baidu backup uses native pickers and saves the chosen scope and minute interval', async () => {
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
      let linked = false;
      let attempts = 0;
      window.__TAURI_INTERNALS__.invoke = async (cmd, args, ...rest) => {
        if (!cmd.startsWith('backup_')) return orig(cmd,args,...rest);
        window.calls.push([cmd,args]);
        switch (cmd) {
          case 'backup_status': return { linked, authConfigured:true, cloudAvailable:linked, keyConfigured:linked };
          case 'backup_options': return options;
          case 'backup_begin_auth':
            if (args.device !== true) throw Error('unexpected redirect login');
            return { attemptId:'a' + ++attempts, userCode:'BAIDU-' + attempts, retryAfterMs:5000, deviceCode:'never-render' };
          case 'backup_open_auth': case 'backup_cancel_auth': return;
          case 'backup_poll_auth':
            if (args.attemptId !== 'a2') throw Error('unexpected attempt');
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
    await button('登录百度网盘').click({timeout:4000});
    const dialog = page.getByRole('dialog', {name:'登录百度网盘'});
    await dialog.getByText('BAIDU-1', {exact:true}).waitFor({timeout:4000});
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
  } finally { await browser.close(); }
},45000);
