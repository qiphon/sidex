import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stageDesktopLanguageResources } from '../../scripts/stage-typescript-runtime.js';
import { installedOxc } from '../bun-migration/helpers.mjs';

for (const platform of ['darwin', 'win32', 'linux']) {
test(`desktop packaging stages a self-contained TS component and both ${platform} architectures`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-desktop-language-'));
  const write = (name, content) => {
    const dest = path.join(root, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  };
  try {
    const component = 'typescript_language_extension.wasm';
    write('extensions-rust/typescript-language-extension/sidex.toml',
      `[extension]\nid = "sidex.typescript-language"\nwasm = "../target/wasm32-wasip2/release/${component}"\n`);
    const packages = [];
    const exe = platform === 'win32' ? '.exe' : '';
    const unpack = async (name, dest) => {
      packages.push(name);
      fs.mkdirSync(dest, { recursive: true });
      if (name.startsWith('@tsrs/')) {
        fs.writeFileSync(path.join(dest, 'tsrs' + exe), 'binary');
        fs.writeFileSync(path.join(dest, 'lib.d.ts'), 'library');
      } else {
        fs.mkdirSync(path.join(dest, 'bin'));
        fs.writeFileSync(path.join(dest, 'bin/node' + exe), 'binary');
      }
    };
    await assert.rejects(stageDesktopLanguageResources({ root, platform, unpack }), /TypeScript WASM/);
    write('extensions-rust/target/wasm32-wasip2/release/' + component, Buffer.from([0,97,115,109,13,0,1,0]));
    write('src-tauri/extension-host/typescript/lib/tsserver.js', 'server');
    installedOxc(write, platform);
    await stageDesktopLanguageResources({ root, platform, unpack });
    const host = path.join(root, 'src-tauri/extension-host');
    for (const arch of ['x64', 'arm64']) {
      assert.ok(fs.existsSync(path.join(host, 'runtime', platform + '-' + arch, 'oxfmt/dist/cli.js')));
      const codec = path.join(host, 'runtime', platform + '-' + arch, 'iconv');
      assert.ok(fs.existsSync(path.join(codec, 'LICENSE')));
      assert.ok(fs.existsSync(path.join(codec, 'iconv-lite-umd.js.LICENSE.txt')));
      const { default: iconv } = await import(pathToFileURL(path.join(codec, 'iconv-lite-umd.cjs')).href);
      assert.equal(iconv.decode(Uint8Array.of(0xd6, 0xd0, 0xce, 0xc4), 'gbk'), '中文');
    }
    const wasm = path.join(host, 'wasm-extensions/typescript-language-extension');
    assert.match(fs.readFileSync(path.join(wasm, 'sidex.toml'), 'utf8'), /wasm = "\.\/typescript_language_extension\.wasm"/);
    assert.ok(fs.existsSync(path.join(wasm, component)));
    for (const arch of ['x64', 'arm64']) {
      assert.equal(fs.existsSync(path.join(host, 'runtime', platform + '-' + arch, 'node')), false);
      assert.ok(fs.existsSync(path.join(host, 'runtime', platform + '-' + arch, 'tsrs/tsrs' + exe)));
      assert.ok(packages.some(name => name.startsWith(`@tsrs/${platform}-${arch}${platform === 'linux' ? '-gnu' : ''}@`)));
    }
    await stageDesktopLanguageResources({ root, platform, unpack });
    assert.equal(packages.length, 2, 'a second packaging pass reuses complete pinned runtimes without Node');
    const config = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8'));
    assert.ok(config.bundle.resources.includes('extension-host/wasm-extensions/**/*'));
    assert.ok(config.bundle.resources.includes('extension-host/runtime/**/*'));
    assert.match(config.build.beforeBuildCommand, /^(?:npm|bun) run build:desktop$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}

test('desktop bundles keep all host scripts together and release lookup avoids build paths', () => {
  const { bundle } = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8'));
  const scripts = fs.readdirSync('src-tauri/extension-host').filter(name => name.endsWith('.cjs'));
  assert.ok(scripts.includes('server.cjs'));
  for (const name of scripts) {
    assert.ok(bundle.resources.includes('extension-host/' + name), name);
  }
  const source = fs.readFileSync('src-tauri/src/commands/extension_platform.rs', 'utf8');
  const resolver = source.slice(source.indexOf('pub fn resolve_server_script'), source.indexOf('pub fn resolve_builtin_extensions_dir'));
  assert.match(resolver, /#\[cfg\(debug_assertions\)\]\s*\{[^}]*CARGO_MANIFEST_DIR/);
  assert.match(resolver, /Resources/);
});

test('CLI windows launch the physical executable and desktop consumers share bundle resolution', () => {
  const read = file => fs.readFileSync('src-tauri/src/' + file, 'utf8');
  const main = read('main.rs');
  const spawn = main.slice(main.indexOf('fn spawn_desktop'), main.indexOf('fn launched_from_shell'));
  assert.match(spawn, /canonicalize\(\)\?/);
  assert.ok(spawn.indexOf('canonicalize') < spawn.indexOf('Command::new'));
  for (const file of ['commands/extension_platform.rs', 'commands/backup.rs', 'commands/terminal.rs', 'server.rs']) {
    assert.doesNotMatch(read(file), /BaseDirectory::Resource|\.resource_dir\(\)/, file);
  }
  const platform = read('commands/extension_platform.rs');
  assert.match(platform, /extension-host\/typescript\/lib\/tsserver\.js/);
  assert.match(platform, /#\[cfg\(debug_assertions\)\][^#]*node_modules\/typescript\/lib\/tsserver\.js/);
});
