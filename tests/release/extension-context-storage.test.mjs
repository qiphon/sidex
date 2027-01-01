import { test } from 'bun:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-context-'));
  const root = path.join(dir, 'data');
  const ext = path.join(dir, 'installed');
  fs.mkdirSync(root);
  fs.mkdirSync(ext);
  const shim = prepareBunVscodeShim();
  const launch = (fn, env = {}) => {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      const host = require('./src-tauri/extension-host/host.cjs');
      const api = require('vscode');
      const root = ${JSON.stringify(root)};
      const extensionPath = ${JSON.stringify(ext)};
      function initialize(opts = {}) {
        host.handleMessage({type:'initialize', params:{
          windowId:'one', workspaceFolders:['/repo'], workspaceId:'example', profileId:'default',
          isDefaultProfile:true, isTrusted:false, ...opts
        }});
      }
      const create = (id = 'demo.tool') => host._createExtensionContext(id, { extensionPath, manifest:{} });
      try { await (${fn})(); process.exit(0); } catch(e) { console.error(e.stack); process.exit(1); }
      `], {
        env:{ ...process.env, SIDEX_BUN_SHIM_DIR:shim.root, SIDEX_USER_DATA_DIR:root,
          SIDEX_GLOBAL_STORAGE_DIR:path.join(root,'User','globalStorage'), ...env },
        timeout: 5000
      });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  };
  try { run(launch, root, ext); }
  finally {
    cleanupBunVscodeShim(shim.root);
    fs.rmSync(dir, { recursive:true, force:true });
  }
}

test('ExtensionContext persists isolated JSON state across worker restart and profile changes, never writing secrets or installation files', () =>
  fixture((launch, root, ext) => {
    launch(async () => {
      initialize();
      const c = create();
      assert.equal(c.storageUri.fsPath, path.join(root, 'User', 'workspaceStorage', 'example', 'demo.tool'));
      assert.equal(c.globalStorageUri.fsPath, path.join(root, 'User', 'globalStorage', 'demo.tool'));
      assert.ok(c.logUri.fsPath.startsWith(path.join(root, 'logs') + path.sep));
      assert.equal(c.globalStorageUri.fsPath, c.globalStoragePath);
      assert.equal(c.storageUri.fsPath, c.storagePath);
      const state = c.workspaceState;
      await c.secrets.store('token', 'secret-never-serialized');
      await c.globalState.update('version', 'one');
      await Promise.all([state.update('count', 1), state.update('count', 2), state.update('__proto__', {ok:true})]);
      assert.equal(create('other.tool').workspaceState.get('count'), undefined);
      initialize({ workspaceId:'second' });
      assert.equal(state.get('count'), undefined);
      assert.equal(c.globalState.get('version'), 'one');
      await state.update('count', 7);
      initialize({ isDefaultProfile:false, profileId:'other' });
      assert.equal(c.globalState.get('version'), undefined);
      assert.equal(state.get('count'), undefined);
      await c.globalState.update('version', 'two');
    });
    launch(async () => {
      initialize();
      const c = create('Demo.Tool');
      assert.equal(c.workspaceState.get('count'), 2);
      assert.deepEqual(c.workspaceState.get('__proto__'), {ok:true});
      assert.equal(c.globalState.get('version'), 'one');
      await c.workspaceState.update('count', undefined);
      initialize({ workspaceId:'second' });
      assert.equal(c.workspaceState.get('count'), 7);
      initialize({ isDefaultProfile:false, profileId:'other' });
      assert.equal(c.globalState.get('version'), 'two');
    });
    launch(async () => {
      initialize();
      assert.equal(create().workspaceState.get('count'), undefined);
    });
    assert.deepEqual(fs.readdirSync(ext), []);
    for (const file of fs.readdirSync(root, {recursive:true})) {
      const full = path.join(root, file);
      if (fs.statSync(full).isFile()) assert.ok(!fs.readFileSync(full, 'utf8').includes('secret-never-serialized'));
    }
  }));

test('unknown trust is denied and background windows cannot replace the focused workspace or grant its trust', () =>
  fixture(launch => launch(async () => {
    assert.equal(api.workspace.isTrusted, false);
    const grants = [];
    initialize();
    host._activeWindowId = 'one';
    const state = create().workspaceState;
    await state.update('value', 'one');
    api.workspace.onDidGrantWorkspaceTrust(() => grants.push(api.workspace.isTrusted));
    initialize({windowId:'two', workspaceId:'second', isTrusted:true});
    assert.equal(api.workspace.isTrusted, false);
    assert.equal(state.get('value'), 'one');
    assert.deepEqual(grants, []);
    initialize({isTrusted:true});
    initialize({isTrusted:true});
    assert.deepEqual(grants, [true]);
    initialize({isTrusted:false});
    assert.equal(api.workspace.isTrusted, false);
    host._activeWindowId = 'two';
    assert.equal(state.get('value'), undefined);
    assert.equal(api.workspace.isTrusted, true);
    initialize({windowId:'two', workspaceFolders:[], workspaceId:'empty'});
    assert.equal(create().storageUri, undefined);
  })));

test('untrusted path components and symlinks cannot redirect ExtensionContext writes', () =>
  fixture((launch, root, ext) => {
    const user = path.join(root, 'User');
    fs.mkdirSync(user);
    fs.symlinkSync(ext, path.join(user, 'globalStorage'), process.platform === 'win32' ? 'junction' : 'dir');
    launch(async () => {
      initialize();
      const c = create();
      await assert.rejects(async () => c.globalState.update('key', 'value'));
      assert.throws(() => c.globalStoragePath);
      assert.throws(() => create('../bad'));
      initialize({workspaceId:'../../outside'});
      await assert.rejects(async () => c.workspaceState.update('key', 'value'));
      initialize({isDefaultProfile:false, profileId:'../../outside'});
      await assert.rejects(async () => c.globalState.update('key', 'value'));
    });
    assert.deepEqual(fs.readdirSync(ext), []);
    assert.equal(fs.existsSync(path.join(root, 'outside')), false);
  }));

test('cached configuration and formatting use their original window, independent cancellation and current folders', () =>
  fixture(launch => launch(async () => {
    const send = (type, params, id = 1) => host.handleMessage({ type, params, id });
    const key = 'oxc.fmt.configPath';
    const config = api.workspace.getConfiguration('oxc.fmt');
    const open = windowId => {
      send('setConfiguration', { windowId, supportsConfigurationUpdate:true,
        scopes:[{settings:{[key]:{value:windowId}}}, {folder:'/'+windowId, settings:{[key]:{value:windowId+'-folder'}}}] });
      initialize({windowId, workspaceId:windowId, workspaceFolders:['/'+windowId]});
    };
    open('one');
    host._activeWindowId = 'one';
    open('two');
    assert.equal(config.get('configPath'), 'one');
    assert.equal(api.workspace.rootPath, '/one');
    assert.equal(api.workspace.getConfiguration('oxc.fmt', api.Uri.file('/one/a.ts')).get('configPath'), 'one-folder');
    const updates = [];
    host._requestWorkbench = async (kind, msg) => { updates.push([kind, msg.windowId]); return true; };
    const seen = [];
    api.languages.registerDocumentFormattingEditProvider('typescript', {
      async provideDocumentFormattingEdits(doc, opts, token) {
        await Bun.sleep(20);
        if (token.isCancellationRequested) return [];
        seen.push([doc.getText(), config.get('configPath'), api.workspace.rootPath]);
        await config.update('configPath','change',true);
        return [];
      }
    });
    const run = (windowId, id) => new Promise(resolve => {
      host.on('event', e => {if(e.id === id)resolve(e);});
      send('provideFormatting',{windowId, requestId:'same', languageId:'typescript', uri:'file:///'+windowId+'/a.ts', text:windowId, version:id},id);
    });
    const pending = Promise.all([run('one', 100), run('two', 101)]);
    await Bun.sleep(2);
    send('cancelFormatting', {windowId:'one',requestId:'same'});
    await pending;
    assert.deepEqual(seen, [['two','two','/two']]);
    assert.deepEqual(updates, [['updateConfiguration','two']]);
    host._activeWindowId = 'two';
    assert.equal(config.get('configPath'), 'two');
    host.handleMessage({type:'disposeWorkspaceContext', sidexWindowId:'two'});
    assert.equal(config.get('configPath'), undefined);
    host._activeWindowId = 'one';
    assert.equal(config.get('configPath'), 'one');
  })));

test('secret keys and change events stay scoped to the current extension and profile', () =>
  fixture(launch => launch(async () => {
    initialize();
    const ctx = create(), other = create('other.tool');
    const events = [];
    const listener = ctx.secrets.onDidChange(e => events.push(e));
    await ctx.secrets.store('session', 'example');
    assert.deepEqual(await ctx.secrets.keys(), ['session']);
    assert.deepEqual(await other.secrets.keys(), []);
    initialize({ isDefaultProfile: false, profileId: 'second' });
    assert.equal(await ctx.secrets.get('session'), undefined);
    initialize();
    assert.equal(await ctx.secrets.get('session'), 'example');
    await ctx.secrets.delete('session');
    listener.dispose();
    await ctx.secrets.store('unobserved', 'test');
    assert.deepEqual(events, [{ key: 'session' }, { key: 'session' }]);
  })));

test('workspaceContains and folder deltas stay with the originating window during overlapping scans', () =>
  fixture(launch => launch(async () => {
    const changes = [];
    api.workspace.onDidChangeWorkspaceFolders(({added, removed}) => changes.push({
      added: added.map(f => f.uri.fsPath), removed: removed.map(f => f.uri.fsPath)
    }));
    const scan = Promise.withResolvers();
    const entered = [];
    const ext = { manifest: { activationEvents: ['workspaceContains:marker'] }, activated: false };
    host._extensions.set('demo.tool', ext);
    host._extensionIds.set('demo.tool', 'demo.tool');
    host._workspaceContains = async root => root === '/first' ? scan.promise : false;
    host._activateExtension = async () => { entered.push(api.workspace.workspaceFolders[0].uri.fsPath); };
    initialize({ windowId: 'one', workspaceFolders: ['/first'] });
    initialize({ windowId: 'two', workspaceId: 'second', workspaceFolders: ['/second'] });
    initialize({ windowId: 'one', workspaceFolders: ['/first'] });
    scan.resolve(true);
    await Bun.sleep(1);
    assert.deepEqual(changes, [{ added: ['/first'], removed: [] }, { added: ['/second'], removed: [] }]);
    assert.deepEqual(entered, ['/first']);
  })));
