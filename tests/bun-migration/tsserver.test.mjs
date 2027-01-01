import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fixture, runtimes, deadline, stopChild } from './helpers.mjs';

for (const runtime of runtimes) {
  test(`${runtime.name}: actual tsserver language features`,{skip:!runtime.available,timeout:30000},async t=>{
    const f=fixture('sidex-bun-ts-');
    const a=f.write('src/a.ts','export interface Shape { area(): number; }\nexport class Circle implements Shape { area(){ return 1; } }\nexport function thing(): number { return 42; }\n');
    const text="import {thing, Shape, Circle} from '@app/a';\nimport {external} from 'demo-dependency';\nthing();\nexternal();\nconst value: Shape = new Circle();\nvalue.area();\n";
    const b=f.write('src/b.ts',text);
    const c=f.write('src/c.ts',"import {thing} from './a';\nthing();\n");
    const d=f.write('node_modules/demo-dependency/index.d.ts','export declare function external(): string;\n');
    f.write('node_modules/demo-dependency/package.json',JSON.stringify({name:'demo-dependency',types:'index.d.ts'}));
    f.write('tsconfig.json',JSON.stringify({compilerOptions:{strict:true,module:'NodeNext',moduleResolution:'NodeNext',baseUrl:'.',paths:{'@app/*':['src/*']}},include:['src/**/*.ts']}));
    // All fixture typings are local; avoid an unrelated typings-installer
    // subprocess retaining the fixture directory on Windows.
    const child=spawn(runtime.binary,[...runtime.args,path.resolve('node_modules/typescript/lib/tsserver.js'),'--disableAutomaticTypingAcquisition'],{cwd:f.root,stdio:['pipe','pipe','pipe']});
    const lines=readline.createInterface({input:child.stdout});
    let seq=0;
    const waiters=new Map();
    lines.on('line',line=>{
      if(!line.startsWith('{'))return;
      const msg=JSON.parse(line);
      if(msg.type==='response'&&waiters.has(msg.request_seq)){
        waiters.get(msg.request_seq)(msg);waiters.delete(msg.request_seq);
      }
    });
    const send=(command,args)=>{const id=++seq;child.stdin.write(JSON.stringify({seq:id,type:'request',command,arguments:args})+'\n');return id;};
    const request=(command,args)=>deadline(new Promise(resolve=>{waiters.set(send(command,args),resolve);}),command,10000);
    const q=(command,line,offset)=>request(command,{file:b,line,offset});
    const same=(actual,expected)=>assert.equal(path.normalize(actual),path.normalize(expected));
    try {
      for(const file of [a,b])send('open',{file,projectRootPath:f.root});
      await t.test('path-alias definition',async()=>same((await q('definition',3,2)).body[0].file,a));
      await t.test('node_modules definition',async()=>same((await q('definition',4,2)).body[0].file,d));
      await t.test('references across unopened files',async()=>assert.ok((await q('references',3,2)).body.refs.some(ref=>path.normalize(ref.file)===path.normalize(c))));
      await t.test('cross-file call hierarchy in both directions',async()=>{
        const prepared = (await q('prepareCallHierarchy', 3, 2)).body;
        const first = Array.isArray(prepared) ? prepared[0] : prepared;
        same(first.file, a);
        const queryItem = (command, item) => request(command, {file: item.file, ...item.selectionSpan.start});
        const incoming = (await queryItem('provideCallHierarchyIncomingCalls', first)).body;
        const caller = incoming.find(call => path.normalize(call.from.file) === path.normalize(b));
        assert.equal(caller.fromSpans[0].start.line, 3);
        const outgoing = (await queryItem('provideCallHierarchyOutgoingCalls', caller.from)).body;
        assert.ok(outgoing.some(call => call.to.name === 'thing' && call.fromSpans[0].start.line === 3));
      });
      await t.test('hover',async()=>assert.match((await q('quickinfo',3,2)).body.displayString,/thing.*number/));
      await t.test('type definition',async()=>same((await q('typeDefinition',5,14)).body[0].file,a));
      await t.test('implementation',async()=>assert.ok((await q('implementation',5,14)).body.some(ref=>path.normalize(ref.file)===path.normalize(a))));
      await t.test('rename',async()=>assert.ok((await q('rename',3,2)).body.locs.some(loc=>path.normalize(loc.file)===path.normalize(c))));
      await t.test('semantic diagnostics',async()=>assert.deepEqual((await request('semanticDiagnosticsSync',{file:b})).body,[]));
      await t.test('unsaved document definition',async()=>{
        send('close',{file:b});send('open',{file:b,fileContent:text+'external();\n',projectRootPath:f.root});
        same((await q('definition',7,2)).body[0].file,d);
      });
      await t.test('completions on unsaved object',async()=>{
        send('close',{file:b});send('open',{file:b,fileContent:text+'value.',projectRootPath:f.root});
        assert.ok((await q('completions',7,7)).body.some(item=>item.name==='area'));
      });
    } finally {lines.close();await stopChild(child);f.dispose();}
  });
}
