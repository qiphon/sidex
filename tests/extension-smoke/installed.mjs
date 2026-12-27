// Opt-in only. Each supplied directory is executable third-party code.
// Run trusted extensions in separate Bun processes, using temporary copies.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function run(directory) {
  const source = fs.realpathSync(directory);
  const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  const id = (manifest.publisher + '.' + manifest.name).toLowerCase();
  assert.ok(manifest.main, 'Expected a desktop extension directory with a main entry point');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-plugin-'));
  const project = path.join(tmp, 'project');
  const extension = path.join(tmp, 'extension');
  const env = {
    HOME: tmp, USERPROFILE: tmp, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
    SIDEX_USER_DATA_DIR: tmp, SIDEX_GLOBAL_STORAGE_DIR: tmp,
  };
  if (process.platform === 'win32') env.SystemRoot = process.env.SystemRoot;
  function git(...args) {
    const child = Bun.spawnSync(['git', '-c', 'user.name=Smoke', '-c', 'user.email=test@example.invalid', ...args],
      { cwd: project, env, timeout: 15000 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  }
  let shim;
  try {
    fs.mkdirSync(project);
    fs.cpSync(source, extension, {
      recursive: true,
      filter: file => !['.storage', '.global-storage', '.git'].includes(path.basename(file)),
    });
    git('init', '-q');
    for (const value of [1, 2]) {
      fs.writeFileSync(path.join(project, 'card.ts'), '// test\nexport const value = ' + value + ';\n');
      git('add', 'card.ts');
      git('commit', '-qm', 'revision-' + value);
    }
    fs.writeFileSync(path.join(project, 'site.css'), '.style {color: red;}');
    fs.writeFileSync(path.join(project, 'index.html'), '<div class="style"></div>');
    fs.writeFileSync(path.join(project, 'index.ts'), manifest.name === 'path-autocomplete' ? "import './ca" : "import './");
    if (id === 'ms-python.python') {
      const python = Bun.which('python3') || Bun.which('python');
      assert.ok(python, 'The Python extension smoke test requires Python 3 with venv');
      const venv = Bun.spawnSync([python, '-m', 'venv', '--without-pip', '.venv'], { cwd: project, env, timeout: 15000 });
      assert.equal(venv.exitCode, 0, venv.stderr.toString());
      fs.writeFileSync(path.join(project, 'demo.py'), 'def greet(name):\n    return name.upper()\ngreet("SideX")\ngre\n');
    }
    shim = prepareBunVscodeShim();
    const child = Bun.spawnSync([process.execPath, '--no-install', path.join(import.meta.dir, 'worker.cjs'), extension], {
      cwd: project, timeout: 30000,
      env: { ...env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules },
    });
    const line = child.stdout.toString().split('\n').find(l => l.startsWith('PASS ' + id + ' '));
    assert.ok(child.exitCode === 0 && line, id + ' failed or timed out\n' + child.stderr.toString().slice(-2000));
    console.log(line);
  } finally {
    if (shim) cleanupBunVscodeShim(shim.root);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const extensions = process.argv.slice(2);
assert.ok(extensions.length, 'Supply one or more trusted installed extension directories');
for (const extension of extensions) {
  try { run(extension); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
