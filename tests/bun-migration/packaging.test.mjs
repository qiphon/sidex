import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture } from './helpers.mjs';
import * as staging from '../../scripts/stage-typescript-runtime.js';

for (const platform of ['linux','darwin','win32']) {
  test(`Bun packaging: ${platform} x64 and arm64, reuse and missing executable`,async t=>{
    const f=fixture('sidex-bun-packaging-');
    const exe=platform==='win32'?'bun.exe':'bun';
    const packages=[];
    const unpack=async(spec,dest)=>{
      packages.push(spec);
      fs.mkdirSync(path.join(dest,'bin'),{recursive:true});
      fs.writeFileSync(path.join(dest,'bin',exe),'test-binary');
    };
    try {
      await t.test('stages both architectures',async()=>{
        await staging.stageBunRuntimeResources({root:f.root,platform,unpack});
        for(const arch of ['x64','arm64']){
          assert.ok(fs.existsSync(path.join(f.root,`src-tauri/extension-host/runtime/${platform}-${arch}/bun/bin/${exe}`)));
          const pkgPlatform=platform==='win32'?'windows':platform;
          assert.ok(packages.includes(`@oven/bun-${pkgPlatform}-${arch==='arm64'?'aarch64':'x64'}@1.4.5`));
        }
      });
      await t.test('idempotent when already staged',async()=>{
        await staging.stageBunRuntimeResources({root:f.root,platform,unpack});
        assert.equal(packages.length,2);
      });
      await t.test('fails for missing executable rather than incomplete installer',async()=>{
        const missing=fixture('sidex-bun-missing-');
        try {
          await assert.rejects(staging.stageBunRuntimeResources({root:missing.root,platform,unpack:async()=>{}}),/Bun executable/);
        } finally {missing.dispose();}
      });
    } finally{f.dispose();}
  });
}
