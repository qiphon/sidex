import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import onig from 'vscode-oniguruma';
import textmate from 'vscode-textmate';

const read = file => fs.readFileSync(file, 'utf8');

test('macOS custom protocol loads WASM without relying on location.origin', async () => {
  assert.equal(new URL('tauri://localhost/index.html').origin, 'null');
  const { resolveTextMateWasmUrl, loadTextMateWasm } = await import('../../src/vs/workbench/services/textMate/common/textMateAsset.ts');
  assert.equal(resolveTextMateWasmUrl('tauri://localhost/index.html?folder=x'), 'tauri://localhost/onig.wasm');
  assert.equal(resolveTextMateWasmUrl('https://tauri.localhost/index.html'), 'https://tauri.localhost/onig.wasm');
  const body = fs.readFileSync('public/onig.wasm');
  const bytes = await loadTextMateWasm('tauri://localhost/onig.wasm', async () => new Response(body));
  assert.equal(bytes.byteLength, body.length);
  await assert.rejects(loadTextMateWasm('tauri://localhost/onig.wasm', async () => new Response('<!doctype html>')), /WASM/);
  assert.match(read('index.html'), /new URL\('\/src\/', window\.location\.href\)/);
  assert.match(read('src/vs/workbench/services/textMate/browser/textMateTokenizationFeatureImpl.ts'), /resolveTextMateWasmUrl\(globalThis\.location\.href\)/);
  assert.match(read('src/vs/workbench/services/textMate/browser/backgroundTokenization/threadedBackgroundTokenizerFactory.ts'), /resolveTextMateWasmUrl\(globalThis\.location\.href\)/);
});

test('desktop extension grammar reads use the original file URI; local assets skip gallery initialization', () => {
  const source = read('src/vs/platform/extensionResourceLoader/browser/extensionResourceLoaderService.ts');
  assert.match(source, /uri\.scheme === Schemas\.file[\s\S]*?_fileService\.readFile\(uri\)[\s\S]*?FileAccess\.uriToBrowserUri\(uri\)/);
  assert.match(source, /!isLocalWorkbenchResource[\s\S]*?isExtensionGalleryResource\(uri\)/);
  const worker = read('src/vs/workbench/services/textMate/browser/backgroundTokenization/worker/textMateTokenizationWorker.worker.ts');
  assert.match(worker, /import\('vscode-textmate'\)/);
  assert.match(worker, /import\('vscode-oniguruma'\)/);
  assert.match(worker, /loadTextMateWasm\(onigurumaWASMUri\)/);
});

test('offline Vue SFC highlights template tags, TypeScript, interpolations and CSS', async () => {
  execFileSync(process.execPath, ['scripts/generate-extension-meta.js']);
  const descriptors = JSON.parse(read('extensions-meta.json'));
  const grammarFiles = new Map();
  let vueScope;
  for (const d of descriptors) for (const grammar of d.packageJSON.contributes?.grammars ?? []) {
    grammarFiles.set(grammar.scopeName, path.join('extensions', d.extensionPath, grammar.path));
    if (grammar.language === 'vue') vueScope = grammar.scopeName;
  }
  assert.ok(vueScope, 'Vue grammar must be built in');
  const wasm = fs.readFileSync('public/onig.wasm');
  await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const registry = new textmate.Registry({ onigLib: Promise.resolve({ createOnigScanner: p => new onig.OnigScanner(p), createOnigString: s => new onig.OnigString(s) }), loadGrammar: async scope => {
    const file = grammarFiles.get(scope);
    return file ? textmate.parseRawGrammar(read(file), file) : null;
  }});
  const grammar = await registry.loadGrammar(vueScope);
  let state = textmate.INITIAL;
  const tokenize = line => {
    const result = grammar.tokenizeLine(line, state);
    state = result.ruleStack;
    return result.tokens.flatMap(token => token.scopes);
  };
  tokenize('<template>');
  assert.ok(tokenize('<div class="item">').some(scope => scope.includes('entity.name.tag')));
  assert.ok(tokenize('{{ value + 1 }}').some(scope => scope.includes('constant.numeric')));
  tokenize('</div>'); tokenize('</template>');
  tokenize('<script setup lang="ts">');
  const ts = tokenize('const value: string = "hello"; // comment');
  assert.ok(ts.some(scope => scope.includes('keyword')));
  assert.ok(ts.some(scope => scope.includes('string')));
  assert.ok(ts.some(scope => scope.includes('comment')));
  tokenize('</script>'); tokenize('<style scoped>');
  assert.ok(tokenize('.item { color: red; }').some(scope => scope.includes('property-name')));
});
