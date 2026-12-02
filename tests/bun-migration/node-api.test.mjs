import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fixture, runtimes } from './helpers.mjs';
import path from 'node:path';

// Each check runs inside the candidate runtime, not in the Node test runner.
// Rollup's native parser is an existing pinned N-API dependency of SideX.
const cases = {
  'binary filesystem and Unicode paths': `
    const fs=require('fs'); const p=require('path').join(process.cwd(),'中文 文件.bin');
    const bytes=Buffer.from([0,255,1,2]);fs.writeFileSync(p,bytes);assert.deepEqual(fs.readFileSync(p),bytes);fs.unlinkSync(p);`,
  'URL and path round trip': `
    const path=require('path'),url=require('url');const p=path.resolve('中文 #测试.ts');assert.equal(url.fileURLToPath(url.pathToFileURL(p)),p);`,
  'Buffer UTF-8 and sliced byte windows': `
    const bytes=Buffer.from('测试🚀');assert.equal(bytes.toString('utf8'),'测试🚀');assert.equal(Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength).toString('utf8'),'测试🚀');`,
  'stream pipeline respects binary boundaries': `
    const {Readable,Writable}=require('stream');const {pipeline}=require('stream/promises');const chunks=[];
    await pipeline(Readable.from([Buffer.from([1,2]),Buffer.from([0,255])]),new Writable({write(chunk,enc,cb){chunks.push(chunk);cb();}}));
    assert.deepEqual(Buffer.concat(chunks),Buffer.from([1,2,0,255]));`,
  'SHA256 and random UUID': `
    const crypto=require('crypto');assert.equal(crypto.createHash('sha256').update('abc').digest('hex'),'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');assert.match(crypto.randomUUID(),/^[0-9a-f-]{36}$/);`,
  'local HTTP server and client': `
    const http=require('http');const server=http.createServer((req,res)=>res.end('ok'));
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));try{
      const result=await new Promise((resolve,reject)=>http.get('http://127.0.0.1:'+server.address().port,res=>{let body='';res.on('data',d=>body+=d);res.on('end',()=>resolve(body));}).on('error',reject));
      assert.equal(result,'ok');
    }finally{server.close();}`,
  'worker_threads round trip': `
    const {Worker}=require('worker_threads');const worker=new Worker("const {parentPort}=require('worker_threads');parentPort.on('message',x=>parentPort.postMessage(x+1));",{eval:true});
    try{const result=await new Promise((resolve,reject)=>{worker.once('message',resolve);worker.once('error',reject);worker.postMessage(41)});assert.equal(result,42);}finally{await worker.terminate();}`,
  'child process execFile argument boundaries': `
    const cp=require('child_process');const result=cp.execFileSync(process.execPath,['-e','console.log(process.argv[1])','中文 file'],{encoding:'utf8'});assert.equal(result.trim(),'中文 file');`,
  'child process exit code and error': `
    const cp=require('child_process');assert.equal(cp.spawnSync(process.execPath,['-e','process.exit(7)']).status,7);`,
  'EventEmitter once and removal': `
    const {EventEmitter}=require('events');const e=new EventEmitter();let calls=0;e.once('x',()=>calls++);e.emit('x');e.emit('x');assert.equal(calls,1);`,
  'timeouts and promises': `
    const {setTimeout}=require('timers/promises');assert.equal(await setTimeout(5,'ok'),'ok');`,
  'native N-API Rollup parser': `
    const {parseAst}=require(${JSON.stringify(path.resolve('node_modules/rollup/dist/parseAst.js'))});const ast=parseAst('const value=42;');
    assert.equal(ast.type,'Program');assert.equal(ast.body[0].type,'VariableDeclaration');`,
};
for(const runtime of runtimes) {
  for(const [name,body] of Object.entries(cases)) {
    test(`${runtime.name}: ${name}`,{skip:!runtime.available},()=>{
      const f=fixture('sidex-bun-node-api-');
      try {
        const script=f.write('probe.cjs',`const assert=require('assert/strict');(async()=>{${body}})().then(()=>console.log('OK')).catch(e=>{console.error(e);process.exitCode=1});`);
        const result=spawnSync(runtime.binary,[...runtime.args,script],{cwd:f.root,encoding:'utf8',timeout:10000});
        assert.equal(result.status,0,result.stderr||String(result.error));
        assert.equal(result.stdout.trim(),'OK');
      } finally {f.dispose();}
    });
  }
}
