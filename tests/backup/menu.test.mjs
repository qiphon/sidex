import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

test('backup UI uses a narrow IPC contract and strips credentials', async () => {
  const source = readFileSync(new URL('../../src/vs/workbench/contrib/sidexChat/browser/settings/backupPlatformClient.ts', import.meta.url),'utf8');
  const js = ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022}}).outputText;
  const { BackupPlatformClient } = await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
  const calls=[];
  const api = new BackupPlatformClient(async (cmd,args)=>{calls.push([cmd,args]);return {linked:true,enabled:false,state:'idle',accessToken:'secret',refreshToken:'secret'};});
  assert.deepEqual(await api.status(),{linked:true,enabled:false,state:'idle'});
  await api.setEnabled(true);
  assert.deepEqual(calls[1],['backup_set_enabled',{enabled:true}]);
});

test('manage gear menu opens the backup settings section', () => {
  const contribution = readFileSync(new URL('../../src/vs/workbench/contrib/sidexChat/browser/sidexChat.contribution.ts',import.meta.url),'utf8');
  const panel = readFileSync(new URL('../../src/vs/workbench/contrib/sidexChat/browser/settings/sidexSettingsPanel.ts',import.meta.url),'utf8');
  assert.match(contribution,/MenuId\.GlobalActivity/);
  assert.match(contribution,/百度云备份/);
  assert.match(contribution,/\.show\('backup'\)/);
  assert.match(panel,/id: 'backup'/);
  assert.match(panel,/new BackupSection/);
});

test('general cloud backup entry and native WebDAV commands are wired', () => {
  const read = path => readFileSync(new URL('../../' + path, import.meta.url),'utf8');
  assert.match(read('src/vs/workbench/contrib/sidexChat/browser/sidexChat.contribution.ts'), /'sidex.backup.open', '云盘备份'/);
  assert.match(read('src/vs/workbench/contrib/sidexChat/browser/settings/sidexSettingsPanel.ts'), /id: 'backup', label: '云盘备份'/);
  for (const name of ['backup_select_provider','backup_connect_webdav']) {
    assert.ok(read('src-tauri/src/lib.rs').includes('commands::backup::' + name));
    assert.ok(read('src-tauri/src/commands/backup.rs').includes('pub async fn ' + name));
  }
});
