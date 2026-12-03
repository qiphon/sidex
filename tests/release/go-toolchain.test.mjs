import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getGoArchive, resolveGoToolchain, verifyGoArchive } from '../../scripts/go-toolchain.js';

test('Go SDK fallback is pinned for all desktop host architectures', () => {
  for (const platform of ['darwin','linux','win32']) for (const arch of ['x64','arm64']) {
    const archive = getGoArchive(platform,arch);
    assert.match(archive.sha256,/^[a-f0-9]{64}$/);
    assert.ok(archive.filename.includes(platform === 'win32' ? 'windows' : platform));
    assert.ok(archive.filename.includes(arch === 'x64' ? 'amd64' : 'arm64'));
    assert.ok(archive.filename.endsWith(platform === 'win32' ? '.zip' : '.tar.gz'));
  }
});

test('missing or obsolete Go resolves a host SDK, not the cross-compilation target', () => {
  for (const output of [null,'go version go1.25.9 darwin/arm64','Go: Unknown option: version']) {
    let installed = false;
    const sdk = resolveGoToolchain({platform:'darwin',arch:'arm64',explicitBinary:'',probe:()=>output,install:archive=>{
      installed = true;
      assert.match(archive.filename,/darwin-arm64\.tar\.gz$/);
      return {binary:'/tmp/go/bin/go',dispose(){}};
    }});
    assert.ok(installed);
    assert.equal(sdk.binary,'/tmp/go/bin/go');
  }
});

test('a compatible existing Go is reused and an invalid explicit override fails', () => {
  const install = () => assert.fail('must not install');
  assert.equal(resolveGoToolchain({explicitBinary:'',probe:()=> 'go version go1.26.11 linux/amd64',install}).binary,'go');
  assert.equal(resolveGoToolchain({explicitBinary:'/sdk/go',probe:()=> 'go version go1.27.0 linux/amd64',install}).binary,'/sdk/go');
  assert.throws(()=>resolveGoToolchain({explicitBinary:'/missing/go',probe:()=>null,install}),/SIDEX_GO_BINARY/);
});

test('Go SDK download checksum must match before extraction', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sidex-go-test-'));
  try {
    const archive = path.join(dir,'archive');
    fs.writeFileSync(archive,'fixture');
    const hash = createHash('sha256').update('fixture').digest('hex');
    assert.doesNotThrow(()=>verifyGoArchive(archive,hash));
    assert.throws(()=>verifyGoArchive(archive,'0'.repeat(64)),/checksum/i);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
