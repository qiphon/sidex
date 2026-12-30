import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const temp = mkdtempSync(join(tmpdir(), 'sidex-editor-tests-'));
function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.error || result.status !== 0) throw new Error(`${command} failed: ${result.error ?? result.status}`);
}
try {
  run(process.execPath, ['test', '--max-concurrency', '1', 'tests/highlighting/grammar.test.mjs', 'tests/highlighting/package.test.mjs', 'tests/highlighting/packaged-runtime.test.mjs', 'tests/highlighting/theme-colors.test.mjs', 'tests/highlighting/worker-url.test.mjs', 'tests/cli/entry.test.mjs', 'tests/cli/new-window.test.mjs', 'tests/cli/macos-regression.test.mjs', 'tests/vsix/entry.test.mjs']);
  for (const name of ['parser', 'focus', 'install', 'install_path', 'add', 'instance', 'instance_process']) {
    const output = join(temp, `${name}${process.platform === 'win32' ? '.exe' : ''}`);
    run('rustc', ['--edition', '2021', '--test', `tests/cli/${name}.rs`, '-o', output]);
    run(output, []);
  }
  run('cargo', ['test', '-p', 'sidex-extensions', '--test', 'local_vsix', '--locked']);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
