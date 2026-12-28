import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';
import { Emitter } from '../../src/vs/base/common/event.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { LanguageConfigurationRegistry } from '../../src/vs/editor/common/languages/languageConfigurationRegistry.ts';
import { LanguageConfigurationFileHandler } from '../../src/vs/workbench/contrib/codeEditor/common/languageConfigurationExtensionPoint.ts';

const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture(read) {
  const registry = new LanguageConfigurationRegistry();
  const requested = new Emitter();
  const changed = new Emitter();
  const files = new Map();
  const reads = [];
  const warnings = [];
  const handler = new LanguageConfigurationFileHandler({
    onDidRequestBasicLanguageFeatures: requested.event,
    onDidChange: changed.event,
    getConfigurationFiles: id => files.get(id) ?? []
  }, {
    readExtensionResource: async uri => { reads.push(uri.path); return read(uri.path); }
  }, registry, { warn: message => warnings.push(message) });
  return {
    files, reads, warnings, registry,
    async open(id) { requested.fire(id); await tick(); },
    async refresh() { changed.fire(); await tick(); },
    config: id => registry.getLanguageConfiguration(id)?.underlyingConfig,
    dispose() { handler.dispose(); requested.dispose(); changed.dispose(); registry.dispose(); }
  };
}

test('built-in JSONC pair rules load on demand and preserve language-specific behavior', async () => {
  const f = fixture(path => readFileSync('extensions' + path, 'utf8'));
  try {
    for (const [language, directory] of [['typescript', 'typescript-basics'], ['python', 'python'], ['vue', 'vue-basics']]) {
      const uri = URI.parse('tauri://localhost/' + directory + '/language-configuration.json');
      f.files.set(language, [uri, uri]);
    }
    expect(f.reads).toEqual([]);
    await f.open('typescript');
    await f.refresh();
    expect(f.reads).toEqual(['/typescript-basics/language-configuration.json']);
    const ts = f.config('typescript');
    expect(ts.brackets).toContainEqual(['{', '}']);
    expect(ts.colorizedBracketPairs).toContainEqual(['<', '>']);
    expect(ts.autoClosingPairs.some(pair => pair.open === '<')).toBe(false);
    expect(ts.autoCloseBefore).toContain('>');
    expect(ts.surroundingPairs).toContainEqual({ open: '[', close: ']' });
    await f.open('python');
    expect(f.config('python').autoClosingPairs).toContainEqual({ open: 'f"', close: '"', notIn: ['string', 'comment'] });
    await f.open('vue');
    expect(f.config('vue').brackets).toContainEqual(['(', ')']);
    expect(f.warnings).toEqual([]);
  } finally { f.dispose(); }
});

test('language files supply line, block and column-one comment tokens to the editor', async () => {
  const f = fixture(path => readFileSync('extensions' + path, 'utf8'));
  try {
    for (const [directory, comments] of [
      ['typescript-basics', { lineCommentToken: '//', blockCommentStartToken: '/*', blockCommentEndToken: '*/' }],
      ['python', { lineCommentToken: '#' }],
      ['make', { lineCommentToken: '#', lineCommentNoIndent: true }],
      ['vue-basics', { blockCommentStartToken: '<!--', blockCommentEndToken: '-->' }]
    ]) {
      f.files.set(directory, [URI.file('/' + directory + '/language-configuration.json')]);
      await f.open(directory);
      expect(f.registry.getLanguageConfiguration(directory)?.comments).toMatchObject(comments);
    }
  } finally { f.dispose(); }
});

test('malformed comment tokens do not mask earlier rules or discard valid siblings', async () => {
  const f = fixture(path => JSON.stringify({
    '/line': { comments: { lineComment: '//', blockComment: ['/*', ''] } },
    '/invalid': { comments: { lineComment: { comment: 123 }, blockComment: ['/*'] } },
    '/block': { comments: { lineComment: '', blockComment: ['<!--', '-->'] } },
    '/object': { comments: { lineComment: { comment: '#', noIndent: 'false' } } }
  }[path]));
  try {
    f.files.set('demo', [URI.file('/line'), URI.file('/invalid')]);
    await f.open('demo');
    expect(f.config('demo').comments).toEqual({ lineComment: '//' });
    f.files.set('demo', [URI.file('/block')]);
    await f.refresh();
    expect(f.config('demo').comments).toEqual({ blockComment: ['<!--', '-->'] });
    f.files.set('demo', [URI.file('/object')]);
    await f.refresh();
    expect(f.registry.getLanguageConfiguration('demo').comments.lineCommentToken).toBe('#');
    expect(f.registry.getLanguageConfiguration('demo').comments.lineCommentNoIndent).toBeFalsy();
  } finally { f.dispose(); }
});

