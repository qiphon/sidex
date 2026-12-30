import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = path => fs.readFileSync(path, 'utf8');

test('shell commands are registered independently of the AI panel and have VS Code style names', () => {
  const entry = read('src/main.ts');
  assert.match(entry, /import\(['"].*shellCommand\.contribution\.js/);
  const contribution = read('src/vs/workbench/browser/actions/shellCommand.contribution.ts');
  assert.match(contribution, /Shell Command: Install 'sidex' command in PATH/);
  assert.match(contribution, /Shell Command: Uninstall 'sidex' command from PATH/);
  assert.match(contribution, /install_shell_command/);
  assert.match(contribution, /f1: true/);
});

test('running desktop instance receives launch requests and adds a folder without replacing the workspace', () => {
  const main = read('src-tauri/src/main.rs');
  const backend = read('src-tauri/src/cli/mod.rs');
  const entry = read('src/main.ts');
  assert.match(main, /cli::start_or_forward/);
  assert.match(backend, /sidex-cli-launch/);
  assert.match(entry, /listen.*sidex-cli-launch/);
  assert.match(entry, /sidex\.cli\.addFolder/);
  assert.match(entry, /workspaceUri/);
  const contribution = read('src/vs/workbench/browser/actions/shellCommand.contribution.ts');
  assert.match(contribution, /IWorkspaceEditingService/);
  assert.match(contribution, /\.addFolders\(/);
});

test('desktop startup handles the CLI focus request in the native event loop', () => {
  const lib = read('src-tauri/src/lib.rs');
  assert.match(lib, /\.run\(move \|app_handle, event\| \{\s*cli::focus::on_event\(app_handle, &event, &mut focus_on_startup\);/);
});
