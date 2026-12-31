import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../../src/vs/workbench/contrib/sidexChat/browser/settings/backupPlatformClient.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { BackupPlatformClient, backupControls } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

test('backup controls require login and a saved encryption password', () => {
  assert.deepEqual(backupControls({ linked: false, cloudAvailable: true, keyConfigured: true }), { login: true, configure: false, upload: false, history: false });
  assert.deepEqual(backupControls({ linked: true, cloudAvailable: true, keyConfigured: false }), { login: false, configure: true, upload: false, history: false });
  assert.deepEqual(backupControls({ linked: true, cloudAvailable: true, keyConfigured: true }), { login: false, configure: true, upload: true, history: true });
  assert.equal(backupControls({ linked: true, cloudAvailable: false, keyConfigured: true }).upload, false);
});

test('login cancellation and opening use only the attempt ID, not user credentials or URLs', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd,args) => { calls.push([cmd,args]); return {}; });
  await api.openAuth('attempt-1');
  await api.cancelAuth('attempt-1');
  assert.deepEqual(calls, [['backup_open_auth',{attemptId:'attempt-1'}],['backup_cancel_auth',{attemptId:'attempt-1'}]]);
});

test('coverage exposes per-category counts and exclusions but never raw settings', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd, args) => {
    calls.push([cmd, args]);
    return { schemaVersion: 2, categories: [{ id: 'extensions', count: 3, bytes: 1024, excluded: 1, rawSettings: 'fixture-private-not-real' }], credentials: 'fixture-private-not-real' };
  });
  assert.deepEqual(await api.coverage(), { schemaVersion: 2, categories: [{ id: 'extensions', count: 3, bytes: 1024, excluded: 1 }] });
  assert.equal(calls[0][0], 'backup_coverage');
});

test('restore preview sends selected categories and returns only a review summary', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd, args) => {
    calls.push([cmd, args]);
    return { restoreId: 'restore-1', summary: 'Review required', reviewRequired: true, rawFiles: 'fixture-private-not-real' };
  });
  const result = await api.previewRestore('snapshot-1', ['extensions', 'settings']);
  assert.deepEqual(calls, [['backup_preview_restore', { snapshotId: 'snapshot-1', categories: ['extensions', 'settings'] }]]);
  assert.deepEqual(result, { restoreId: 'restore-1', summary: 'Review required', reviewRequired: true });
  await api.confirmRestore('restore-1');
  assert.deepEqual(calls[1], ['backup_confirm_restore', { restoreId: 'restore-1' }]);
});

test('login is unavailable when the installed build has no authorization service', () => {
  assert.equal(backupControls({ linked: false, authConfigured: false }).login, false);
  assert.equal(backupControls({ linked: false, authConfigured: true }).login, true);
});

test('application credentials go to a write-only native command', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd,args) => { calls.push([cmd,args]); return {secretKey:'hidden'}; });
  assert.equal(await api.configureApp('app','secret'), undefined);
  assert.deepEqual(calls, [['backup_configure_app',{appKey:'app',secretKey:'secret'}]]);
  assert.deepEqual(await api.status(), {});
});

test('standard Baidu authorization requires explicit selection and returns only an attempt ID', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd, args) => {
    calls.push([cmd, args]);
    return { attemptId: 'new', url: 'private' };
  });
  assert.deepEqual(await api.beginAuth(), { attemptId: 'new' });
  await api.beginAuth(true);
  assert.deepEqual(calls, [['backup_begin_auth', { standard: false }], ['backup_begin_auth', { standard: true }]]);
});

test('native backup pickers return only login state and selected local options', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd, args) => {
    calls.push([cmd, args]);
    return {linked: true, token: 'private', intervalMinutes: 32, settings: true, extensions: false, folders: ['/project', 42]};
  });
  assert.deepEqual(await api.importLogin('file password'), {linked:true});
  assert.deepEqual(await api.options(), {intervalMinutes:32, settings:true, extensions:false, folders:['/project']});
  await api.addFolder();
  await api.removeFolder(0);
  await api.setOptions(true, true, 32);
  assert.deepEqual(calls, [
    ['backup_import_login', {password:'file password'}], ['backup_options', undefined],
    ['backup_add_folder', undefined], ['backup_remove_folder',{index:0}],
    ['backup_set_options',{settings:true,extensions:true,intervalMinutes:32}],
  ]);
});

