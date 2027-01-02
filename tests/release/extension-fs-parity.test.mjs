import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function probe(run, snapshot) {
  const shim = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', [
      "import assert from 'node:assert/strict';",
      "const host = require('./src-tauri/extension-host/host.cjs');",
      "const v = require('vscode'), w = v.workspace, fs = w.fs;",
      "const native = require('node:fs/promises'), path = require('node:path');",
      "const root = process.env.SIDEX_BUN_SHIM_DIR;",
      "const local = name => v.Uri.file(path.join(root, name));",
      "const remote = name => v.Uri.parse('demo://host/' + name);",
      "const provider = (" + fixture + ")(v, local);",
      "try { await (" + run + ")(" + JSON.stringify(snapshot) + "); process.exit(0) }",
      "catch (err) { console.error(err.stack); process.exit(1) }"
    ].join('\n')], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root }, timeout: 5000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}

function fixture(v, local) {
  const drive = require('./src-tauri/extension-host/vscode-compat.cjs').createLocalFileSystem();
  const ref = uri => local(uri.scheme + '/' + uri.path);
  const wrap = fn => async (...args) => {
    try { return await fn(...args); }
    catch (err) { if (err.code === 'ENOENT') throw v.FileSystemError.FileNotFound(args[0]); throw err; }
  };
  return {
    stat: wrap(uri => drive.stat(ref(uri))),
    readDirectory: wrap(uri => drive.readDirectory(ref(uri))),
    readFile: wrap(uri => drive.readFile(ref(uri))),
    createDirectory: wrap(uri => drive.createDirectory(ref(uri))),
    delete: wrap((uri, options) => drive.delete(ref(uri), options)),
    rename: wrap((from, to, options) => drive.rename(ref(from), ref(to), options)),
    writeFile: wrap((uri, bytes) => drive.writeFile(ref(uri), bytes))
  };
}

apiCase(['FileSystem.copy', 'FileSystem.rename', 'FileSystemProvider.readFile', 'FileSystemProvider.readDirectory',
  'FileSystemProvider.writeFile', 'FileSystemProvider.createDirectory', 'FileSystemProvider.rename', 'FileSystemProvider.delete'],
'cross-provider trees preserve bytes and empty directories, enforce overwrite and support virtual-to-virtual moves', () =>
  probe(async () => {
    w.registerFileSystemProvider('demo', provider);
    w.registerFileSystemProvider('second', provider);
    await fs.writeFile(local('src/nested/测试 #.bin'), Uint8Array.of(0, 128, 255));
    await fs.createDirectory(local('src/empty'));
    await fs.copy(local('src'), remote('out/sub'));
    const read = async uri => [...await fs.readFile(uri)];
    assert.deepEqual(await read(remote('out/sub/nested/测试%20%23.bin')), [0, 128, 255]);
    assert.deepEqual(await fs.readDirectory(remote('out/sub/empty')), []);
    const dest = v.Uri.parse('second:/moved');
    await fs.rename(remote('out/sub'), dest);
    await assert.rejects(fs.stat(remote('out/sub')), { code: 'FileNotFound' });
    await fs.writeFile(local('old/conflict'), Uint8Array.of(1));
    await assert.rejects(fs.copy(dest, local('old')), { code: 'FileExists' });
    assert.deepEqual(await read(local('old/conflict')), [1]);
    await fs.rename(dest, local('old'), { overwrite: true });
    assert.deepEqual(await read(local('old/nested/测试 #.bin')), [0, 128, 255]);
    await assert.rejects(fs.stat(dest), { code: 'FileNotFound' });
    await assert.rejects(fs.stat(local('old/conflict')), { code: 'FileNotFound' });
    await fs.copy(local('src/nested/测试 #.bin'), remote('out/file'));
    await fs.copy(remote('out/file'), remote('out/new')); // optional provider.copy omitted
    assert.deepEqual(await read(remote('out/new')), [0, 128, 255]);
  }));

