import { test, expect } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, unlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { collectInstallers } from '../../scripts/collect-installers.mjs';

for (const [target, files] of [
  ['x86_64-unknown-linux-gnu', ['deb/app.deb', 'rpm/app.rpm', 'appimage/app.AppImage']],
  ['aarch64-pc-windows-msvc', ['nsis/app-setup.exe']],
]) {
  test(target + ' requires every expected installer to exist and contain data', () => {
    const root = mkdtempSync(join(tmpdir(), 'sidex-packages-'));
    try {
      const bundle = join(root, 'target', target, 'release/bundle');
      const run = () => collectInstallers(root, target);
      for (const file of files) {
        const path = join(bundle, file);
        mkdirSync(dirname(path), {recursive:true});
        writeFileSync(path, 'package');
      }
      run();
      expect(readdirSync(join(root, 'dist-artifacts')).sort()).toEqual(files.map(f => f.split('/').pop()).sort());
      for (const file of files) {
        const path = join(bundle, file);
        unlinkSync(path);
        expect(run).toThrow();
        writeFileSync(path, '');
        expect(run).toThrow();
        writeFileSync(path, 'package');
      }
    } finally { rmSync(root, {recursive:true, force:true}); }
  });
}
test('all matrix legs archive validated files before publishing', () => {
  const steps = Bun.YAML.parse(readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8')).jobs.build.steps;
  const index = steps.findIndex(s => s.uses?.startsWith('actions/upload-artifact@'));
  expect(index).toBeGreaterThan(steps.findIndex(s => s.name === 'Collect macOS artifacts'));
  expect(steps[index].if).toBeUndefined();
  expect(steps[index].with['if-no-files-found']).toBe('error');
  expect(steps[index].with.name).toContain('matrix.artifact_name');
  expect(steps[index+1].uses).toContain('action-gh-release');
});
