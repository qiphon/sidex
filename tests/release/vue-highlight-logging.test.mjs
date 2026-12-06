import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('Vue scope diagnostics emit bounded lifecycle metadata without URIs or source text', async () => {
  const { vueScopeSpan, vueHighlightSpan } = await import('../../src/vue-highlight-log.ts');
  const events = [];
  const previous = globalThis.__TAURI_INTERNALS__;
  globalThis.__TAURI_INTERNALS__ = { invoke: async (command, args) => { events.push({ command, ...args }); } };
  try {
    const sc = vueScopeSpan('source.ts', 'read');
    sc.ready(); sc.failed();
    vueScopeSpan('text.html.vue', 'parse').failed();
    vueScopeSpan('unknown/private/file.vue', 'read').ready();
    vueHighlightSpan('vue-highlight-model-tokens').ready();
    assert.deepEqual(events.map(e => [e.service,e.state]), [
      ['vue-highlight-read-ts','starting'],['vue-highlight-read-ts','ready'],
      ['vue-highlight-parse-vue','starting'],['vue-highlight-parse-vue','failed'],
      ['vue-highlight-model-tokens','starting'],['vue-highlight-model-tokens','ready']
    ]);
    assert.ok(events.every(e => e.command === 'startup_report' && Object.keys(e).length === 4));
  } finally { globalThis.__TAURI_INTERNALS__ = previous; }
});

test('Vue diagnostic stages are integrated in runtime and accepted by native persistent logging', () => {
  const read = file => fs.readFileSync(file, 'utf8');
  const native = read('src-tauri/src/commands/logging.rs');
  for (const stage of ['language','registration','read-vue','parse-vue','read-ts','parse-ts','read-css','parse-css','fallback','grammar','first-tokens','model-tokens','model-no-support','model-too-large','worker','main-thread','embedded-ts']) {
    assert.ok(native.includes(`"vue-highlight-${stage}"`), stage);
  }
  assert.match(read('src/vs/workbench/services/textMate/common/TMGrammarFactory.ts'), /vueScopeSpan\(scopeName, 'read'\)/);
  assert.match(read('src/vs/workbench/services/textMate/common/TMGrammarFactory.ts'), /vueScopeSpan\(scopeName, 'parse'\)/);
  assert.match(read('src/vs/workbench/services/language/common/languageService.ts'), /vueHighlightSpan\('vue-highlight-language'\)/);
  assert.match(read('src/vs/workbench/services/textMate/browser/textMateTokenizationFeatureImpl.ts'), /vue-highlight-first-tokens/);
  assert.match(read('src/vs/editor/common/model/tokens/tokenizerSyntaxTokenBackend.ts'), /vue-highlight-model-no-support/);
});
