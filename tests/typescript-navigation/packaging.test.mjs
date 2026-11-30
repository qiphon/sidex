import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('postbuild stages TypeScript runtime as a native bundle resource', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'sidex-ts-runtime-'));
  try {
    const src=path.join(root,'node_modules/typescript/lib');fs.mkdirSync(src,{recursive:true});
    for (const name of ['tsserver.js','typescript.js','lib.d.ts']) fs.writeFileSync(path.join(src,name),name);
    const result=spawnSync(process.execPath,[path.resolve('scripts/postbuild.js')],{cwd:root,encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
    for(const name of ['tsserver.js','typescript.js','lib.d.ts']) assert.equal(fs.readFileSync(path.join(root,'src-tauri/extension-host/typescript/lib',name),'utf8'),name);
    const config=JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json','utf8'));
    assert.ok(config.bundle.resources.some(r=>r.includes('extension-host/typescript/')));
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});