test('late extension scans replace stale rules and never override programmatic registrations', async () => {
  const pending = Promise.withResolvers();
  const f = fixture(path => path === '/old' ? pending.promise : '{"brackets":[["{","}"]],"colorizedBracketPairs":[]}');
  try {
    await f.open('demo');
    f.files.set('demo', [URI.file('/old')]);
    await f.refresh();
    f.files.set('demo', [URI.file('/new')]);
    await f.refresh();
    pending.resolve('{"brackets":[["(",")"]]}');
    await tick();
    expect(f.config('demo')?.brackets).toEqual([['{', '}']]);
    expect(f.config('demo').colorizedBracketPairs).toEqual([]);
    const override = f.registry.register('demo', { brackets: [['a', 'b']] }, 100);
    expect(f.config('demo').brackets).toEqual([['a', 'b']]);
    override.dispose();
    f.files.delete('demo');
    await f.refresh();
    expect(f.config('demo')).toBeUndefined();
  } finally { f.dispose(); }
});

test('invalid extensions cannot break valid bracket rules or introduce empty delimiters', async () => {
  const f = fixture(path => {
    if (path === '/missing') throw Error('missing');
    if (path === '/broken') return '{';
    return JSON.stringify({
      brackets: [null, [''], ['', 'x'], ['a', 3], ['[', ']']],
      autoClosingPairs: [['(', ')'], { open: '{', close: '}', notIn: 5 }, null],
      surroundingPairs: [{ open: '«', close: '»' }], autoCloseBefore: false
    });
  });
  try {
    f.files.set('test', ['/missing', '/broken', '/valid'].map(path => URI.file(path)));
    await f.open('test');
    expect(f.config('test')?.brackets).toEqual([['[', ']']]);
    expect(f.config('test').autoClosingPairs).toEqual([{ open: '(', close: ')' }]);
    expect(f.config('test').surroundingPairs).toEqual([{ open: '«', close: '»' }]);
    expect(f.config('test').autoCloseBefore).toBeUndefined();
    expect(f.warnings.length).toBeGreaterThanOrEqual(2);
  } finally { f.dispose(); }
});

test('extension pair exclusions reach Monaco as token names and disposal removes only the active override', () => {
  const { root } = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      const host = require('./src-tauri/extension-host/host.cjs');
      host.initialize();
      const { languages, SyntaxTokenType } = globalThis.__sidex_vscode_shim__;
      const updates = [];
      host.on('event', msg => {
        if (msg.type === 'languageConfigurationChanged') updates.push(msg.configuration?.autoClosingPairs ?? null);
      });
      const first = languages.setLanguageConfiguration('demo', { autoClosingPairs: [['(', ')']] });
      const next = languages.setLanguageConfiguration('demo', {
        autoClosingPairs: [{ open: '{', close: '}', notIn: [SyntaxTokenType.String, SyntaxTokenType.Comment, SyntaxTokenType.RegEx] }]
      });
      first.dispose();
      const transient = languages.setLanguageConfiguration('demo', { autoClosingPairs: [] });
      transient.dispose();
      next.dispose();
      next.dispose();
      console.log(JSON.stringify(updates));
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 5000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(JSON.parse(child.stdout.toString().trim().split('\n').at(-1))).toEqual([
      [{ open: '(', close: ')' }],
      [{ open: '{', close: '}', notIn: ['string', 'comment', 'regex'] }],
      [],
      [{ open: '{', close: '}', notIn: ['string', 'comment', 'regex'] }],
      null
    ]);
  } finally { cleanupBunVscodeShim(root); }
});

test('the Tauri extension override wins over the file and releases it on disposal', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const handler = source.slice(source.indexOf('private _langConfigDisposables'), source.indexOf('private _activeWatches'));
  const { code } = await transform('class Host { ' + handler + ' }', { loader: 'ts' });
  const Host = new Function(code + ';return Host;')();
  const host = new Host();
  const registry = new LanguageConfigurationRegistry();
  host.langConfigService = registry;
  const pairs = () => registry.getLanguageConfiguration('demo').underlyingConfig.brackets;
  const file = registry.register('demo', { brackets: [['{', '}']] }, 50);
  try {
    host._onLanguageConfigurationChanged('demo', { brackets: [['(', ')']] });
    expect(pairs()).toEqual([['(', ')']]);
    host._onLanguageConfigurationChanged('demo', null);
    expect(pairs()).toEqual([['{', '}']]);
  } finally { file.dispose(); registry.dispose(); }
});