test('device login only exposes the user-facing code and safe polling metadata', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd,args) => {
    calls.push([cmd,args]);
    return { attemptId:'device-1', userCode:'ABCD1234', retryAfterMs:5000, deviceCode:'private', url:'private', accessToken:'private' };
  });
  assert.deepEqual(await api.beginDeviceAuth(), { attemptId:'device-1', userCode:'ABCD1234', retryAfterMs:5000 });
  assert.deepEqual(await api.pollAuth('device-1'), { retryAfterMs:5000 });
  assert.deepEqual(calls, [['backup_begin_auth',{device:true}], ['backup_poll_auth',{attemptId:'device-1'}]]);
});

test('pending account verification keeps the existing login and exposes no grant data', async () => {
  const api = new BackupPlatformClient(async () => ({
    linked: false, state: 'pending', verifying: true, retryAfterMs: 7000,
    accessToken: 'private', refreshToken: 'private', deviceCode: 'private'
  }));
  assert.deepEqual(await api.pollAuth('id'), {
    linked: false, state: 'pending', verifying: true, retryAfterMs: 7000
  });
});

test('Baidu manual credentials accept the registered application directory', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd,args) => { calls.push([cmd,args]); });
  await api.configureApp('app','secret','编辑器配置');
  assert.deepEqual(calls, [['backup_configure_app',{appKey:'app',secretKey:'secret',appName:'编辑器配置'}]]);
});

test('file backups expose skipped counts for preview and manual runs without source paths', async () => {
  const api = new BackupPlatformClient(async cmd => cmd === 'backup_coverage'
    ? { schemaVersion: 2, categories: [], excluded: 2, paths: ['/private'] }
    : { state: 'success', excluded: 2, paths: ['/private'] });
  assert.deepEqual(await api.coverage(), { schemaVersion: 2, categories: [], excluded: 2 });
  assert.deepEqual(await api.runNow(), { state: 'success', excluded: 2 });
});

test('cloud destinations use explicit selection and never expose WebDAV passwords in status', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd, args) => {
    calls.push([cmd,args]);
    return { provider:'webdav', linked:true, password:'hidden', username:'hidden', accountLabel:'nas.example' };
  });
  await api.selectProvider('webdav');
  await api.connectWebdav('webdav','https://nas.example/dav/','name','app-secret');
  assert.deepEqual(await api.status(), { provider:'webdav', linked:true, accountLabel:'nas.example' });
  assert.deepEqual(calls.slice(0,2), [
    ['backup_select_provider',{provider:'webdav'}],
    ['backup_connect_webdav',{provider:'webdav', endpoint:'https://nas.example/dav/',username:'name',password:'app-secret'}]
  ]);
});

test('history retention and incremental results cross IPC without disclosing object names', async () => {
  const calls = [];
  const api = new BackupPlatformClient(async (cmd, args) => {
    calls.push([cmd,args]);
    if (cmd === 'backup_options') return { folders: [], retentionCount: 3 };
    return { state: 'success', reusedBytes: 42, uploadedVolumes: 1, removedVersions: 2, removedVolumes: 1, cleanupPending: true, privateObject:'hidden' };
  });
  assert.equal((await api.options()).retentionCount, 3);
  await api.setOptions(true, false, 5, 0);
  assert.deepEqual(calls[1], ['backup_set_options', { settings:true, extensions:false, intervalMinutes:5, retentionCount:0 }]);
  assert.deepEqual(await api.runNow(), { state:'success', reusedBytes:42, uploadedVolumes:1, removedVersions:2, removedVolumes:1, cleanupPending:true });
});
