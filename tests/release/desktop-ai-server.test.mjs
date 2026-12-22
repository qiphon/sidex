import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stageAiServer, waitForAiHealth } from '../../scripts/stage-ai-server.js';

for (const [platform, arch, expected] of [['darwin','arm64',['amd64','arm64']], ['win32','x64',['amd64']], ['linux','x64',['amd64']]]) {
  test(`stage AI server for ${platform} (${arch})`, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-ai-stage-'));
    try {
      const calls = [];
      stageAiServer({root, platform, arch, build: (args, options) => {
        assert.equal(options.env.CGO_ENABLED, '1');
        calls.push(options.env.GOARCH);
        fs.writeFileSync(args[args.indexOf('-o') + 1], 'server');
      }});
      assert.deepEqual(calls, expected);
      for (const target of expected) {
        const file = path.join(root,'src-tauri','ai-server',platform+'-'+(target==='amd64'?'x64':target),'sidex-server'+(platform==='win32'?'.exe':''));
        assert.ok(fs.statSync(file).size);
      }
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
  });
}

test('desktop hook stages AI server and Tauri carries it', () => {
  const pkg = JSON.parse(fs.readFileSync('package.json','utf8'));
  const config = JSON.parse(fs.readFileSync('src-tauri/tauri.conf.json','utf8'));
  assert.match(pkg.scripts['build:desktop'], /stage-ai-server\.js/);
  assert.ok(config.bundle.resources.includes('ai-server/**/*'));
  assert.match(fs.readFileSync('src-tauri/src/server.rs','utf8'), /join\("ai-server"\)/);
});

test('missing binary from compiler fails packaging', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'sidex-ai-missing-'));
  try { assert.throws(() => stageAiServer({root,platform:'linux',arch:'x64',build:()=>{}}), /missing|not produced/i); }
  finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('chat resets streaming and surfaces send failures', () => {
  const source = fs.readFileSync('src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts','utf8');
  assert.match(source, /void this\._sendWithContext\(text\)\.catch\(/);
  assert.match(source, /if \(!this\._ws \|\| this\._connectionState !== 'connected'\) \{\s*throw new Error\('AI connection lost before sending'/);
  assert.match(source, /if \(this\._ws !== socket\) \{ return; \}/);
  assert.match(source, /if \(this\._ws !== originalSocket\) \{\s*throw new Error/);
});

test('desktop AI child does not inherit remote analytics configuration', () => {
  const source = fs.readFileSync('src-tauri/src/server.rs','utf8');
  assert.match(source, /\.env_remove\("POSTHOG_API_KEY"\)/);
  assert.match(source, /\.env_remove\("SIDEX_DATABASE_URL"\)/);
});

test('health probe retries until the server reports ready, rejects terminal failures', async () => {
  let calls = 0;
  await waitForAiHealth('http://127.0.0.1:1', { attempts: 3, delay: 0, request: async () => {
    if (++calls === 1) throw new Error('not listening yet');
    return {ok:true,json:async()=>({status:'ok'})};
  }});
  assert.equal(calls,2);
  await assert.rejects(waitForAiHealth('http://127.0.0.1:1',{attempts:2,delay:0,request:async()=>({ok:false})}), /health/i);
});

test('filtering tools by mode preserves the original assistant tool calls for the next provider request', () => {
  const source = fs.readFileSync('sidexai/sidex-server/internal/api/handler.go', 'utf8');
  const start = source.indexOf('assistantMsg := ai.Message{Role: ai.RoleAssistant, Content: fullText, ToolCalls: pendingToolCalls}');
  const filter = source.slice(start, source.indexOf('pendingToolCalls = allowedToolCalls', start));
  assert.match(filter, /sess\.AddMessage\(assistantMsg\)/);
  assert.doesNotMatch(filter, /allowedToolCalls := pendingToolCalls\[:0\]/, 'filtering must not overwrite the stored call IDs');
});

test('release restores only the matching server and still asks Go to validate every build', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-ai-cache-'));
  try {
    const cacheDir = path.join(root, 'cache');
    const inputs = [];
    function stage(value) {
      stageAiServer({ root, platform: 'darwin', arch: 'arm64', cacheDir, build(args, {env}) {
        const out = args[args.indexOf('-o') + 1];
        inputs.push(fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : null);
        assert.ok(args.includes('-buildvcs=false'));
        if (!value) throw Error('compile failed');
        fs.writeFileSync(out, value + env.GOARCH);
      }});
    }
    stage('first-');
    fs.rmSync(path.join(root, 'src-tauri'), {recursive:true});
    stage('second-');
    assert.deepEqual(inputs, [null, null, 'first-amd64', 'first-arm64']);
    assert.throws(() => stage(null), /compile failed/);
    const dir = path.join(root, 'src-tauri/ai-server/darwin-x64');
    assert.equal(fs.readFileSync(path.join(dir, 'sidex-server'), 'utf8'), 'second-amd64');
    assert.equal(fs.existsSync(path.join(dir, 'sidex-server.building')), false);
  } finally { fs.rmSync(root, {recursive:true, force:true}); }
});
