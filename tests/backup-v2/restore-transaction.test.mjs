// Integration acceptance contract for the offline V2 driver. The driver must call
// the same Rust capture/restore transaction as desktop IPC; no mock restore is allowed.
// Missing driver is a reported failure, not a skipped or passing test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const executable = process.env.SIDEX_BACKUP_V2_TEST_DRIVER ?? resolve('target/debug/examples/backup_v2_driver' + (process.platform === 'win32' ? '.exe' : ''));
function driver(request) {
  assert.ok(existsSync(executable), 'V2 offline acceptance driver not implemented; see docs/BAIDU_NETDISK_BACKUP_V2.md');
  const result = spawnSync(executable, [], { input: JSON.stringify(request), encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
function fixture(fn) {
  const root = mkdtempSync(join(tmpdir(), 'sidex-v2-restore-'));
  try { return fn(root); } finally { rmSync(root, { recursive: true, force: true }); }
}
function write(root, file, value) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.isBuffer(value) ? value : JSON.stringify(value));
}
function read(root, file) { return JSON.parse(readFileSync(join(root, file), 'utf8')); }
const all = ['settings', 'keybindings', 'snippets', 'extensions', 'extensionStorage', 'profiles', 'mcp', 'hooks', 'models', 'agents', 'rules', 'skills', 'workspaces', 'layout'];

test('workspace and layout capture use selected roots and portable provider metadata', () => fixture(root => {
  const source = join(root, 'source'); const archive = join(root, 'archive');
  write(source, 'workspaces/project-a/.vscode/settings.json', { 'editor.tabSize': 4 });
  write(source, 'workspaces/project-a/.sidex/skills/review/SKILL.md', Buffer.from('# Review\nSummarize changes.'));
  write(source, 'workspaces/project-a/app.ts', Buffer.from('unrelated source file'));
  const result = driver({ command: 'capture', source, archive, categories: all, selectedWorkspaces: [{ id: 'project-a', name: 'Project A', path: join(source, 'workspaces/project-a') }], adapter: { layout: { sideBarPosition: 'right', panelPosition: 'bottom' }, providers: [{ id: 'local', baseUrl: 'https://example.invalid/v1' }] } });
  assert.equal(result.ok, true);
  assert.equal(result.manifest.workspaces[0].settings['editor.tabSize'], 4);
  assert.equal(result.manifest.workspaces[0].skills['review/SKILL.md'], '# Review\nSummarize changes.');
  assert.equal(result.manifest.layout.sideBarPosition, 'right');
  assert.equal(result.manifest.models.providers[0].baseUrl, 'https://example.invalid/v1');
  assert.ok(!result.manifest.files.some(file => file.path.endsWith('app.ts')));
  assert.ok(!JSON.stringify(result.manifest).includes(source));
}));

test('fresh-device restore round-trips binary extension files and selected settings', () => fixture(root => {
  const source = join(root, 'source'); const target = join(root, 'target'); const archive = join(root, 'archive');
  const binary = Buffer.alloc(17 * 1024 * 1024, 0x4d); binary[0] = 0; binary[binary.length - 1] = 255;
  write(source, 'extensions/sample.formatter/package.json', { publisher: 'sample', name: 'formatter', version: '2.1.0' });
  write(source, 'extensions/sample.formatter/assets/icon.bin', binary);
  write(source, 'UserData/User/settings.json', { 'editor.fontSize': 16 });
  write(target, 'UserData/User/settings.json', { 'editor.fontSize': 10, 'editor.tabSize': 2 });
  const captured = driver({ command: 'capture', source, archive, categories: ['extensions', 'settings'] });
  assert.equal(captured.ok, true);
  const restored = driver({ command: 'restore', target, archive, categories: ['extensions'], confirm: true });
  assert.equal(restored.ok, true);
  assert.deepEqual(readFileSync(join(target, 'extensions/sample.formatter/assets/icon.bin')), binary);
  assert.equal(read(target, 'UserData/User/settings.json')['editor.fontSize'], 10);
  assert.equal(restored.activationPending, true);
}));

test('restore preview is nonmutating and a local change invalidates confirmation', () => fixture(root => {
  const source = join(root, 'source'); const target = join(root, 'target'); const archive = join(root, 'archive');
  write(source, 'UserData/User/settings.json', { 'editor.fontSize': 16 });
  write(target, 'UserData/User/settings.json', { 'editor.fontSize': 10 });
  assert.equal(driver({ command: 'capture', source, archive, categories: ['settings'] }).ok, true);
  const before = readFileSync(join(target, 'UserData/User/settings.json'));
  const result = driver({ command: 'restore', target, archive, categories: ['settings'], confirm: false });
  assert.equal(result.ok, true);
  assert.equal(result.committed, false);
  assert.deepEqual(readFileSync(join(target, 'UserData/User/settings.json')), before);
  write(target, 'UserData/User/settings.json', { 'editor.fontSize': 12 });
  const conflict = driver({ command: 'confirm', target, archive, restoreId: result.restoreId });
  assert.equal(conflict.ok, false);
  assert.equal(read(target, 'UserData/User/settings.json')['editor.fontSize'], 12);
}));

test('failure after staging never leaves partially restored settings or plugin files', () => fixture(root => {
  const source = join(root, 'source'); const target = join(root, 'target'); const archive = join(root, 'archive');
  write(source, 'UserData/User/settings.json', { 'editor.fontSize': 16 });
  write(source, 'extensions/sample.formatter/package.json', { publisher: 'sample', name: 'formatter', version: '2.0.0' });
  write(target, 'UserData/User/settings.json', { 'editor.fontSize': 10 });
  write(target, 'extensions/sample.formatter/package.json', { publisher: 'sample', name: 'formatter', version: '1.0.0' });
  assert.equal(driver({ command: 'capture', source, archive, categories: ['settings', 'extensions'] }).ok, true);
  const result = driver({ command: 'restore', target, archive, categories: ['settings', 'extensions'], confirm: true, fault: 'after_first_commit' });
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(read(target, 'UserData/User/settings.json')['editor.fontSize'], 10);
  assert.equal(read(target, 'extensions/sample.formatter/package.json').version, '1.0.0');
}));

test('restores configuration files with inert review state before any execution', () => fixture(root => {
  const source = join(root, 'source'); const target = join(root, 'target'); const archive = join(root, 'archive');
  write(source, 'UserData/User/settings.json', { 'terminal.integrated.fontSize': 15, 'sidex.agents.maxTabCount': 5, 'sample.formatter.printWidth': 100 });
  write(source, 'UserData/User/snippets/typescript.json', { Log: { prefix: 'log', body: 'console.log($1)' } });
  write(source, 'hooks.json', { hooks: [{ name: 'review', event: 'after_file_edit', matchers: null, action: { type: 'inject_message', content: 'Review changes' }, enabled: true }] });
  write(source, 'mcp-servers.json', [{ name: 'documentation', transport: 'http', command: '', args: [], url: 'https://example.invalid/docs' }]);
  write(source, 'rules/style.md', Buffer.from('Use clear names'));
  write(source, 'skills/review/SKILL.md', Buffer.from('Summarize changes'));
  assert.equal(driver({ command: 'capture', source, archive, categories: all }).ok, true);
  const restored = driver({ command: 'restore', target, archive, categories: all, confirm: true });
  assert.equal(restored.ok, true);
  assert.equal(read(target, 'UserData/User/settings.json')['terminal.integrated.fontSize'], 15);
  assert.equal(read(target, 'UserData/User/settings.json')['sidex.agents.maxTabCount'], 5);
  assert.equal(read(target, 'UserData/User/settings.json')['sample.formatter.printWidth'], 100);
  assert.equal(read(target, 'UserData/User/snippets/typescript.json').Log.prefix, 'log');
  assert.equal(read(target, 'hooks.json').hooks[0].enabled, false);
  assert.ok(restored.pendingCategories.includes('mcp'));
  assert.ok(restored.pendingCategories.includes('rules'));
  assert.ok(restored.pendingCategories.includes('skills'));
  assert.ok(!existsSync(join(target, 'mcp-servers.json')));
  assert.ok(!existsSync(join(target, 'skills/review/SKILL.md')));
}));
