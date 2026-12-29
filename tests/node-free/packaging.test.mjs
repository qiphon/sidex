import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, installedOxlint } from '../bun-migration/helpers.mjs';
import { stageDesktopRuntimeResources } from '../../scripts/stage-typescript-runtime.js';

for (const platform of ['darwin', 'linux', 'win32']) {
  for (const arch of ['x64', 'arm64']) {
    test(`PACKAGE: ${platform}/${arch} stages Bun and TSRS without downloading or shipping Node`, async () => {
      const f = fixture('sidex-node-free-');
      const ext = platform === 'win32' ? '.exe' : '';
      const packageRequests = [];
      const verified = [];
      try {
        f.write('extensions-rust/typescript-language-extension/sidex.toml', '[extension]\nid="sidex.typescript-language"\nwasm="./ts.wasm"\n');
        f.write('extensions-rust/typescript-language-extension/ts.wasm', Buffer.from([0,97,115,109,13,0,1,0]));
        f.write('src-tauri/extension-host/typescript/lib/tsserver.js', 'fixture');
        installedOxlint(f.write, platform);
        const unpack = async (spec, dest) => {
          packageRequests.push(spec);
          fs.mkdirSync(path.join(dest, 'bin'), {recursive:true});
          if (spec.startsWith('@tsrs/')) {
            fs.writeFileSync(path.join(dest, `tsrs${ext}`), 'fixture');
            fs.writeFileSync(path.join(dest, 'lib.d.ts'), 'fixture');
          } else if (spec.startsWith('@oven/')) {
            fs.writeFileSync(path.join(dest, 'bin', `bun${ext}`), 'fixture');
          } else {
            fs.writeFileSync(path.join(dest, 'bin', `node${ext}`), 'fixture');
          }
        };
        const stage = () => stageDesktopRuntimeResources({root:f.root, platform, arch, unpack, verify: async binary => verified.push(binary)});
        await stage();
        const runtime = path.join(f.root, 'src-tauri/extension-host/runtime');
        for (const target of ['x64','arm64']) {
          const dir = path.join(runtime, `${platform}-${target}`);
          assert.ok(fs.existsSync(path.join(dir, 'bun/bin', `bun${ext}`)));
          assert.ok(fs.existsSync(path.join(dir, 'tsrs', `tsrs${ext}`)));
        }
        assert.deepEqual(verified, [path.join(runtime, `${platform}-${arch}`, 'bun/bin', `bun${ext}`)]);
        assert.deepEqual(packageRequests.filter(spec => !spec.startsWith('@oven/') && !spec.startsWith('@tsrs/')), [], 'unexpected runtime packages');
        for (const target of ['x64','arm64']) {
          assert.equal(fs.existsSync(path.join(runtime, `${platform}-${target}`, 'node')), false, 'legacy Node must not be bundled');
        }
        const count = packageRequests.length;
        await stage();
        assert.equal(packageRequests.length, count, 'staging must be idempotent');
      } finally { f.dispose(); }
    });
  }
}
