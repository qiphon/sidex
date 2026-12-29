import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fixture, installedOxlint } from './helpers.mjs';
import * as staging from '../../scripts/stage-typescript-runtime.js';

const bunVersion = '1.5.0';

test('Bun versions match across package manifests, the dev container and CI', () => {
  const read = file => fs.readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
  for (const file of ['package.json', 'infrastructure/marketplace-proxy/package.json']) {
    assert.equal(JSON.parse(read(file)).packageManager, `bun@${bunVersion}`, file);
  }
  assert.equal(read('.devcontainer/Dockerfile').match(/bun-v([\d.]+)/)?.[1], bunVersion);
  for (const workflow of ['audit', 'fmt', 'lint-js', 'release']) {
    const source = read(`.github/workflows/${workflow}.yml`);
    const versions = [...source.matchAll(/^\s*bun-version:\s*(\S+)/gm)].map(match => match[1]);
    const setups = source.match(/uses:\s*oven-sh\/setup-bun@/g) ?? [];
    assert.ok(setups.length > 0, workflow);
    assert.deepEqual(versions, setups.map(() => bunVersion), workflow);
  }
});

test('normal desktop build stages Bun and verifies its actual host architecture without Node fallback', async () => {
  const f = fixture('sidex-default-bun-');
  try {
    const component = 'typescript_language_extension.wasm';
    f.write('extensions-rust/typescript-language-extension/sidex.toml',
      `[extension]\nid = "sidex.typescript-language"\nwasm = "../target/wasm32-wasip2/release/${component}"\n`);
    f.write('extensions-rust/target/wasm32-wasip2/release/' + component, Buffer.from([0,97,115,109,13,0,1,0]));
    f.write('src-tauri/extension-host/typescript/lib/tsserver.js', 'server');
    installedOxlint(f.write, 'linux');
    const packages = [];
    const unpack = async (spec, dest) => {
      packages.push(spec);
      fs.mkdirSync(dest,{recursive:true});
      if (spec.startsWith('@tsrs/')) {
        fs.writeFileSync(path.join(dest,'tsrs'),'binary');
        fs.writeFileSync(path.join(dest,'lib.d.ts'),'library');
      } else {
        fs.mkdirSync(path.join(dest,'bin'),{recursive:true});
        fs.writeFileSync(path.join(dest,'bin',spec.startsWith('@oven/')?'bun':'node'),'binary');
      }
    };
    const verified = [];
    await staging.stageDesktopRuntimeResources({root:f.root,platform:'linux',arch:'arm64',unpack,verify:async (binary,root)=>{
      assert.equal(root,f.root);
      assert.ok(fs.existsSync(binary));
      verified.push(binary);
    }});
    assert.deepEqual(verified,[path.join(f.root,'src-tauri/extension-host/runtime/linux-arm64/bun/bin/bun')]);
    for(const arch of ['x64','arm64']){
      for(const binary of ['bun/bin/bun','tsrs/tsrs']){
        assert.ok(fs.existsSync(path.join(f.root,'src-tauri/extension-host/runtime/linux-'+arch,binary)),binary);
      }
      assert.equal(fs.existsSync(path.join(f.root,'src-tauri/extension-host/runtime/linux-'+arch,'node')),false);
    }
    assert.equal(packages.length,4);
    await assert.rejects(staging.stageDesktopRuntimeResources({root:f.root,platform:'linux',arch:'x64',unpack,verify:async()=>{throw new Error('Bun verification failed');}}),/Bun verification failed/);
  } finally {f.dispose();}
});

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
        const cached = `src-tauri/extension-host/runtime/${platform}-x64/bun`;
        f.write(`${cached}/version.txt`, '1.4.5');
        f.write(`${cached}/bin/${exe}`, 'outdated-binary');
        await staging.stageBunRuntimeResources({root:f.root,platform,unpack});
        assert.equal(fs.readFileSync(path.join(f.root,cached,'version.txt'),'utf8'), bunVersion);
        assert.equal(fs.readFileSync(path.join(f.root,cached,'bin',exe),'utf8'), 'test-binary');
        for(const arch of ['x64','arm64']){
          assert.ok(fs.existsSync(path.join(f.root,`src-tauri/extension-host/runtime/${platform}-${arch}/bun/bin/${exe}`)));
          const pkgPlatform=platform==='win32'?'windows':platform;
          assert.ok(packages.includes(`@oven/bun-${pkgPlatform}-${arch==='arm64'?'aarch64':'x64'}@${bunVersion}`));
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
