import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import onig from 'vscode-oniguruma';
import textmate from 'vscode-textmate';

test('bundled Dark Modern theme yields distinct foreground colors for TS and Vue', async () => {
  const descriptors = JSON.parse(fs.readFileSync('extensions-meta.json', 'utf8'));
  const theme = descriptors.find(d => d.packageJSON.name === 'theme-defaults');
  assert.ok(theme, 'default themes must be available offline');
  const modern = theme.packageJSON.contributes.themes.find(t => t.id === 'Default Dark Modern' && theme.packageNLS[t.label.slice(1, -1)] === 'Dark Modern');
  assert.ok(modern);
  const readTheme = file => {
    const {config, error} = ts.parseConfigFileTextToJson(file, fs.readFileSync(file, 'utf8'));
    assert.equal(error, undefined);
    return [...(config.include ? readTheme(path.resolve(path.dirname(file), config.include)) : []), ...(config.tokenColors ?? [])];
  };
  const settings = readTheme(path.join('extensions', theme.extensionPath, modern.path));
  assert.ok(settings.length > 20);
  const grammars = new Map();
  const languages = new Map();
  for (const descriptor of descriptors) for (const grammar of descriptor.packageJSON.contributes?.grammars ?? []) {
    grammars.set(grammar.scopeName, path.join('extensions', descriptor.extensionPath, grammar.path));
    if (grammar.language) languages.set(grammar.language, grammar.scopeName);
  }
  const wasm = fs.readFileSync('public/onig.wasm');
  await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const registry = new textmate.Registry({ theme: { settings }, onigLib: Promise.resolve({ createOnigScanner: p => new onig.OnigScanner(p), createOnigString: s => new onig.OnigString(s) }), loadGrammar: async scope => {
    const file = grammars.get(scope);
    return file ? textmate.parseRawGrammar(fs.readFileSync(file, 'utf8'), file) : null;
  }});
  for (const id of ['typescript', 'vue']) {
    const grammar = await registry.loadGrammar(languages.get(id));
    let state = textmate.INITIAL;
    if (id === 'vue') state = grammar.tokenizeLine2('<script setup lang="ts">', state).ruleStack;
    const tokens = grammar.tokenizeLine2('const value: string = "hello"; // comment', state).tokens;
    const colors = new Set();
    for (let i = 1; i < tokens.length; i += 2) colors.add((tokens[i] >>> 15) & 0x1ff);
    assert.ok(colors.size >= 3, `${id}: actual foreground colors ${[...colors]}`);
  }
});
