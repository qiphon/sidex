import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { releaseVersion } from '../../scripts/release-version.mjs';

test('AutoBackup previews and verified stable tags', () => {
  expect(releaseVersion('0.1.5', 'branch', 'fix-vue', '235')).toBe('0.1.5-preview.235');
  expect(releaseVersion('0.1.5', 'tag', 'v0.1.5')).toBe('0.1.5');
  expect(() => releaseVersion('0.1.5', 'tag', 'v0.1.4')).toThrow();
  expect(() => releaseVersion('0.1.5', 'branch', 'fix-vue', '')).toThrow();
});
test('release branch versions follow the exact numeric branch, not the checkout default', () => {
  expect(releaseVersion('0.2.0', 'branch', 'release-0.3.0', '304')).toBe('0.3.0-preview.304');
  expect(releaseVersion('0.3.0', 'branch', 'release-1.10.25', '7')).toBe('1.10.25-preview.7');
  for (const ref of ['release-0.4.0-rc', 'fix/release-0.4.0', 'release-0.4', 'main']) {
    expect(releaseVersion('0.3.0', 'branch', ref, '12')).toBe('0.3.0-preview.12');
  }
  expect(() => releaseVersion('0.3.0', 'tag', 'v0.4.0')).toThrow();
  expect(() => releaseVersion('0.3.0', 'branch', 'release-0.4.0', '0')).toThrow();
});

test('frontend and native packaging both stamp before compiling', () => {
  const {jobs} = Bun.YAML.parse(readFileSync('.github/workflows/release.yml','utf8'));
  for (const job of [jobs['prepare-wasm'], jobs.build]) {
    const stamp = job.steps.findIndex(s => s.id === 'version');
    expect(stamp).toBeGreaterThan(0);
    expect(stamp).toBeLessThan(job.steps.findIndex(s => /bun run (tauri )?build/.test(s.run)));
  }
  const release = jobs.build.steps.find(s => s.uses?.includes('action-gh-release'));
  expect(release.with.tag_name).toContain('steps.version.outputs.tag');
  expect(release.with.target_commitish).toContain('github.sha');
});

test('native build embeds the signing key’s public half before Tauri compiles', () => {
  const steps = Bun.YAML.parse(readFileSync('.github/workflows/release.yml','utf8')).jobs.build.steps;
  const key = steps.findIndex(s => s.name === 'Embed updater public key');
  expect(key).toBeGreaterThan(0);
  expect(key).toBeLessThan(steps.findIndex(s => s.name === 'Build Tauri app'));
  expect(steps[key].env.TAURI_SIGNING_PRIVATE_KEY).toContain('secrets.TAURI_SIGNING_PRIVATE_KEY');
});

for (const [ref, base] of [['fix-vue', '0.1.5'], ['release-0.3.0', '0.3.0']]) {
  test(`preview stamp keeps MSI numeric and all app metadata identical on ${ref}`, async () => {
    const fs = await import('node:fs');
    const root = fs.mkdtempSync((await import('node:os')).tmpdir() + '/sidex-stamp-');
    try {
      fs.mkdirSync(root + '/src-tauri');
      const files = ['package.json','src-tauri/tauri.conf.json','src-tauri/tauri.sidex-ui.conf.json',
        'src-tauri/Cargo.toml','Cargo.lock','src-tauri/Cargo.lock'];
      const actual = JSON.parse(readFileSync('package.json','utf8')).version;
      for (const path of [...files,'src-tauri/tauri.release.conf.json']) {
        fs.writeFileSync(root + '/' + path, readFileSync(path,'utf8').replaceAll('"' + actual + '"', '"0.1.5"'));
      }
      const result = Bun.spawnSync([process.execPath, process.cwd() + '/scripts/release-version.mjs'],
        {cwd:root,env:{GITHUB_REF_TYPE:'branch',GITHUB_REF_NAME:ref,GITHUB_RUN_NUMBER:'236',GITHUB_OUTPUT:'out'}});
      expect(result.exitCode).toBe(0);
      for (const file of files) expect(readFileSync(root + '/' + file,'utf8')).toContain(base + '-preview.236');
      const manifest = Bun.TOML.parse(readFileSync(root + '/src-tauri/Cargo.toml', 'utf8'));
      expect(manifest.lib['crate-type']).toEqual(['rlib']);
      expect(manifest.bin.find(bin => bin.name === 'SideX')?.path).toBe('src/main.rs');
      const config = JSON.parse(readFileSync(root + '/src-tauri/tauri.release.conf.json','utf8'));
      expect(config.bundle.windows.wix.version).toBe(base + '.236');
      expect(readFileSync(root + '/out','utf8')).toBe(`tag=v${base}-preview.236\npreview=true\n`);
    } finally { fs.rmSync(root, {recursive:true,force:true}); }
  });
}

test('release collection requires nonempty signature sidecars for NSIS and AppImage', async () => {
  const fs = await import('node:fs');
  const { collectInstallers } = await import('../../scripts/collect-installers.mjs');
  const root = fs.mkdtempSync((await import('node:os')).tmpdir() + '/sidex-assets-');
  try {
    for (const [target, paths] of [
      ['x86_64-pc-windows-msvc',['nsis/test-setup.exe']],
      ['x86_64-unknown-linux-gnu',['appimage/test.AppImage','deb/test.deb','rpm/test.rpm']],
    ]) {
      const dir = root + '/target/' + target + '/release/bundle/';
      for (const path of paths) {
        fs.mkdirSync(dir + path.split('/')[0], {recursive:true});
        fs.writeFileSync(dir + path, 'package');
      }
      const run = () => collectInstallers(root, target, {signed:true});
      expect(run).toThrow();
      fs.writeFileSync(dir + paths[0] + '.sig', '');
      expect(run).toThrow();
      fs.writeFileSync(dir + paths[0] + '.sig', 'signature');
      run();
      expect(fs.readFileSync(root + '/dist-artifacts/' + paths[0].split('/')[1] + '.sig','utf8')).toBe('signature');
    }
  } finally { fs.rmSync(root, {recursive:true,force:true}); }
});

test('macOS About SideX uses the running package version including preview suffixes', () => {
  const source = readFileSync('src-tauri/src/lib.rs', 'utf8');
  const menu = source.slice(source.indexOf('let sidex_menu ='), source.indexOf('let menu = Menu::with_items'));
  expect(menu).toMatch(/PredefinedMenuItem::about\(\s*app,\s*Some\("About SideX"\),\s*Some\(AboutMetadata \{/);
  expect(menu).toContain('version: Some(app.package_info().version.to_string())');
  expect(menu).toContain('icon: app.default_window_icon().cloned()');
});
