import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import onig from 'vscode-oniguruma';
import textmate from 'vscode-textmate';

const read = file => fs.readFileSync(file, 'utf8');

test('theme palette queried during slow initial load is replaced by the loaded palette', async () => {
  const result = await build({ stdin: { contents: `export { ColorThemeData } from './src/vs/workbench/services/themes/common/colorThemeData.ts'; export { URI } from './src/vs/base/common/uri.ts';`, resolveDir: process.cwd() }, bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent' });
  const { ColorThemeData, URI } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const theme = ColorThemeData.fromExtensionTheme({ id: 'Cold', label: 'Cold', uiTheme: 'vs-dark', path: 'cold.json' }, URI.file(path.resolve('cold.json')), { extensionId: 'test.cold', extensionPublisher: 'test', extensionName: 'cold', extensionIsBuiltin: true });
  let resolve;
  const load = theme.ensureLoaded({readExtensionResource: () => new Promise(r => { resolve = r; })});
  const early = theme.tokenColorMap;
  assert.ok(!early.includes('#FF1234'));
  resolve(JSON.stringify({tokenColors:[{scope:'keyword',settings:{foreground:'#FF1234'}}]}));
  await load;
  assert.ok(theme.tokenColorMap.includes('#FF1234'), 'loaded palette must not reuse provisional cache');
  assert.ok(theme.tokenColors.some(rule => rule.settings.foreground === '#FF1234'));
  // The same first-load palette must actually encode the keyword's foreground.
  const wasm = fs.readFileSync('public/onig.wasm');
  await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const registry = new textmate.Registry({ theme: {settings:theme.tokenColors}, colorMap:theme.tokenColorMap, onigLib:Promise.resolve({createOnigScanner:p=>new onig.OnigScanner(p),createOnigString:s=>new onig.OnigString(s)}), loadGrammar:async()=>({scopeName:'source.cold',patterns:[{match:'\\bconst\\b',name:'keyword'}]}) });
  const grammar = await registry.loadGrammar('source.cold');
  const tokens = grammar.tokenizeLine2('const value', textmate.INITIAL).tokens;
  assert.equal(registry.getColorMap()[(tokens[1] >>> 15) & 0x1ff], '#FF1234');
  await assert.rejects(theme.reload({readExtensionResource:async()=>{throw new Error('offline');}}));
  assert.ok(theme.tokenColorMap.includes('#FF1234'), 'failed reload preserves the committed palette');
  registry.dispose();
});

test('first paint publishes theme to worker before resetting tokens and awaits worker theme acknowledgment', () => {
  const source = read('src/vs/workbench/services/textMate/browser/textMateTokenizationFeatureImpl.ts');
  const update = source.slice(source.indexOf('private _updateTheme('), source.indexOf('public async createTokenizer('));
  assert.ok(update.indexOf('this._threadedBackgroundTokenizerFactory.acceptTheme(') < update.indexOf('TokenizationRegistry.setColorMap('));
  const worker = read('src/vs/workbench/services/textMate/browser/backgroundTokenization/threadedBackgroundTokenizerFactory.ts');
  assert.match(worker, /await (?:this\._workerProxy|worker\.proxy)\.\$acceptTheme\(/);
  assert.ok(worker.includes('_fallbackToMainThread()'));
  assert.match(source, /if \(isTauri \|\| isWeb\) \{\s*return import\('vscode-textmate'\)/);
});

test('cold start recovers already-open language models and logs initial highlighting stages', () => {
  const source = read('src/vs/workbench/services/textMate/browser/textMateTokenizationFeatureImpl.ts');
  assert.match(source, /_modelService\.getModels\(\)/);
  for (const name of ['highlight-grammar-registration','highlight-oniguruma','highlight-grammar','highlight-palette','highlight-first-tokens']) {
    assert.ok(source.includes(name), name);
    assert.ok(read('src-tauri/src/commands/logging.rs').includes(name), name);
  }
  assert.ok(read('src/vs/editor/common/model/tokens/tokenizerSyntaxTokenBackend.ts').includes('highlight-model-tokens'));
});
