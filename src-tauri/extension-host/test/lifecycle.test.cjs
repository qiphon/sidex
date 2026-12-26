'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');

async function fixture(t, extensions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-lifecycle-'));
  const source = path.join(__dirname, '..');
  for (const file of fs.readdirSync(source).filter(file => file.endsWith('.cjs'))) {
    fs.copyFileSync(path.join(source, file), path.join(root, file));
  }
  function install(name, manifest, body = '') {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const pkg = { publisher: 'probe', name, version: '1.0.0', main: './entry.js', ...manifest };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
    const prelude = pkg.type === 'module' ? "import api from 'vscode';" : "const api = require('vscode');";
    fs.writeFileSync(path.join(dir, 'entry.js'), prelude + '\n' + body);
    return dir;
  }
  const init = Object.entries(extensions).map(([name, [manifest, body]]) => ({
    extensionLocation: { path: install(name, manifest, body) },
  }));
  const child = fork(path.join(root, 'host.cjs'), [], {
    cwd: root,
    env: {
      ...process.env, HOME: root, USERPROFILE: root, SIDEX_EXTENSION_HOST: 'true',
      SIDEX_GLOBAL_STORAGE_DIR: path.join(root, 'globalStorage'),
      SIDEX_INIT_DATA_FILE: '', SIDEX_INIT_DATA: JSON.stringify({ extensions: init }),
    }
  });
  t.after(async () => {
    if (child.connected) {
      const exit = once(child, 'exit');
      child.disconnect();
      await exit;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  let id = 0;
  const pending = new Map();
  const events = [];
  child.on('message', msg => {
    const reply = msg.reply ?? msg.event;
    if (!reply) return;
    if (reply.type) events.push(reply);
    if (pending.has(reply.id)) {
      pending.get(reply.id)(reply);
      pending.delete(reply.id);
    }
  });
  const send = (type, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timeout = setTimeout(() => reject(new Error('Timeout: ' + type)), 20000);
    pending.set(requestId, reply => {
      clearTimeout(timeout);
      if (reply.error) reject(new Error(reply.error));
      else resolve(reply.result);
    });
    child.send({ id: requestId, type, params });
  });
  const active = async () => (await send('listExtensions')).filter(e => e.activated).map(e => e.id);
  return { install, root, send, active, events };
}

test('initialize gates startup, command/language/view contributions are lazy, browser-only stays outside Node', async t => {
  const { send, active, events } = await fixture(t, {
    eager: [{ activationEvents: ['*'] }],
    startup: [{ activationEvents: ['onStartupFinished'] }],
    language: [{ contributes: { languages: [{ id: 'rust' }] } }],
    command: [{ contributes: { commands: [{ command: 'probe.show' }] } },
      "exports.activate = async () => { await new Promise(r => setTimeout(r, 150)); api.commands.registerCommand('probe.show', () => 42); }"],
    view: [{ contributes: { views: { explorer: [{ id: 'probe.view' }] } } }],
    web: [{ main: undefined, browser: './entry.js', activationEvents: ['*'] }],
  });
  assert.deepEqual(await active(), []);
  await send('initialize', { isTrusted: true });
  await send('activateByEvent', { event: '*' });
  assert.deepEqual(await active(), ['probe.eager']);
  assert.ok(events.some(e => e.type === 'manifestCommands' && e.commands.includes('probe.show')));
  assert.equal(await send('executeCommand', { command: 'probe.show' }), 42);
  await send('documentOpened', { uri: 'file:///x.rs', languageId: 'rust' });
  await send('activateByEvent', { event: 'onView:probe.view' });
  assert.deepEqual(await active(), ['probe.eager', 'probe.language', 'probe.command', 'probe.view']);
  await send('editorsDelta');
  await send('activateByEvent', { event: 'onStartupFinished' });
  assert.ok((await active()).includes('probe.startup'));
  assert.ok(!(await send('listExtensions')).some(e => e.id === 'probe.web'));
});

test('dependency graph activation waits, shares a single operation, and detects failures', async t => {
  const { send, events } = await fixture(t, {
    dependent: [{ extensionDependencies: ['PROBE.api'] }, `
      exports.activate = async () => {
        const dep = api.extensions.getExtension('probe.api');
        if (!dep.isActive || (await dep.activate()).answer !== 42) throw Error('dependency not ready');
        if (await api.extensions.getExtension('probe.extra').activate() !== 43) throw Error('activate did not return exports');
      };`],
    api: [{}, 'exports.activate = async () => { await new Promise(r => setTimeout(r, 20)); return { answer: 42 }; }'],
    extra: [{}, 'exports.activate = () => 43;'],
    missing: [{ extensionDependencies: ['probe.unknown'] }],
    cycle: [{ extensionDependencies: ['probe.loop'] }],
    loop: [{ extensionDependencies: ['probe.cycle'] }],
  });
  await send('initialize', { isTrusted: true });
  const activate = name => send('activateExtension', { extensionId: 'probe.' + name });
  await Promise.all([activate('dependent'), activate('dependent')]);
  assert.deepEqual(events.filter(e => e.type === 'extensionActivated').map(e => e.extensionId),
    ['probe.api', 'probe.extra', 'probe.dependent']);
  await assert.rejects(activate('missing'), /Missing extension dependency/);
  await assert.rejects(activate('loop'), /Circular extension dependency/);
});

test('workspace trust and enablement prevent activation until permitted', async t => {
  const { send, active } = await fixture(t, {
    restricted: [{ activationEvents: ['*'] }],
    disabled: [{ activationEvents: ['*'] }],
    limited: [{ activationEvents: ['*'], capabilities: { untrustedWorkspaces: { supported: 'limited' } } },
      "exports.activate = () => api.commands.registerCommand('probe.trust', () => api.workspace.isTrusted);"],
  });
  await send('setDisabledExtensions', { extensionIds: ['probe.disabled'] });
  await send('initialize', { isTrusted: false });
  assert.equal(await send('executeCommand', { command: 'probe.trust' }), false);
  assert.deepEqual(await active(), ['probe.limited']);
  await send('workspaceTrustChanged', { isTrusted: true });
  await send('activateByEvent', { event: '*' });
  assert.equal(await send('executeCommand', { command: 'probe.trust' }), true);
  assert.deepEqual(await active(), ['probe.restricted', 'probe.limited']);
  await send('setDisabledExtensions', { extensionIds: ['probe.limited'] });
  await send('activateByEvent', { event: '*' });
  assert.deepEqual(await active(), ['probe.restricted', 'probe.disabled']);
  await send('workspaceTrustChanged', { isTrusted: false });
  assert.deepEqual(await active(), []);
});

test('hot replacement clears the module cache, awaits deactivate and disposes registrations', async t => {
  const body = version => `
    const fs = require('fs');
    exports.activate = ctx => {
      api.commands.registerCommand('probe.version', () => ${version});
      ctx.subscriptions.push({ dispose() { fs.appendFileSync('log', 'dispose '); } });
      return { custom: true };
    };
    exports.deactivate = async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      fs.appendFileSync('log', 'deactivate ');
    };`;
  const manifest = { activationEvents: ['onCommand:probe.version'] };
  const { send, install, root } = await fixture(t, { version: [manifest, body(1)] });
  await send('initialize', { isTrusted: true });
  const getVersion = () => send('executeCommand', { command: 'probe.version' });
  assert.equal(await getVersion(), 1);
  const extensionPath = install('version', { ...manifest, version: '2.0.0' }, body(2));
  await send('loadExtension', { extensionPath });
  assert.equal(await getVersion(), 2);
  await send('unloadExtension', { extensionId: 'probe.version' });
  assert.equal(fs.readFileSync(path.join(root, 'log'), 'utf8'), 'deactivate dispose deactivate dispose ');
  await assert.rejects(getVersion(), /unknown command/);
});

test('language model providers expose token counts, streaming parts and cancellable tools', async t => {
  const { send, events } = await fixture(t, {
    models: [{ contributes: {
      commands: [{ command: 'probe.chat' }],
      languageModelChatProviders: [{ vendor: 'probe' }],
      languageModelTools: [{ name: 'probe.tool', modelDescription: 'Echo text' }],
      mcpServerDefinitionProviders: [{ id: 'probe.mcp' }],
    } }, `
      exports.activate = () => {
        api.lm.registerLanguageModelChatProvider('probe', {
          provideLanguageModelChatInformation() { return [{ id: 'test', name: 'Test', family: 'probe', version: '1' }]; },
          async provideLanguageModelChatResponse(model, messages, options, progress) {
            progress.report(new api.LanguageModelTextPart(messages[0].content[0].value));
            await new Promise(resolve => setTimeout(resolve, 10));
            progress.report(new api.LanguageModelDataPart(new Uint8Array(), 'image/png'));
            progress.report(new api.LanguageModelTextPart('!'));
          },
          async provideTokenCount(model, value) { return value.length; },
        });
        api.lm.registerTool('probe.tool', {
          invoke(options) { return new api.LanguageModelToolResult([new api.LanguageModelTextPart(options.input.text)]); },
        });
        api.lm.registerMcpServerDefinitionProvider('probe.mcp', {
          provideMcpServerDefinitions() {
            return [new api.McpStdioServerDefinition('Sample', 'example', [], { CUSTOM: 'private' })];
          },
        });
        api.commands.registerCommand('probe.chat', async () => {
          const [model] = await api.lm.selectChatModels({ family: 'probe' });
          const reply = await model.sendRequest([api.LanguageModelChatMessage.User('hello')]);
          let text = '', count = 0;
          for await (const part of reply.stream) count++;
          for await (const chunk of reply.text) text += chunk;
          const result = await api.lm.invokeTool('probe.tool', { input: { text } });
          const source = new api.CancellationTokenSource();
          source.cancel();
          let cancelled = false;
          try { await api.lm.invokeTool('probe.tool', { input: {} }, source.token); }
          catch (e) { cancelled = e instanceof api.CancellationError; }
          return [result.content[0].value, count, await model.countTokens(text), api.lm.tools[0].description, cancelled];
        });
      };
    `],
  });
  await send('initialize', { isTrusted: true });
  await send('discoverMcpServers');
  assert.deepEqual(await send('executeCommand', { command: 'probe.chat' }), ['hello!', 3, 6, 'Echo text', true]);
  const published = events.find(e => e.type === 'mcpDefinitions');
  assert.deepEqual(published.servers, [{ label: 'Sample', transport: 'stdio' }]);
  await send('unloadExtension', { extensionId: 'probe.models' });
  assert.deepEqual(events.filter(e => e.type === 'mcpDefinitions').at(-1).servers, []);
});

test('authentication account listing activates the provider, deduplicates and keeps tokens private', async t => {
  const { send } = await fixture(t, {
    login: [{ contributes: { authentication: [{ id: 'sample', label: 'Sample' }] } }, `
      exports.activate = () => api.authentication.registerAuthenticationProvider('sample', 'Sample', {
        getSessions() { return [1, 2].map(id => ({ id, accessToken: 'private', account: { id: 'a', label: 'Test' } })); },
      });
    `],
    client: [{ activationEvents: ['onCommand:probe.accounts'] },
      "exports.activate = () => api.commands.registerCommand('probe.accounts', () => api.authentication.getAccounts('sample'));"],
  });
  await send('initialize', { isTrusted: true });
  assert.deepEqual(await send('executeCommand', { command: 'probe.accounts' }), [{ id: 'a', label: 'Test' }]);
});

test('ESM hot replacement reloads the entry point at the same path', async t => {
  const manifest = { type: 'module', activationEvents: ['onCommand:probe.module'] };
  const body = value => "export function activate() { api.commands.registerCommand('probe.module', () => " + value + "); }";
  const { send, install } = await fixture(t, { module: [manifest, body(1)] });
  await send('initialize', { isTrusted: true });
  const get = () => send('executeCommand', { command: 'probe.module' });
  assert.equal(await get(), 1);
  const extensionPath = install('module', { ...manifest, version: '2.0.0' }, body(2));
  await send('loadExtension', { extensionPath });
  assert.equal(await get(), 2);
});

test('command arguments and replies revive nested tagged URIs in both directions', async t => {
  const { send, events } = await fixture(t, {
    uri: [{ activationEvents: ['onCommand:probe.uri'] }, `
      exports.activate = () => api.commands.registerCommand('probe.uri', async input => {
        if (input.plain instanceof api.Uri) throw Error('plain data was converted');
        const uri = input.nested[0].with({ fragment: 'initial' });
        const result = await api.commands.executeCommand('workbench.probe', uri);
        return result.nested[0].with({ fragment: 'done' });
      });`],
  });
  await send('initialize', { isTrusted: true });
  const plain = { scheme: 'file', path: '/test.vsix' };
  const pending = send('executeCommand', { command: 'probe.uri', args: [{ plain, nested: [{ $mid: 1, ...plain }] }] });
  for (let i = 0; !events.some(e => e.command === 'workbench.probe') && i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const call = events.find(e => e.command === 'workbench.probe');
  assert.equal(call.args[0].$mid, 1);
  assert.equal(call.args[0].fragment, 'initial');
  await send('workbenchCommandResult', { reqId: call.reqId, result: { nested: call.args } });
  assert.deepEqual(await pending, { ...call.args[0], fragment: 'done' });
});

test('workspaceContains checks nested globs on older Node runtimes without following links', async t => {
  const { root, send, install, active } = await fixture(t, {
    legacy: [{ activationEvents: ['*'] }, `
      exports.activate = () => {
        require('node:fs').promises.glob = undefined;
        require('node:path').matchesGlob = undefined;
      };`],
  });
  const folder = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(folder, 'src', 'pkg'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(folder, 'src', 'pkg', 'lib1.js'), '');
  fs.writeFileSync(path.join(outside, 'secret.json'), '');
  fs.symlinkSync(outside, path.join(folder, 'linked'), 'junction');
  await send('initialize', { isTrusted: true, workspaceFolders: [path.join(root, 'missing'), folder] });
  await send('activateByEvent', { event: '*' });
  for (const [name, pattern] of [
    ['direct', 'linked/secret.json'], ['glob', '**/secret.json'], ['escape', '../outside/secret.json'],
    ['nested', 'src/**/lib?.js'],
  ]) {
    const extensionPath = install(name, { activationEvents: ['workspaceContains:' + pattern] });
    await send('loadExtension', { extensionPath });
  }
  for (let i = 0; i < 100 && !(await active()).includes('probe.nested'); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(await active(), ['probe.legacy', 'probe.nested']);
});

for (const change of ['workspaceTrustChanged', 'unloadExtension']) {
  test('workspaceContains stops an in-progress scan after ' + change, async t => {
    const { root, send, install, events } = await fixture(t, {
      gate: [{ activationEvents: ['*'], capabilities: { untrustedWorkspaces: { supported: true } } }, `
        exports.activate = () => {
          const fs = require('node:fs').promises;
          const open = fs.opendir;
          let started, resume, done, count = 0;
          const ready = new Promise(resolve => { started = resolve; });
          const blocked = new Promise(resolve => { resume = resolve; });
          const finished = new Promise(resolve => { done = resolve; });
          fs.opendir = async function* (folder) {
            started();
            await blocked;
            try {
              for await (const entry of await open(folder)) { count++; yield entry; }
            } finally { done(count); }
          };
          api.commands.registerCommand('probe.ready', () => ready);
          api.commands.registerCommand('probe.resume', () => { resume(); return finished; });
        };`],
    });
    const folder = path.join(root, 'workspace');
    fs.mkdirSync(folder);
    for (const file of ['first.txt', 'second.txt']) fs.writeFileSync(path.join(folder, file), '');
    await send('initialize', { isTrusted: true, workspaceFolders: [folder] });
    await send('activateByEvent', { event: '*' });
    const extensionPath = install('scan', { activationEvents: ['workspaceContains:**/*.js'] });
    await send('loadExtension', { extensionPath });
    await send('executeCommand', { command: 'probe.ready' });
    await send(change, { isTrusted: false, extensionId: 'probe.scan' });
    assert.equal(await send('executeCommand', { command: 'probe.resume' }), 1);
    assert.ok(!events.some(event => event.type === 'extensionActivated' && event.extensionId === 'probe.scan'));
  });
}
