import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import onig from 'vscode-oniguruma';
import textmate from 'vscode-textmate';

const descriptors = JSON.parse(fs.readFileSync('extensions-meta.json', 'utf8'));
const files = new Map(descriptors.flatMap(d => (d.packageJSON.contributes?.grammars ?? []).map(g => [g.scopeName, path.join('extensions', d.extensionPath, g.path)])));
const vue = descriptors.find(d => d.packageJSON.name === 'vue-basics');
const languages = { vue: 1, html: 2, typescript: 3, javascript: 4, typescriptreact: 5, javascriptreact: 6, css: 7, scss: 8 };

async function tokenizer() {
  const wasm = fs.readFileSync('public/onig.wasm');
  await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const contribution = vue.packageJSON.contributes.grammars.find(g => g.language === 'vue');
  const registry = new textmate.Registry({ onigLib: Promise.resolve({ createOnigScanner: p => new onig.OnigScanner(p), createOnigString: s => new onig.OnigString(s) }), loadGrammar: async scope => {
    const file = files.get(scope);
    return file ? textmate.parseRawGrammar(fs.readFileSync(file, 'utf8'), file) : null;
  }});
  const grammar = await registry.loadGrammarWithConfiguration(contribution.scopeName, languages.vue, {
    embeddedLanguages: Object.fromEntries(Object.entries(contribution.embeddedLanguages).map(([scope, id]) => [scope, languages[id]]))
  });
  let stack = textmate.INITIAL;
  return line => {
    const result = grammar.tokenizeLine(line, stack);
    const encoded = grammar.tokenizeLine2(line, stack);
    stack = result.ruleStack;
    return {
      scopesAt: text => {
        const start = line.indexOf(text);
        assert.notEqual(start, -1);
        return result.tokens.find(t => t.startIndex <= start && t.endIndex > start)?.scopes ?? [];
      },
      languageAt: text => {
        const start = line.indexOf(text);
        assert.notEqual(start, -1);
        let metadata = 0;
        for (let i = 0; i < encoded.tokens.length && encoded.tokens[i] <= start; i += 2) metadata = encoded.tokens[i + 1];
        return metadata & 0xff;
      }
    };
  };
}

function has(result, text, scope) {
  assert.ok(result.scopesAt(text).some(s => s.includes(scope)), `${text}: expected ${scope}, got ${result.scopesAt(text).join(' ')}`);
}

test('Vue template directives, components, slots and inline interpolation tokenize as Vue and TypeScript', async () => {
  assert.ok(vue.packageJSON.contributes.languages.some(l => l.id === 'vue' && l.extensions.includes('.vue')));
  const line = await tokenizer();
  line('<template>');
  const tag = line('<MyCard v-if="count > 0" :title="label + 1" @click.stop="increment(2)" #default="{ item }">{{ count + 3 }}</MyCard>');
  has(tag, 'MyCard', 'entity.name.tag');
  for (const directive of ['v-if', ':title', '@click', '#default']) has(tag, directive, 'attribute-name.directive.vue');
  has(tag, '0', 'constant.numeric');
  has(tag, '1', 'constant.numeric');
  has(tag, '2', 'constant.numeric');
  has(tag, '3', 'constant.numeric');
  assert.equal(tag.languageAt('2'), languages.typescript);
  assert.equal(tag.languageAt('3'), languages.typescript);
  const normal = line('<div title="plain text" v-for="item in items" :[key]="value" />');
  has(normal, 'plain text', 'string');
  has(normal, 'in items', 'keyword');
  has(normal, ':[', 'attribute-name.directive.vue');
  line('</template>');
});

test('Vue SFC script and style attributes retain syntax and embedded language boundaries', async () => {
  const line = await tokenizer();
  const script = line('<script setup lang="ts">');
  has(script, 'setup', 'attribute');
  has(script, '"ts"', 'string');
  const ts = line('const total: number = 42; // comment');
  has(ts, 'const', 'storage.type');
  assert.equal(ts.languageAt('42'), languages.typescript);
  line('</script>');
  const style = line('<style scoped lang="scss">');
  has(style, 'scoped', 'attribute');
  const scss = line('$accent: red;');
  has(scss, '$accent', 'variable');
  assert.equal(scss.languageAt('$accent'), languages.scss);
  line('</style>');
  line('<script>');
  const js = line('const message = "hello";');
  assert.equal(js.languageAt('hello'), languages.javascript);
  line('</script>');
  const html = line('<template><div>text</div></template>');
  has(html, 'div', 'entity.name.tag');
});

