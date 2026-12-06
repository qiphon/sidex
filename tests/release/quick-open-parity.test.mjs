import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { URI } from '../../src/vs/base/common/uri.ts';
import { CancellationTokenSource } from '../../src/vs/base/common/cancellation.ts';
import { compareItemsByFuzzyScore, prepareQuery, scoreItemFuzzy } from '../../src/vs/base/common/fuzzyScorer.ts';
import { extractRangeFromFilter } from '../../src/vs/workbench/contrib/search/common/search.ts';

const load = () => import('../../src/vs/workbench/services/search/browser/quickOpenSearch.ts');
const file = path => ({ resource: URI.file('/workspace/' + path), label: path.split('/').pop(), description: path.split('/').slice(0, -1).join('/') });

test('Quick Open uses VS Code prefix and compact filename ranking before the result cap', async () => {
  const {rankQuickOpenFiles} = await load();
  const candidates = [...Array.from({length: 700}, (_, i) => file(`decoy${i}/windowActions.ts`)), file('src/window.ts'), file('src/MyWindow.ts')];
  const result = await rankQuickOpenFiles(candidates, 'window', 1);
  assert.equal(result.results[0].resource.path, '/workspace/src/window.ts');
  assert.equal(result.limitHit, true);
});

test('Quick Open supports abbreviations, multiple terms, paths, Unicode and exact quoted matches', async () => {
  const {rankQuickOpenFiles} = await load();
  const candidates = [file('apps/live-sss/src/UserLevel.ts'),file('apps/other/UserLevel.ts'),file('页面/用户列表.ts'),file('src/foobar.ts'),file('src/f-o-o.ts')];
  for (const query of ['usrLvl live-sss','live-sss usrLvl','live-sss/src UserLevel','live-sss\\src UserLevel']) {
    const result = await rankQuickOpenFiles(candidates, query, 512);
    assert.deepEqual(result.results.map(r => r.resource.path), ['/workspace/apps/live-sss/src/UserLevel.ts'], query);
  }
  assert.equal((await rankQuickOpenFiles(candidates,'用户 页面',512)).results[0].label,'用户列表.ts');
  assert.deepEqual((await rankQuickOpenFiles(candidates,'"foo"',512)).results.map(r=>r.label), ['foobar.ts']);
});

test('Quick Open merges duplicate files across roots and reports cancellation without stale results', async () => {
  const {rankQuickOpenFiles} = await load();
  const candidate = file('src/test.ts');
  assert.equal((await rankQuickOpenFiles([candidate,candidate],'test',512)).results.length,1);
  const cts = new CancellationTokenSource();
  cts.cancel();
  assert.deepEqual((await rankQuickOpenFiles([candidate],'test',512,cts.token)).results,[]);
  cts.dispose();
});

test('candidate prefilter never changes upstream fuzzy scoring and ordering', async () => {
  const {rankQuickOpenFiles} = await load();
  const candidates = ['src/window.ts','src/windowActions.ts','src/Window.ts','src/Win-Dow.ts','src/MyWindow.ts','src/other.ts','apps/live-sss/src/UserLevel.ts','页面/用户列表.ts','config/.env','docs/readme.md'].map(file);
  candidates.push({...file('src/path.ts'),label:'Custom Window',description:'src/path.ts'});
  const accessor = {getItemLabel:f=>f.label,getItemDescription:f=>f.description,getItemPath:f=>f.resource.fsPath};
  for (const pattern of ['win','w*d','"win"','src window','src\\window','window src','usrLvl live-sss','用户 页面','.env','/workspace/src/window.ts','Custom Window','src\twindow','win#']) {
    const query = prepareQuery(pattern), cache = Object.create(null);
    const expected = candidates.filter(f=>scoreItemFuzzy(f,query,true,accessor,cache).score).sort((a,b)=>compareItemsByFuzzyScore(a,b,query,true,accessor,cache)).slice(0,3);
    assert.deepEqual((await rankQuickOpenFiles(candidates,pattern,3)).results,expected,pattern);
  }
});

test('search can abort during a large candidate scan rather than publishing stale results', async () => {
  const {rankQuickOpenFiles} = await load();
  const candidates = Array.from({length: 12_000}, (_,i)=>file(`src/group${i}/window.ts`));
  const cts = new CancellationTokenSource();
  const pending = rankQuickOpenFiles(candidates,'window',512,cts.token);
  setTimeout(()=>cts.cancel(),0);
  assert.deepEqual((await pending).results,[]);
  cts.dispose();
});

test('line and column suffixes remain navigation hints, not part of file matching', async () => {
  const {rankQuickOpenFiles} = await load();
  const query = extractRangeFromFilter('src/window.ts:42:8');
  assert.equal(query.filter,'src/window.ts');
  assert.deepEqual(query.range,{startLineNumber:42,startColumn:8,endLineNumber:42,endColumn:8});
  assert.equal((await rankQuickOpenFiles([file('src/window.ts'),file('src/windowActions.ts')],query.filter,512)).results[0].label,'window.ts');
});

test('folder and global exclusions honor false settings, directory exclusions and sibling clauses', async () => {
  const {filterQuickOpenPaths} = await load();
  const root = URI.file('/workspace');
  const paths = ['src/a.ts','src/a.js','src/b.js','node_modules/pkg/a.ts','.vscode/settings.json','dist/generated.ts'].map(p=>URI.file('/workspace/'+p));
  const result = filterQuickOpenPaths(paths, {folder:root,excludePattern:[{pattern:{'**/node_modules':true,'**/dist':false,'**/*.js':{when:'$(basename).ts'}}}]}, {excludePattern:{'**/settings.json':true}});
  assert.deepEqual(result.map(p=>p.path), ['/workspace/src/a.ts','/workspace/src/b.js','/workspace/dist/generated.ts']);
});

test('Quick Open cache coalesces in-flight discovery and invalidates on cache clear', async () => {
  const {QuickOpenFileCache} = await load();
  const cache = new QuickOpenFileCache();
  let calls=0;
  const loader=async()=>{calls++;return [file('src/a.ts')];};
  const [a,b]=await Promise.all([cache.get('session','root',loader),cache.get('session','root',loader)]);
  assert.equal(a,b); assert.equal(calls,1);
  cache.clear('session');
  await cache.get('session','root',loader);
  assert.equal(calls,2);
  await assert.rejects(cache.get('session','bad',async()=>{throw new Error('offline');}));
  await cache.get('session','bad',loader);
  assert.equal(calls,3);
});

test('native Quick Open discovers candidates without the Rust top-512 cap and warms the session cache', () => {
  const source = fs.readFileSync('src/vs/workbench/services/search/browser/tauriSearchService.ts','utf8');
  assert.match(source, /query\._reason === 'openFileHandler'/);
  assert.match(source, /invoke<string\[\]>\('quick_open_file_candidates'/);
  assert.match(source, /rankQuickOpenFiles\(/);
  assert.match(source, /onDidFilesChange/);
  const picker = fs.readFileSync('src/vs/workbench/contrib/search/browser/anythingQuickAccess.ts','utf8');
  assert.match(picker,/const editorHistoryScorerAccessor = query\.containsPathSeparator\s*\?/);
  assert.match(picker,/selection: options\.range \? Range\.collapseToStart\(options\.range\)/);
  assert.match(fs.readFileSync('src-tauri/src/lib.rs','utf8'),/commands::quick_open_file_candidates/);
});
