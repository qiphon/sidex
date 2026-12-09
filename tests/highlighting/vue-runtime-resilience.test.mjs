import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import onig from 'vscode-oniguruma';
import textmate from 'vscode-textmate';
import { URI } from '../../src/vs/base/common/uri.ts';
import { LanguagesRegistry } from '../../src/vs/editor/common/services/languagesRegistry.ts';
import { TMGrammarFactory } from '../../src/vs/workbench/services/textMate/common/TMGrammarFactory.ts';

const descriptors = JSON.parse(fs.readFileSync('extensions-meta.json', 'utf8'));
const base = URI.parse('tauri://localhost/extensions');
const registry = new LanguagesRegistry(false);
registry.setDynamicLanguages(descriptors.flatMap(d => d.packageJSON.contributes?.languages ?? []));
const codec = registry.languageIdCodec;
const definitions = descriptors.flatMap(d => (d.packageJSON.contributes?.grammars ?? []).map(g => ({
  ...g, location: URI.joinPath(base, d.extensionPath, g.path),
  sourceExtensionId: `${d.packageJSON.publisher}.${d.packageJSON.name}`,
  embeddedLanguages: Object.fromEntries(Object.entries(g.embeddedLanguages ?? {}).map(([scope, id]) => [scope, codec.encodeLanguageId(id)])),
  tokenTypes: {}, balancedBracketSelectors: ['*'], unbalancedBracketSelectors: []
})));
const bundled = definitions.find(g => g.sourceExtensionId === 'sidex.vue-basics');
const brokenOfficial = scopeName => ({ ...bundled, sourceExtensionId: 'Vue.volar', scopeName, location: URI.file('/installed/Vue.volar/syntaxes/vue.json') });
const theme = descriptors.find(d => d.packageJSON.name === 'theme-defaults');
const dark = theme.packageJSON.contributes.themes.find(t => t.id === 'Default Dark Modern');
function themeRules(file) {
  const {config, error} = ts.parseConfigFileTextToJson(file, fs.readFileSync(file, 'utf8'));
  assert.equal(error, undefined);
  return [...(config.include ? themeRules(path.resolve(path.dirname(file), config.include)) : []), ...(config.tokenColors ?? [])];
}
const settings = themeRules(path.join('extensions', theme.extensionPath, dark.path));
const wasm = fs.readFileSync('public/onig.wasm');
const makeFactory = async (defs, failBuiltin = false) => {
  await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const reads = [];
  const logs = [];
  const factory = new TMGrammarFactory({ logTrace: msg => logs.push(msg), logError: (msg) => logs.push(msg), async readFile(uri) {
    reads.push(uri.toString());
    if (uri.scheme === 'file' || (failBuiltin && uri.path.includes('/vue-basics/'))) throw new Error('resource unavailable');
    return fs.readFileSync(uri.path.slice(1), 'utf8');
  } }, defs, textmate, Promise.resolve({ createOnigScanner: p => new onig.OnigScanner(p), createOnigString: s => new onig.OnigString(s) }));
  return {factory, reads, logs};
};

async function assertVueColors(factory) {
  factory.setTheme({settings}, undefined);
  const result = await factory.createGrammar('vue', codec.encodeLanguageId('vue'));
  assert.equal(result.sourceExtensionId, 'sidex.vue-basics');
  assert.ok(result.grammar);
  const tokens = result.grammar.tokenizeLine('<template><div v-if="count > 42">{{ count }}</div></template>', result.initialState).tokens;
  assert.ok(tokens.some(t => t.scopes.some(s => s.includes('entity.name.tag'))));
  assert.ok(tokens.some(t => t.scopes.some(s => s.includes('constant.numeric'))));
  const embedded = result.grammar.tokenizeLine('<script setup lang="ts">const amount = 42;</script>', result.initialState).tokens;
  assert.ok(embedded.some(t => t.scopes.some(s => s.includes('constant.numeric'))));
  const start = result.grammar.tokenizeLine2('<script setup lang="ts">', result.initialState);
  const colored = result.grammar.tokenizeLine2('const amount: number = 42; // comment', start.ruleStack).tokens;
  const foregrounds = new Set();
  for (let index = 1; index < colored.length; index += 2) foregrounds.add((colored[index] >>> 15) & 0x1ff);
  assert.ok(foregrounds.size >= 3, `expected distinct first-paint foregrounds: ${[...foregrounds]}`);
}

test('Vue highlighting survives official-extension scope collisions in either extension order', async () => {
  for (const foreign of [brokenOfficial('text.html.vue'), brokenOfficial('source.vue')]) {
    for (const defs of [[...definitions, foreign], [foreign, ...definitions]]) {
      const {factory, reads} = await makeFactory(defs);
      try { await assertVueColors(factory); assert.ok(!reads.some(url => url.includes('/installed/Vue.volar/'))); }
      finally { factory.dispose(); }
    }
  }
});

test('Vue grammar remains usable when the packaged Vue grammar URL cannot be read', async () => {
  const {factory, logs} = await makeFactory(definitions, true);
  try { await assertVueColors(factory); assert.ok(logs.some(msg => /bundled Vue fallback/i.test(msg))); }
  finally { factory.dispose(); }
});

