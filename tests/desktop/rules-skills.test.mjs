// Run after bun run build. Keep the workbench editor and settings UI real, stub only native I/O.
import { expect, test } from 'bun:test';
import { chromium } from 'playwright';
import { installDesktop } from './workbench.mjs';

async function withCustomizations(check, project = '/project 示例') {
  const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined});
  try {
    const page = await browser.newPage({viewport:{width:1320,height:900}});
    const origin = 'https://tauri.localhost/';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (!url.href.startsWith(origin)) return route.abort();
      return route.fulfill({path:'dist' + (url.pathname === '/' ? '/index.html' : url.pathname)}).catch(() => route.abort());
    });
    await page.addInitScript(installDesktop, {
      folder:project, files:[], launches:project ? [{path:project,isDirectory:true}] : []
    });
    await page.addInitScript(root => {
      const native = window.__TAURI_INTERNALS__.invoke;
      const files = window.customizations = {
        '/Users/demo/.sidex/skills/existing/SKILL.md':'# Existing skill',
        '/Users/demo/.sidex/rules/已有规则.mdc':'# Existing rule'
      };
      const directories = new Set(['/Users/demo','/Users/demo/.sidex','/Users/demo/.sidex/skills',
        '/Users/demo/.sidex/rules','/Users/demo/.sidex/skills/existing']);
      const encode = data => new TextEncoder().encode(data);
      window.writes = [];
      window.__TAURI_INTERNALS__.invoke = async (cmd,args = {},options) => {
        if (cmd === 'get_os_info') return {platform:'macos',homedir:'/Users/demo'};
        if (cmd === 'get_env' && args.key === 'SIDEX_HOME') return null;
        const path = args.path ?? decodeURIComponent(options?.headers?.['x-sidex-path'] ?? '');
        if (!path.includes('.sidex/') && !path.endsWith('/.sidex')) return native(cmd,args,options);
        if (cmd === 'exists') return directories.has(path) || path in files;
        if (cmd === 'stat') {
          if (!directories.has(path) && !(path in files)) throw Error('ENOENT');
          return {is_dir:directories.has(path),is_file:path in files,size:encode(files[path] ?? '').length,modified:1700000000};
        }
        if (cmd === 'mkdir') {
          if (!path.startsWith('/Users/demo/.sidex') && !(root && path.startsWith(root+'/.sidex'))) throw Error('Wrong root');
          directories.add(path);
          return;
        }
        if (cmd === 'read_dir') {
          if (!directories.has(path)) throw Error('ENOENT');
          return [...directories,...Object.keys(files)].filter(p=>p.slice(0,p.lastIndexOf('/'))===path)
            .map(p=>({path:p,name:p.slice(p.lastIndexOf('/')+1),is_dir:directories.has(p),is_file:p in files}));
        }
        if (cmd === 'write_file' || cmd === 'write_file_binary') {
          const content = cmd === 'write_file' ? args.content : new TextDecoder().decode(args);
          if (typeof content !== 'string') throw Error('Missing content');
          if (!directories.has(path.slice(0,path.lastIndexOf('/')))) throw Error('Missing directory');
          if (window.denyWrite) throw Error('Permission denied');
          window.writes.push(path);
          files[path] = content;
          return;
        }
        if (cmd === 'read_file_binary' || cmd === 'read_file_chunk') {
          if (!(path in files)) throw Error('ENOENT');
          return encode(files[path]).slice(args.offset || 0).buffer;
        }
        return native(cmd,args,options);
      };
    },project);
    await page.goto(origin,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(() => window.__sidex_commandService);
    const section = page.locator('#section-rules');
    const button = name => section.getByRole('button',{name,exact:true});
    const open = async () => {
      await page.evaluate(() => window.__sidex_commandService.executeCommand('sidex.backup.open'));
      await page.locator('.sidex-settings-nav-item[data-id="rules"]').click();
      await button('New Rule').waitFor();
    };
    const editor = async () => {
      await section.waitFor({state:'hidden',timeout:4500});
      return page.evaluate(() => {
        const model = window.__sidex_editorService.activeTextEditorControl.getModel();
        return {path:model.uri.fsPath,content:model.getValue()};
      });
    };
    await open();
    await check({page,section,open,button,editor});
  } finally { await browser.close(); }
}

test('New Rule opens an editable project file and Edit reopens the saved rule', () => withCustomizations(async ({page,section,open,button,editor}) => {
  await button('New Rule').click();
  const rule = await editor();
  expect(rule.path).toMatch(/^\/project 示例\/\.sidex\/rules\/[^/]+\.md$/);
  expect(rule.content).toContain('description:');
  await page.evaluate(async () => {
    window.__sidex_editorService.activeTextEditorControl.getModel().setValue('# 数字使用十进制\n');
    await window.__sidex_commandService.executeCommand('workbench.action.files.save');
  });
  await page.waitForFunction(path=>window.customizations[path].includes('十进制'),rule.path);
  await open();
  await button('Project').click();
  const name = rule.path.split('/').pop().slice(0,-3);
  await section.getByText(name,{exact:true}).waitFor();
  expect(await section.getByText('已有规则',{exact:true}).count()).toBe(0);
  await page.keyboard.press('Escape');
  await page.evaluate(()=>window.__sidex_commandService.executeCommand('workbench.action.closeActiveEditor'));
  await open();
  await section.locator('.sidex-settings-row').filter({hasText:name}).getByRole('button',{name:'Edit'}).click();
  expect(await editor()).toEqual({path:rule.path,content:'# 数字使用十进制\n'});
}),70000);

test('New Skill respects User scope, surfaces write errors, and edits directory skills', () => withCustomizations(async ({page,section,open,button,editor}) => {
  await button('User').click();
  await page.evaluate(()=>{ window.denyWrite = true; });
  await button('New Skill').click();
  await section.getByText(/Permission denied/).waitFor({timeout:4000});
  expect(await page.evaluate(()=>window.writes)).toEqual([]);
  await page.evaluate(()=>{ window.denyWrite = false; });
  await button('New Skill').click();
  const skill = await editor();
  expect(skill.path).toMatch(/^\/Users\/demo\/\.sidex\/skills\/[^/]+\.md$/);
  expect(skill.content).toContain('user-invocable: true');
  await open();
  await section.getByText(skill.path.split('/').pop().slice(0,-3),{exact:true}).waitFor();
  await section.locator('.sidex-settings-row').filter({hasText:'existing'}).getByRole('button',{name:'Edit'}).click();
  expect((await editor()).path).toBe('/Users/demo/.sidex/skills/existing/SKILL.md');
  await open();
  await button('New Skill').click();
  expect((await editor()).path).toMatch(/^\/project 示例\/\.sidex\/skills\/[^/]+\.md$/);
}),70000);

test('no project never writes to the process working directory, and User rules still work', () => withCustomizations(async ({page,section,button,editor}) => {
  await button('Project').click();
  await button('New Rule').click();
  await section.getByText(/open a folder/i).waitFor({timeout:4000});
  expect(await page.evaluate(()=>window.writes)).toEqual([]);
  await button('User').click();
  await button('New Rule').click();
  expect((await editor()).path).toMatch(/^\/Users\/demo\/\.sidex\/rules\/[^/]+\.md$/);
}, ''),70000);
