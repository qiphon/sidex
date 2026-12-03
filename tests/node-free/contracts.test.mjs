// Test-first acceptance contract. Keep separate from the existing dual-runtime
// regression suite until the migration is complete.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const pkg = JSON.parse(read('package.json'));
const tauri = JSON.parse(read('src-tauri/tauri.conf.json'));
// Do not flag node: imports, node_modules or package names; those are APIs,
// not evidence that the Node executable is required.
const nodeCommand = /(?:^|[\s"';&|])(?:node|npm|npx)(?:\.exe|\.cmd)?(?=\s|$|["';&|])/i;

for (const [name, command] of Object.entries(pkg.scripts)) {
  test(`BUILD: package script ${name} does not invoke Node/npm/npx`, () => {
    assert.doesNotMatch(command, nodeCommand, command);
    assert.doesNotMatch(command, /--max-old-space-size|NODE_OPTIONS/);
  });
}

test('PKG: repository contains a Bun lockfile', () => {
  assert.ok(['bun.lock', 'bun.lockb'].some(name => fs.existsSync(path.join(root, name))), 'commit the Bun lockfile');
});
test('PKG: npm lockfile is no longer the source of dependency resolution', () => {
  assert.equal(fs.existsSync(path.join(root, 'package-lock.json')), false);
});
for (const key of ['beforeDevCommand', 'beforeBuildCommand']) {
  test(`TAURI: ${key} uses the Bun toolchain`, () => {
    assert.match(tauri.build[key], /\bbun\b/);
    assert.doesNotMatch(tauri.build[key], nodeCommand);
  });
}
for (const filename of ['release.yml', 'lint-js.yml', 'build.yml']) {
  test(`CI: ${filename} does not provision Node for project commands`, () => {
    const source = read(`.github/workflows/${filename}`);
    assert.doesNotMatch(source, /uses:\s*actions\/setup-node@/);
    assert.doesNotMatch(source, /\bNODE_OPTIONS\s*:/);
  });
  test(`CI: ${filename} does not execute npm/npx/node directly`, () => {
    const commands = read(`.github/workflows/${filename}`).split('\n').filter(line => !/^\s*#/.test(line));
    assert.deepEqual(commands.filter(line => /^(?:\s*run:\s*|\s+)(?:npm|npx|node)(?:\s|$)/.test(line)), []);
  });
}
test('CI: release installs frozen dependencies with Bun', () => {
  assert.match(read('.github/workflows/release.yml'), /\bbun\s+install\s+[^\n]*--frozen-lockfile/);
});
test('STAGE: downloadable runtimes do not use npm executable', () => {
  const source = read('scripts/stage-typescript-runtime.js');
  assert.doesNotMatch(source, /npm_execpath|execFileSync\([^\n]*['"]npm(?:\.cmd)?['"]/);
});
test('RUNTIME: desktop runtime order never falls back to the Node engine', () => {
  const source = read('crates/sidex-lsp/src/js_runtime.rs');
  assert.doesNotMatch(source, /\&\[Self::(?:Bun,\s*)?Node\]/);
});
test('RUNTIME: extension and language host do not fall back to Node discovery', () => {
  const source = read('src-tauri/src/commands/extension_platform.rs');
  assert.doesNotMatch(source, /resolve_node_runtime\(app\)/);
});

test('HOOKS: JavaScript and TypeScript scripts use Bun', () => {
  const source = read('src-tauri/src/commands/hooks.rs');
  assert.match(source, /Some\("js"\)\s*\|\s*Some\("ts"\)\s*=>\s*"bun"/);
});

test('LSP: CSS language service uses Bun', () => {
  assert.match(read('extensions-rust/css-language-extension/src/lib.rs'), /"server":"css-language-server","cmd":"bun"/);
});

test('TASKS: automatically discovered package scripts run with Bun', () => {
  assert.match(read('crates/sidex-tasks/src/npm_task_provider.rs'), /task\.command = "bun"\.to_owned\(\)/);
  assert.doesNotMatch(read('extensions-rust/npm-extension/src/lib.rs'), /command: Some\("npm"/);
});

test('TASKS: native Bun tasks resolve the installed application runtime', () => {
  const source = read('src-tauri/src/commands/tasks.rs');
  assert.match(source, /command == "bun"/);
  assert.match(source, /resolve_extension_runtime\(&app\)/);
});

for (const name of ['typescript-basics', 'css', 'scss', 'html']) {
  test(`GRAMMAR: ${name} maintenance scripts use Bun`, () => {
    const manifest = JSON.parse(read(`resources/builtin-extensions/${name}/package.json`));
    assert.match(manifest.scripts['update-grammar'], /^bun\s/);
    assert.doesNotMatch(manifest.scripts['update-grammar'], nodeCommand);
  });
}

test('MARKETPLACE: worker subproject has its own Bun lockfile and Bun CLI scripts', () => {
  const dir = 'infrastructure/marketplace-proxy';
  const manifest = JSON.parse(read(`${dir}/package.json`));
  assert.match(manifest.packageManager, /^bun@/);
  assert.ok(fs.existsSync(path.join(root, dir, 'bun.lock')));
  assert.ok(!fs.existsSync(path.join(root, dir, 'package-lock.json')));
  for (const command of Object.values(manifest.scripts)) assert.match(command, /^bun --bun /);
});