apiCase(['FileSystem.rename', 'FileSystem.copy', 'FileSystemError.NoPermissions', 'FileSystemError.Unavailable'],
'cross-provider staging rolls back failed writes and failed source removal, never walks untrusted child names', () =>
  probe(async () => {
    const fail = () => { throw v.FileSystemError.NoPermissions('blocked'); };
    const target = local('dest/data');
    const active = { ...provider };
    w.registerFileSystemProvider('demo', active);
    await fs.writeFile(target, Uint8Array.of(1));
    await fs.writeFile(remote('dir/data'), Uint8Array.of(2));
    active.writeFile = async (...args) => { await provider.writeFile(...args); fail(); };
    await assert.rejects(fs.rename(target, remote('dir/data'), { overwrite: true }), { code: 'NoPermissions' });
    active.writeFile = provider.writeFile;
    active.delete = fail;
    await assert.rejects(fs.rename(remote('dir/data'), target, { overwrite: true }), { code: 'NoPermissions' });
    assert.deepEqual(await fs.readDirectory(remote('dir')), [['data', 1]]);
    assert.deepEqual(await fs.readDirectory(local('dest')), [['data', 1]]);
    assert.deepEqual([...await fs.readFile(remote('dir/data'))], [2]);
    assert.deepEqual([...await fs.readFile(target)], [1]);
    active.readDirectory = () => [['../escaped', 1]];
    await assert.rejects(fs.copy(remote('dir'), local('dest/copy')), { code: 'NoPermissions' });
    assert.deepEqual(await fs.readDirectory(local('dest')), [['data', 1]]);
    w.registerFileSystemProvider('second', provider, { isReadonly: true });
    await assert.rejects(fs.copy(target, v.Uri.parse('second:/data')), { code: 'NoPermissions' });
    await assert.rejects(fs.rename(v.Uri.parse('second:/data'), target), { code: 'NoPermissions' });
  }));

apiCase(['FileSystem.delete', 'FileSystemError.Unavailable'],
'trash routes a literal path to the platform service, honors nonrecursive requests and never falls back to unlink', () =>
  probe(async () => {
    const file = local('trash/命令 $(demo).txt');
    await fs.writeFile(file, Uint8Array.of(5));
    const calls = [];
    Bun.spawn = options => {
      calls.push(options);
      return { exited: Promise.resolve(calls.length === 1 ? 1 : 0) };
    };
    await assert.rejects(fs.delete(local('trash'), { useTrash: true, recursive: false }));
    assert.equal(calls.length, 0);
    await assert.rejects(fs.delete(file, { useTrash: true }), { code: 'Unavailable' });
    assert.deepEqual([...await fs.readFile(file)], [5]);
    await fs.delete(file, { useTrash: true });
    assert.equal(calls.length, 2);
    for (const { cmd, env } of calls) {
      assert.ok(cmd.includes(file.fsPath) || env?.SIDEX_TRASH_ITEM === file.fsPath);
      assert.ok(cmd.every(arg => !arg.includes('$(demo)') || arg === file.fsPath));
      assert.match(cmd[0], /gio|osascript|powershell/i);
    }
  }));

apiCase(['TextDocumentContentProvider.onDidChange', 'workspace.registerTextDocumentContentProvider',
  'TextDocumentContentProvider.provideTextDocumentContent'],
'virtual content invalidations respect scheme, active provider, disposal and fresh reads', () => probe(async () => {
  const uri = remote('file');
  const changed = [];
  host.on('event', e => { if (e.type === 'virtualDocumentChanged') changed.push(e.uri); });
  const first = new v.EventEmitter(), second = new v.EventEmitter();
  let content = 'old';
  const one = w.registerTextDocumentContentProvider('demo', { onDidChange: first.event, provideTextDocumentContent: () => content });
  const two = w.registerTextDocumentContentProvider('demo', { onDidChange: second.event, provideTextDocumentContent: () => 'second' });
  const read = async () => (await host.handleMessage({ type: 'resolveVirtualDocument', params: { uri: uri.toString() } })).result?.text;
  first.fire(uri);
  second.fire(local('other'));
  assert.deepEqual(changed, []);
  second.fire(uri);
  assert.equal(await read(), 'second');
  two.dispose();
  second.fire(uri);
  content = 'fresh';
  first.fire(uri);
  assert.equal(await read(), 'fresh');
  one.dispose();
  first.fire(uri);
  assert.deepEqual(changed, [uri.toString(), uri.toString()]);
  assert.equal(await read(), undefined);
}));

