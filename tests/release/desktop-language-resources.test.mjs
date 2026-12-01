import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stageDesktopLanguageResources } from '../../scripts/stage-typescript-runtime.js';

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
    await stageDesktopLanguageResources({ root, platform, unpack });
    const host = path.join(root, 'src-tauri/extension-host');
    const wasm = path.join(host, 'wasm-extensions/typescript-language-extension');
    assert.match(fs.readFileSync(path.join(wasm, 'sidex.toml'), 'utf8'), /wasm = "\.\/typescript_language_extension\.wasm"/);
    assert.ok(fs.existsSync(path.join(wasm, component)));
    for (const arch of ['x64', 'arm64']) {
      assert.ok(fs.existsSync(path.join(host, 'runtime', platform + '-' + arch, 'node/bin/node' + exe)));
      assert.ok(fs.existsSync(path.join(host, 'runtime', platform + '-' + arch, 'tsrs/tsrs' + exe)));
      const node = platform === 'win32' ? `node-win-${arch}` : platform === 'darwin' && arch === 'arm64' ? 'node-bin-darwin-arm64' : `node-${platform}-${arch}`;
      assert.ok(packages.some(name => name.startsWith(node + '@')));
      assert.ok(packages.some(name => name.startsWith(`@tsrs/${platform}-${arch}${platform === 'linux' ? '-gnu' : ''}@`)));
    }
    await stageDesktopLanguageResources({ root, platform, unpack });
    assert.equal(packages.length, 4, 'a second packaging pass reuses complete pinned runtimes');
    const config = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json', 'utf8'));
    assert.ok(config.bundle.resources.includes('extension-host/wasm-extensions/**/*'));
    assert.ok(config.bundle.resources.includes('extension-host/runtime/**/*'));
    assert.equal(config.build.beforeBuildCommand, 'npm run build:desktop');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
}