test('Vue runtime logs distinguish resource read failure from successful fallback and embedded grammar loading', async () => {
  const previous = globalThis.__TAURI_INTERNALS__;
  const events = [];
  globalThis.__TAURI_INTERNALS__ = {invoke: async (command, args) => { if (command === 'startup_report') events.push(args); }};
  try {
    const {factory} = await makeFactory(definitions, true);
    try {
      await assertVueColors(factory);
      const observed = (service, state) => events.some(e => e.service === service && e.state === state);
      assert.ok(observed('vue-highlight-read-vue', 'failed'));
      assert.ok(observed('vue-highlight-fallback', 'ready'));
      assert.ok(observed('vue-highlight-read-ts', 'ready'));
      assert.ok(observed('vue-highlight-parse-ts', 'ready'));
      assert.ok(events.every(e => Object.keys(e).sort().join(',') === 'elapsedMs,service,state'));
    } finally { factory.dispose(); }
  } finally { globalThis.__TAURI_INTERNALS__ = previous; }
});

test('Vue is a default language before extension scanning, and missing contribution is restored', async () => {
  const { builtinVueLanguage, ensureBuiltinVueGrammar } = await import('../../src/vs/workbench/services/textMate/common/builtinVueGrammar.ts');
  const cold = new LanguagesRegistry(false);
  cold.setDynamicLanguages([builtinVueLanguage(base)]);
  try { assert.equal(cold.guessLanguageIdByFilepathOrFirstLine(URI.file('/workspace/App.vue'))[0], 'vue'); }
  finally { cold.dispose(); }
  const withoutVue = definitions.filter(g => g.language !== 'vue');
  const augmented = ensureBuiltinVueGrammar([...withoutVue, brokenOfficial('text.html.vue')], base, codec);
  const {factory} = await makeFactory(augmented);
  try { await assertVueColors(factory); } finally { factory.dispose(); }
});

test('cold start without extension contributions still colors all Vue embedded languages', async () => {
  const { builtinVueLanguages, ensureBuiltinVueGrammar } = await import('../../src/vs/workbench/services/textMate/common/builtinVueGrammar.ts');
  const cold = new LanguagesRegistry(false);
  try {
    cold.setDynamicLanguages(builtinVueLanguages(base));
    for (const id of ['vue', 'html', 'typescript', 'typescriptreact', 'javascript', 'javascriptreact', 'css', 'scss']) {
      assert.ok(cold.isRegisteredLanguageId(id), `early language missing: ${id}`);
    }
    const defs = ensureBuiltinVueGrammar([], base, cold.languageIdCodec);
    for (const scope of ['text.html.vue', 'text.html.basic', 'source.ts', 'source.tsx', 'source.js', 'source.js.jsx', 'source.css', 'source.css.scss']) {
      assert.ok(defs.some(def => def.scopeName === scope), `early grammar missing: ${scope}`);
    }
    const {factory} = await makeFactory(defs);
    try {
      factory.setTheme({settings}, undefined);
      const result = await factory.createGrammar('vue', cold.languageIdCodec.encodeLanguageId('vue'));
      let state = result.initialState;
      const tokenize = line => {
        const tokens = result.grammar.tokenizeLine(line, state);
        state = tokens.ruleStack;
        return tokens.tokens;
      };
      const samples = [
        ['<template><div v-if="count > 42">{{ count }}</div></template>', 'constant.numeric'],
        ['<script setup lang="ts">', 'entity.name.tag'],
        ['const amount: number = 42;', 'constant.numeric'],
        ['</script>', 'entity.name.tag'],
        ['<style scoped lang="scss">', 'entity.name.tag'],
        ['$accent: red;', 'variable'],
      ];
      for (const [line, scope] of samples) assert.ok(tokenize(line).some(t => t.scopes.some(s => s.includes(scope))), `${line}: ${scope}`);
    } finally { factory.dispose(); }
  } finally { cold.dispose(); }
});

test('workbench registers packaged fallback grammars before waiting for the extension point', () => {
  const source = fs.readFileSync('src/vs/workbench/services/textMate/browser/textMateTokenizationFeatureImpl.ts', 'utf8');
  assert.match(source, /this\._handleGrammarsExtPoint\(\[\]\);[\s\S]*?grammarsExtPoint\.setHandler/);
  const languageService = fs.readFileSync('src/vs/workbench/services/language/common/languageService.ts', 'utf8');
  assert.match(languageService, /builtinVueLanguages\([\s\S]*?_registry\.setDynamicLanguages\([\s\S]*?languagesExtPoint\.setHandler/);
});

test('a stalled legacy marketplace injection does not block the bundled Vue grammar', async () => {
  const injection = {
    ...brokenOfficial('vue.legacy.marketplace.injection'),
    language: undefined,
    location: URI.parse('https://example.test/syntaxes/injection.json'),
    injectTo: ['text.html.vue'],
  };
  await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  let requested = false;
  const factory = new TMGrammarFactory({
    logTrace() {},
    logError() {},
    async readFile(uri) {
      if (uri.scheme === 'https') {
        requested = true;
        return new Promise(() => {});
      }
      return fs.readFileSync(uri.path.slice(1), 'utf8');
    },
  }, [...definitions, injection], textmate, Promise.resolve({
    createOnigScanner: patterns => new onig.OnigScanner(patterns),
    createOnigString: value => new onig.OnigString(value),
  }));

  let watchdog;
  try {
    await Promise.race([
      assertVueColors(factory),
      new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error('marketplace grammar blocked Vue highlighting')), 4500); }),
    ]);
    assert.ok(requested, 'the stalled marketplace grammar must be part of the fixture');
  } finally {
    clearTimeout(watchdog);
    factory.dispose();
  }
});