apiCase(['workspace.updateWorkspaceFolders', 'workspace.getWorkspaceFolder', 'workspace.asRelativePath',
  'workspace.onDidChangeWorkspaceFolders', 'WorkspaceFolder.uri', 'WorkspaceFolder.index', 'Uri.scheme', 'Uri.authority', 'Uri.fsPath'],
'mixed workspace snapshots preserve remote authority, local search isolation, edit order and stale-index rejection', async () => {
  const { URI } = await import('../../src/vs/base/common/uri.ts');
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('private async _updateWorkspaceFolders('), source.indexOf('private _sendExtensionSettings('));
  const code = new Bun.Transpiler({ loader: 'ts' }).transformSync('class Bridge { ' + methods + ' }');
  const Bridge = new Function('URI', 'ILabelService', 'IWorkspaceEditingService', code + 'return Bridge;')(URI, 'label', 'edit');
  const first = URI.parse('vscode-remote://ssh-remote+dev/home/project'), second = URI.file('/local');
  const workspace = { id: 'id', folders: [{ uri: first, name: 'Remote' }, { uri: second, name: 'Local' }] };
  const sent = [], edits = [];
  const bridge = Object.assign(new Bridge(), {
    workspaceContextService: { getWorkspace: () => workspace },
    instantiationService: { invokeFunction: run => run({ get: key => key === 'edit'
      ? { updateFolders: async (...args) => edits.push(args) } : { getWorkspaceLabel: () => 'Mixed' } }) },
    _sendExtensionSettings() {}, _nextId: () => 1, _tabGroups: { windowId: 'one' }, _send: msg => sent.push(msg),
    fileService: { hasProvider: uri => uri.scheme === 'vscode-remote' }
  });
  bridge._sendWorkspaceFolders();
  const snapshot = sent[0].params;
  assert.deepEqual(snapshot.workspaceFolders, [second.fsPath]);
  assert.equal(snapshot.workspaceFoldersEditable, true);
  const server = readFileSync('src-tauri/extension-host/server.cjs', 'utf8');
  const begin = server.indexOf('  _handleInitialize(id, params) {');
  const Connection = new Function('getExtensionSearchPaths', 'hostManager', 'return class Connection { ' +
    server.slice(begin, server.indexOf('\n  }', begin) + 4) + ' }')(() => [], {});
  let params;
  Object.assign(new Connection(), { _sendJson() {}, _forwardToExtHost: (_, msg) => { params = msg.params; } })._handleInitialize(1, snapshot);
  probe(async snapshot => {
    const send = params => host.handleMessage({ type: 'initialize', params });
    const changes = [], requests = [];
    host.on('event', msg => { if (msg.type === 'updateWorkspaceFolders') requests.push(msg); });
    host._contextStorage.run('one', () => {
      w.onDidChangeWorkspaceFolders(event => changes.push(event));
      send(snapshot);
      const [first, second] = w.workspaceFolders;
      assert.equal(first.index, 0);
      assert.equal(first.name, 'Remote');
      assert.equal(first.uri.scheme, 'vscode-remote');
      assert.equal(first.uri.authority, 'ssh-remote+dev');
      assert.equal(first.uri.fsPath, path.normalize('/home/project'));
      assert.equal(second.index, 1);
      assert.equal(changes[0].added.length, 2);
      assert.deepEqual(host._contextStorage.folders, snapshot.workspaceFolders);
      const child = v.Uri.joinPath(first.uri, 'src/file.ts');
      assert.equal(w.getWorkspaceFolder(child).index, 0);
      assert.equal(w.getWorkspaceFolder(child.with({ authority: 'other' })), undefined);
      assert.equal(w.asRelativePath(child), 'Remote/src/file.ts');
      assert.equal(w.updateWorkspaceFolders(2, 0, first), false);
      assert.equal(w.updateWorkspaceFolders(1, 0, { uri: child.with({ path: '/external' }) }), true);
      assert.deepEqual(requests[0].expectedRoots, [first.uri.toString(), second.uri.fsPath]);
      send({ ...snapshot, workspaceRoots: snapshot.workspaceRoots.slice(1) });
      assert.equal(changes[1].removed[0].uri.toString(), first.uri.toString());
    });
  }, params);
  const request = { windowId: 'one', start: 1, deleteCount: 0, expectedRoots: [first.toString(), second.fsPath],
    foldersToAdd: [{ uri: first.with({ path: '/external' }).toString() }] };
  assert.equal(await bridge._updateWorkspaceFolders(request), true);
  assert.equal(edits[0][2][0].uri.authority, first.authority);
  workspace.folders.reverse();
  assert.equal(await bridge._updateWorkspaceFolders(request), false);
  assert.equal(edits.length, 1);
});