test('Vue components named script-* and style-* cannot swallow the rest of the file', async () => {
  const line = await tokenizer();
  line('<template>');
  has(line('<script-card :value="1" />'), 'script-card', 'entity.name.tag');
  has(line('<style-panel v-if="ready" />'), 'style-panel', 'entity.name.tag');
  const interpolation = line('<div>{{ count + 7 }}</div>');
  has(interpolation, '7', 'constant.numeric');
  assert.equal(interpolation.languageAt('7'), languages.typescript);
  line('</template>');
  line('<script setup lang="ts">');
  assert.equal(line('const count: number = 42;').languageAt('42'), languages.typescript);
  line('</script>');
  line('<style>');
  assert.equal(line('.card { color: red; }').languageAt('color'), languages.css);
});

test('Vue multiline SFC start tags select the language declared on a later line', async () => {
  const line = await tokenizer();
  line('<script');
  has(line('  setup'), 'setup', 'attribute');
  has(line('  lang="ts"'), '"ts"', 'string');
  line('>');
  assert.equal(line('const count: number = 55;').languageAt('55'), languages.typescript);
  line('</script>');
  line('<style');
  line('  lang="scss"');
  line('  scoped>');
  const scss = line('$accent: blue;');
  has(scss, '$accent', 'variable');
  assert.equal(scss.languageAt('$accent'), languages.scss);
  line('</style>');
  const tag = line('<template><p>{{ count + 6 }}</p></template>');
  assert.equal(tag.languageAt('6'), languages.typescript);
});

test('Vue JSX, TSX, self-closing external blocks and comments preserve block boundaries', async () => {
  const line = await tokenizer();
  line('<script src="./external.ts" lang="ts" />');
  const comment = line('<!-- <script lang="ts"> -->');
  has(comment, 'script', 'comment');
  line('<script lang="tsx">');
  const tsx = line('const component = <Widget value={33} />;');
  has(tsx, 'Widget', 'entity.name.tag');
  assert.equal(tsx.languageAt('33'), languages.typescriptreact);
  line('</script>');
  line('<script lang="jsx">');
  const jsx = line('const component = <Widget value={44} />;');
  has(jsx, 'Widget', 'entity.name.tag');
  assert.equal(jsx.languageAt('44'), languages.javascriptreact);
  line('</script>');
  const template = line('<template><div>{{ count + 9 }}</div></template>');
  assert.equal(template.languageAt('9'), languages.typescript);
});

test('workbench selects Vue for .vue files and resolves the bundled grammar at desktop resource URLs', async () => {
  const { LanguagesRegistry } = await import('../../src/vs/editor/common/services/languagesRegistry.ts');
  const { TMGrammarFactory } = await import('../../src/vs/workbench/services/textMate/common/TMGrammarFactory.ts');
  const { URI } = await import('../../src/vs/base/common/uri.ts');
  const registry = new LanguagesRegistry(false);
  registry.setDynamicLanguages(descriptors.flatMap(d => d.packageJSON.contributes?.languages ?? []));
  assert.equal(registry.guessLanguageIdByFilepathOrFirstLine(URI.file('/workspace/App.vue'))[0], 'vue');
  const codec = registry.languageIdCodec;
  const wasm = fs.readFileSync('public/onig.wasm');
  await onig.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const onigLib = Promise.resolve({ createOnigScanner: p => new onig.OnigScanner(p), createOnigString: s => new onig.OnigString(s) });
  for (const origin of ['https://tauri.localhost', 'tauri://localhost']) {
    const base = URI.parse(`${origin}/extensions`);
    const definitions = descriptors.flatMap(d => (d.packageJSON.contributes?.grammars ?? []).map(g => ({
      ...g, location: URI.joinPath(base, d.extensionPath, g.path),
      embeddedLanguages: Object.fromEntries(Object.entries(g.embeddedLanguages ?? {}).map(([scope, id]) => [scope, codec.encodeLanguageId(id)])),
      tokenTypes: {}, balancedBracketSelectors: ['*'], unbalancedBracketSelectors: []
    })));
    const readUrls = [];
    const factory = new TMGrammarFactory({ logTrace() {}, logError(message, error) { throw new Error(message, {cause:error}); }, async readFile(uri) {
      readUrls.push(uri.toString());
      assert.ok(uri.toString().startsWith(`${origin}/extensions/`));
      return fs.readFileSync(uri.path.slice(1), 'utf8');
    } }, definitions, textmate, onigLib);
    try {
      const result = await factory.createGrammar('vue', codec.encodeLanguageId('vue'));
      assert.ok(result.grammar);
      const tokenized = result.grammar.tokenizeLine('<div v-if="count > 12">{{ count }}</div>', result.initialState);
      assert.ok(tokenized.tokens.some(t => t.scopes.includes('entity.other.attribute-name.directive.vue')));
      assert.ok(tokenized.tokens.some(t => t.scopes.some(s => s.includes('constant.numeric'))));
      assert.ok(readUrls.some(url => url.endsWith('/vue.tmLanguage.json')));
      assert.ok(readUrls.some(url => url.includes('/typescript-basics/')));
    } finally { factory.dispose(); }
  }
  registry.dispose();
});
