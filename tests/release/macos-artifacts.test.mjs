import { test, expect } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const workflow = Bun.YAML.parse(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8'));
const build = workflow.jobs.build;
const collect = build.steps.find(step => step.name === 'Collect macOS artifacts');
const targets = ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'universal-apple-darwin'];
const updater = 'macos/SideX.app.tar.gz';
const signature = `${updater}.sig`;
const dmg = 'dmg/SideX.dmg';

test('macOS x64 uses a dedicated Intel runner', () => {
  const intel = build.strategy.matrix.include.find(job => job.target === targets[1]);
  expect(intel.platform).toBe('macos-15-intel');
  expect(intel.rust_targets).toBe(targets[1]);
});

test('macOS artifact collection uses the current matrix target', () => {
  expect(collect.env.SIDEX_RELEASE_TARGET).toBe('${{ matrix.target }}');
});

function collectFixture(target, files) {
  const root = mkdtempSync(join(tmpdir(), 'sidex-macos-release-'));
  function add(target, name) {
    const path = join(root, 'target', target, 'release', 'bundle', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, target);
  }
  try {
    for (const file of files) add(target, file);
    add('stale-target', 'dmg/stale.dmg');
    const result = Bun.spawnSync(['bash', '-e', '-c', collect.run], {
      cwd: root,
      env: { ...process.env, SIDEX_RELEASE_TARGET: target },
    });
    const staged = result.success ? readdirSync(join(root, 'dist-artifacts')).sort() : [];
    return { success: result.success, error: result.stderr.toString(), staged };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const target of targets) {
  test.skipIf(process.platform === 'win32')(`${target} stages its own DMG and only Universal stages the shared updater`, () => {
    const result = collectFixture(target, [dmg, updater, signature]);
    expect(result.error).toBe('');
    expect(result.success).toBe(true);
    expect(result.staged).toEqual(target === targets[2]
      ? ['SideX.app.tar.gz', 'SideX.app.tar.gz.sig', 'SideX.dmg']
      : ['SideX.dmg']);
  });
}

test.skipIf(process.platform === 'win32')('macOS collection fails when the current target DMG is absent', () => {
  const result = collectFixture(targets[1], []);
  expect(result.success).toBe(false);
  expect(result.error).toContain('DMG');
});

test.skipIf(process.platform === 'win32')('Universal collection fails without the matching updater signature', () => {
  const result = collectFixture(targets[2], [dmg, updater]);
  expect(result.success).toBe(false);
  expect(result.error).toContain('signature');
});
