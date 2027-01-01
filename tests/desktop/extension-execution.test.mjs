import { test, expect } from 'bun:test';
import { chromium } from 'playwright';
import { fork } from 'node:child_process';
import path from 'node:path';
import { fixture, deadline, stopChild } from '../bun-migration/helpers.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';
import { installDesktop } from './workbench.mjs';

// Launch the packaged Bun worker with a real extension. Only the native APIs and
// the supervisor's WebSocket/child-process transport are supplied by the fixture.
test('desktop replays a live test controller on reconnect and reports a run exactly once', async () => {
  const root = fixture('sidex-tests-');
  const shim = prepareBunVscodeShim();
  let worker, browser, timer, server;
  const errors = [],
    messages = [];
  try {
    root.write(
      'demo/package.json',
      JSON.stringify({
        publisher: 'example',
        name: 'demo',
        version: '1.0.0',
        main: 'index.cjs',
        activationEvents: ['*']
      })
    );
    root.write(
      'demo/index.cjs',
      `
      const v = require('vscode');
      exports.activate = context => {
        const review = v.comments.createCommentController('demo', 'Review');
        const file = v.Uri.file('/example/demo.ts');
        review.createCommentThread(file, new v.Range(0, 0, 0, 1), [{ body: 'Desktop review', author: {name:'Demo'} }]);
        const scm = v.scm.createSourceControl('example', 'Example', v.Uri.file('/example'));
        scm.createResourceGroup('changed', 'Demo changes').resourceStates = [{resourceUri: file}];
        const auth = v.authentication.registerAuthenticationProvider('demoAuth','Demo Auth', {getSessions: async () => []});
        context.subscriptions.push(review, scm, auth);
        const c = v.tests.createTestController('example.demo', 'Demo tests');
        const item = c.createTestItem('first', 'First desktop test');
        c.items.add(item);
        c.createRunProfile('Run', v.TestRunProfileKind.Run, req => {
          const run = c.createTestRun(req, 'Live');
          run.started(item);
          run.appendOutput('wire output');
          run.passed(item, 4);
          run.end();
        }, true);
        context.subscriptions.push(c);
        context.subscriptions.push(v.tasks.registerTaskProvider('example', {
          provideTasks:()=>[new v.Task({type:'example'}, v.TaskScope.Workspace, 'Build','Test',new v.ProcessExecution('sample'))],
        }));
        context.subscriptions.push(v.debug.registerDebugAdapterDescriptorFactory('example', {
          createDebugAdapterDescriptor: () => new v.DebugAdapterServer(1234),
        }));
      };
    `
    );
    const extensions = [{ extensionLocation: { scheme: 'file', path: path.join(root.root, 'demo') } }];
    const init = root.write('init.json', JSON.stringify({ extensions }));
    worker = fork(path.resolve('src-tauri/extension-host/host.cjs'), ['--type=extensionHost'], {
      cwd: root.root,
      execArgv: ['--no-install'],
      serialization: 'json',
      silent: true,
      env: {
        ...process.env,
        SIDEX_EXTENSION_HOST: 'true',
        SIDEX_INIT_DATA_FILE: init,
        SIDEX_SUPERVISOR_PID: String(process.pid),
        SIDEX_BUN_SHIM_DIR: shim.root,
        NODE_PATH: shim.modules,
        SIDEX_USER_DATA_DIR: root.root,
        SIDEX_GLOBAL_STORAGE_DIR: root.root
      }
    });
    worker.stderr.on('data', data => errors.push(String(data)));
    timer = setInterval(() => {
      if (worker.connected) worker.send({ type: 'sidex:supervisor-heartbeat' });
    }, 250);
    const ready = Promise.withResolvers();
    let client;
    worker.on('message', m => {
      if (m.type === 'VSCODE_EXTHOST_IPC_READY') ready.resolve();
      const reply = m.reply ?? m.event;
      if (!reply) return;
      messages.push(reply);
      if (client?.readyState === 1) client.send(JSON.stringify(reply));
    });
    await deadline(ready.promise, 'worker startup', 4500);
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, s) {
        if (s.upgrade(req)) return;
        const file = new URL(req.url).pathname;
        return new Response(Bun.file('dist' + (file === '/' ? '/index.html' : file)));
      },
      websocket: {
        open(ws) {
          client = ws;
          ws.send(JSON.stringify({ type: 'sidex:handshake', extensions: [], extensionCount: 1 }));
        },
        message(_ws, data) {
          worker.send(JSON.parse(data));
        }
      }
    });
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM_PATH || Bun.which('chromium') || undefined
    });
    const page = await browser.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', msg => {
      if (/err|failed|execution|[Ee]xtHost|handshake/i.test(msg.text())) errors.push(msg.text().slice(0, 350));
    });
    await page.route('**/*', r => (r.request().url().startsWith(server.url.href) ? r.continue() : r.abort()));
    const file = '/example/demo.ts';
    await page.addInitScript(installDesktop, {
      folder: '/example',
      files: [file],
      launches: [
        { path: '/example', isDirectory: true },
        { path: file, isDirectory: false }
      ]
    });
    await page.addInitScript(
      endpoint => {
        const call = window.__TAURI_INTERNALS__.invoke;
        window.__TAURI_INTERNALS__.invoke = (cmd, args, opts) =>
          cmd === 'extension_platform_bootstrap'
            ? { runtime: { engine: 'bun' }, transport: { kind: 'websocket', endpoint }, extensions: [] }
            : call(cmd, args, opts);
      },
      'ws://127.0.0.1:' + server.port + '/'
    );
    const command = id => page.evaluate(id => window.__sidex_commandService.executeCommand(id), id);
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await page.reload({ waitUntil: 'domcontentloaded' });
      else await page.goto(server.url.href, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!window.__sidex_commandService, null, { timeout: 8000 });
      await page.waitForFunction(
        () => window.__sidex_editorService?.activeEditor?.resource?.path === '/example/demo.ts',
        null,
        { timeout: 10000 }
      );
      await page.waitForSelector('.sidex-chat-bubble', { timeout: 10000 });
      await command('workbench.view.extension.test');
      await page.getByText('First desktop test', { exact: false }).first().waitFor({ timeout: 7500 });
    }
    await deadline(command('testing.runAll'), 'test execution', 6500);
    await page.locator('.sidebar .codicon-testing-passed-icon').first().waitFor({ timeout: 4000 });
    expect(messages.filter(m => m.action === 'testEnd')).toHaveLength(1);
    expect(messages.find(m => m.action === 'testOutput')?.output).toBe('wire output');
    const providers = messages.filter(m => m.result?.workbenchProviders).at(-1).result.workbenchProviders;
    expect(providers.map(p => p.kind).sort()).toEqual(['auth', 'comments', 'scm']);
    const pick = command('sidex.comments.show');
    await page.locator('.quick-input-widget').getByText('Desktop review', {exact: false}).first().waitFor({timeout: 4000});
    await page.keyboard.press('Escape');
    await pick;
    await command('workbench.view.scm');
    await page.locator('.sidebar').getByText('Demo changes', {exact: false}).first().waitFor({timeout: 5000});
    const live = messages.filter(m => m.result?.executionRegistrations).at(-1).result.executionRegistrations;
    expect(live.map(e => e.action).sort()).toEqual(['debugFactory', 'taskProvider', 'testController']);
  } catch (error) {
    console.error(
      errors.filter(e => !e.includes('builtin')).slice(-32),
      messages.filter(m => m.type === 'extensionExecution' || m.error).map(m => m.action || m.error)
    );
    throw error;
  } finally {
    clearInterval(timer);
    await browser?.close();
    server?.stop(true);
    if (worker) await stopChild(worker);
    cleanupBunVscodeShim(shim.root);
    root.dispose();
  }
}, 35000);
