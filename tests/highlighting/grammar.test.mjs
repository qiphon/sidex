import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import onig from 'vscode-oniguruma';
import textmate from 'vscode-textmate';

test('setup provides offline TS, TSX, JS and JSX grammars and actual colored tokens', async () => {
  execFileSync(process.execPath, ['scripts/generate-extension-meta.js']);
  const descriptors = JSON.parse(fs.readFileSync('extensions-meta.json', 'utf8'));
  const grammars = new Map();
  const languages = new Map();
  for (const d of descriptors) for (const g of d.packageJSON.contributes?.grammars ?? []) {
    const file = path.join('extensions', d.extensionPath, g.path);
    grammars.set(g.scopeName, file);
    if (g.language) languages.set(g.language, g.scopeName);
  }
  const wasm = fs.readFileSync('public/onig.wasm');
  await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const registry = new textmate.Registry({ onigLib: Promise.resolve({ createOnigScanner: p => new onig.OnigScanner(p), createOnigString: s => new onig.OnigString(s) }), loadGrammar: async scope => {
    const file = grammars.get(scope);
    return file ? textmate.parseRawGrammar(fs.readFileSync(file, 'utf8'), file) : null;
  }});
  for (const id of ['typescript', 'typescriptreact', 'javascript', 'javascriptreact']) {
    assert.ok(languages.has(id), `missing grammar for ${id}`);
    const grammar = await registry.loadGrammar(languages.get(id));
    const { tokens } = grammar.tokenizeLine('const value = "hello"; // comment');
    for (const scope of ['keyword', 'string', 'comment']) assert.ok(tokens.some(t => t.scopes.some(s => s.includes(scope))), `${id}: ${scope}`);
  }
});
