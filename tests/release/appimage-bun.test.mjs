import { expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test.skipIf(process.platform !== 'linux')('linuxdeploy preserves bundled Bun on both passes and still patches other ELF files', () => {
  const root = mkdtempSync(join(tmpdir(), 'sidex appimage '));
  try {
    // Stand in for Tauri and linuxdeploy. The GTK plugin scans the same files a second time.
    const cli = join(root, 'node_modules/@tauri-apps/cli');
    mkdirSync(cli, { recursive: true });
    mkdirSync(join(root, 'scripts/bin'), { recursive: true });
    copyFileSync('scripts/tauri-cli.mjs', join(root, 'scripts/tauri-cli.mjs'));
    writeFileSync(join(cli, 'tauri.js'), 'console.log(process.env.PATCHELF || "patchelf")');
    const env = { ...process.env, APPDIR: root, PATH: root + ':' + process.env.PATH };
    delete env.PATCHELF;
    const getPatcher = command => Bun.spawnSync([process.execPath, 'scripts/tauri-cli.mjs', command],
      { cwd: root, env }).stdout.toString().trim();
    const patcher = getPatcher('bundle');
    expect(patcher).toBe(join(root, 'scripts/bin/appimage-patchelf'));
    expect(getPatcher('build')).toBe(patcher);
    expect(getPatcher('dev')).toBe('patchelf');
    copyFileSync('scripts/bin/appimage-patchelf', patcher);
    writeFileSync(join(root, 'patchelf'), '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 7\n', { mode: 0o755 });
    const run = args => Bun.spawnSync([patcher, ...args], { env });
    for (const arch of ['x64', 'arm64']) {
      const binary = join(root, 'SideX.AppDir/usr/lib/SideX/extension-host/runtime/linux-' + arch + '/bun/bin/bun');
      for (let pass = 0; pass < 2; pass++) {
        expect(run(['--set-rpath', '$ORIGIN', binary]).exitCode).toBe(0);
      }
      for (const args of [
        ['--print-rpath', binary],
        ['--set-rpath', '$ORIGIN', binary + '.so'],
        ['--set-rpath', '$ORIGIN/../lib', join(root, 'usr/bin/SideX')],
      ]) {
        const result = run(args);
        expect(result.stdout.toString()).toBe(args.join('\n') + '\n');
        expect(result.exitCode).toBe(7);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Linux release checks the Bun binary inside the signed AppImage before publishing', () => {
  const { steps } = Bun.YAML.parse(readFileSync('.github/workflows/release.yml', 'utf8')).jobs.preview;
  const check = steps.findIndex(s => s.run?.includes('--appimage-extract'));
  expect(check).toBeGreaterThan(steps.findIndex(s => s.name === 'Bundle and sign installers'));
  expect(check).toBeLessThan(steps.findIndex(s => s.name === 'Archive platform installers'));
  expect(steps[check].if).toContain('x86_64-unknown-linux-gnu');
  expect(steps[check].run).toContain('cmp ');
  expect(steps[check].run).toContain('--version');
});
