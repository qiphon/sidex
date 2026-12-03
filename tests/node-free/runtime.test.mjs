import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fixture, bun } from '../bun-migration/helpers.mjs';

// Run the actual candidate executable, never a simulated Node API or fallback.
const probes = {
  'Bun engine identity': `assert.ok(process.versions.bun);`,
  'async filesystem errors and Unicode filenames': `
    const fs=require('node:fs/promises'); const file='空 格🚀.txt';
    await fs.writeFile(file,'中文'); assert.equal(await fs.readFile(file,'utf8'),'中文');
    await fs.rename(file,'renamed.txt'); await assert.rejects(fs.readFile(file),{code:'ENOENT'});
    await fs.unlink('renamed.txt');`,
  'Windows and POSIX path semantics': `
    const p=require('node:path'); assert.equal(p.win32.join('C:\\\\','a','..','b'),'C:\\\\b');
    assert.equal(p.posix.normalize('/a/../b/'),'/b/');`,
  'compression round trip and corrupt input': `
    const z=require('node:zlib'); const input=Buffer.from('测试🚀'.repeat(1000));
    assert.deepEqual(z.gunzipSync(z.gzipSync(input)),input); assert.throws(()=>z.gunzipSync(Buffer.from('invalid')));`,
  'async context isolated between concurrent operations': `
    const {AsyncLocalStorage}=require('node:async_hooks'); const storage=new AsyncLocalStorage();
    const results=await Promise.all([1,2,3].map(n=>storage.run(n,async()=>{await new Promise(r=>setTimeout(r,5));return storage.getStore()})));
    assert.deepEqual(results,[1,2,3]);assert.equal(storage.getStore(),undefined);`,
  'vm context isolation': `
    const vm=require('node:vm');const scope={value:7};
    assert.equal(vm.runInNewContext('value * 6',scope),42);assert.equal(globalThis.value,undefined);`,
  'module resolution and missing dependency': `
    const fs=require('node:fs');fs.mkdirSync('node_modules/local-demo',{recursive:true});
    fs.writeFileSync('node_modules/local-demo/package.json',JSON.stringify({name:'local-demo',main:'index.cjs'}));
    fs.writeFileSync('node_modules/local-demo/index.cjs','module.exports={value:42}');
    assert.equal(require('local-demo').value,42);assert.match(require.resolve('local-demo'),/index\\.cjs$/);
    assert.throws(()=>require('sidex-fixture-missing-module'));`,
  'subprocess uses Bun and propagates exit code': `
    const cp=require('node:child_process');const child=cp.spawnSync(process.execPath,['-e','console.log(Boolean(process.versions.bun));process.exit(7)'],{encoding:'utf8'});
    assert.equal(child.status,7);assert.equal(child.stdout.trim(),'true');`,
};
for (const [name, code] of Object.entries(probes)) {
  test(`RUNTIME: ${name}`, () => {
    const f = fixture('sidex-bun-only-api-');
    try {
      const script = f.write('probe.cjs', `const assert=require('node:assert/strict');(async()=>{assert.ok(process.versions.bun);${code}})().catch(e=>{console.error(e);process.exitCode=1});`);
      const result = spawnSync(bun, ['--no-install', script], {cwd:f.root, encoding:'utf8', timeout:10000});
      assert.equal(result.status, 0, result.error?.message || result.stderr || 'Bun probe failed');
    } finally { f.dispose(); }
  });
}