apiCase(['FileSystem.rename', 'FileSystem.delete', 'FileSystemError.Unavailable'],
'partial recursive source deletion restores only missing entries and unsupported provider trash never calls delete', () =>
  probe(async () => {
    let deletes = 0;
    w.registerFileSystemProvider('demo', { ...provider, async delete(uri) {
      deletes++;
      await provider.delete(v.Uri.joinPath(uri, 'data'));
      throw v.FileSystemError.NoPermissions('partial source removal');
    } });
    await fs.writeFile(remote('dir/data'), Uint8Array.of(1));
    await fs.writeFile(remote('dir/second'), Uint8Array.of(2));
    await fs.writeFile(local('target/dir/old'), Uint8Array.of(3));
    await assert.rejects(fs.rename(remote('dir'), local('target/dir'), { overwrite: true }), { code: 'NoPermissions' });
    assert.deepEqual(await fs.readDirectory(local('target')), [['dir', 2]]);
    assert.deepEqual([...await fs.readFile(remote('dir/data'))], [1]);
    assert.deepEqual([...await fs.readFile(remote('dir/second'))], [2]);
    assert.deepEqual([...await fs.readFile(local('target/dir/old'))], [3]);
    await assert.rejects(fs.delete(remote('dir'), { recursive: true, useTrash: true }), { code: 'Unavailable' });
    assert.equal(deletes, 1);
  }));

apiCase(['workspace.updateWorkspaceFolders', 'workspace.createFileSystemWatcher', 'FileSystemProvider.watch',
  'FileSystemWatcher.onDidCreate', 'FileSystemProvider.onDidChangeFile'],
'plain globs in a remote workspace watch the provider and never the host process directory', () =>
  probe(async () => {
    const events = [], observed = [], created = [], changes = new v.EventEmitter();
    host.handleMessage({ type: 'initialize', params: { windowId: 'one', workspaceFolders: [],
      workspaceRoots: [{ uri: remote('dir').toString(), name: 'Remote' }] } });
    host.on('event', event => events.push(event.type));
    w.registerFileSystemProvider('demo', { ...provider, onDidChangeFile: changes.event,
      watch(base) { observed.push(base.path); return { dispose: () => observed.push('dispose') }; } });
    const watch = w.createFileSystemWatcher('**/*.js');
    watch.onDidCreate(uri => created.push(uri.path));
    changes.fire([{ type: v.FileChangeType.Created, uri: remote('dir/one.js') },
      { type: v.FileChangeType.Created, uri: remote('other/two.js') }]);
    watch.dispose();
    changes.fire([{ type: v.FileChangeType.Created, uri: remote('dir/late.js') }]);
    assert.deepEqual(created, ['/dir/one.js']);
    assert.deepEqual(observed, ['/dir', 'dispose']);
    assert.equal(events.includes('startFileWatch'), false);
  }));

apiCase(['FileSystem.rename', 'FileSystem.copy', 'FileSystemError.NoPermissions', 'FileSystemError.FileExists'],
'cross-provider moves refuse drive roots before reading them and copy staging never overwrites an existing local file', () =>
  probe(async () => {
    let visits = 0;
    w.registerFileSystemProvider('demo', { stat() { visits++; throw Error('unexpected root access'); } });
    for (const root of ['demo://drive/', 'demo://drive/C:/', 'demo://drive/child/..']) {
      await assert.rejects(fs.rename(v.Uri.parse(root), local('target')), { code: 'NoPermissions' });
    }
    assert.equal(visits, 0);
    const target = local('stage/item');
    const drive = require('./src-tauri/extension-host/vscode-compat.cjs').createLocalFileSystem();
    await fs.writeFile(target, Uint8Array.of(1));
    await assert.rejects(drive.writeFile(target, Uint8Array.of(2), { create: true, overwrite: false }), { code: 'EEXIST' });
    assert.deepEqual([...await fs.readFile(target)], [1]);
  }));
