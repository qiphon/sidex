import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mainWindow } from '../../src/vs/base/browser/window.ts';
import { CancellationTokenSource } from '../../src/vs/base/common/cancellation.ts';
import { Event } from '../../src/vs/base/common/event.ts';
import { extUri } from '../../src/vs/base/common/resources.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { IModelService } from '../../src/vs/editor/common/services/model.ts';
import { IConfigurationService } from '../../src/vs/platform/configuration/common/configuration.ts';
import { getSingletonServiceDescriptors } from '../../src/vs/platform/instantiation/common/extensions.ts';
import { InstantiationService } from '../../src/vs/platform/instantiation/common/instantiationService.ts';
import { ServiceCollection } from '../../src/vs/platform/instantiation/common/serviceCollection.ts';
import { ILabelService } from '../../src/vs/platform/label/common/label.ts';
import { ILogService, NullLogService } from '../../src/vs/platform/log/common/log.ts';
import { ITelemetryService } from '../../src/vs/platform/telemetry/common/telemetry.ts';
import { IUriIdentityService } from '../../src/vs/platform/uriIdentity/common/uriIdentity.ts';
import { IWorkspaceContextService } from '../../src/vs/platform/workspace/common/workspace.ts';
import { INotebookEditorService } from '../../src/vs/workbench/contrib/notebook/browser/services/notebookEditorService.ts';
import { INotebookService } from '../../src/vs/workbench/contrib/notebook/common/notebookService.ts';
import { registerContributions as registerNotebookSearch } from '../../src/vs/workbench/contrib/search/browser/notebookSearch/notebookSearchContributions.ts';
import { IReplaceService } from '../../src/vs/workbench/contrib/search/browser/replace.ts';
import { SearchViewModelWorkbenchService } from '../../src/vs/workbench/contrib/search/browser/searchTreeModel/searchModel.ts';
import { INotebookSearchService } from '../../src/vs/workbench/contrib/search/common/notebookSearch.ts';
import { IEditorGroupsService } from '../../src/vs/workbench/services/editor/common/editorGroupsService.ts';
import { IEditorResolverService } from '../../src/vs/workbench/services/editor/common/editorResolverService.ts';
import { IPathService } from '../../src/vs/workbench/services/path/common/pathService.ts';
import { TauriSearchService } from '../../src/vs/workbench/services/search/browser/tauriSearchService.ts';
import { ISearchService, QueryType, SearchProviderType } from '../../src/vs/workbench/services/search/common/search.ts';
import '../../src/vs/workbench/sidexNullServices.ts';

registerNotebookSearch();

function createSearch(t, invoke) {
  const original = mainWindow.__TAURI_INTERNALS__;
  const desktop = globalThis.__SIDEX_TAURI__;
  globalThis.__SIDEX_TAURI__ = true;
  mainWindow.__TAURI_INTERNALS__ = { invoke };
  let finishRegistration;
  const installed = new Promise(resolve => { finishRegistration = resolve; });
  const activations = [];
  const log = { trace() {}, debug() {}, info() {}, warn() {}, error() {} };
  const service = new TauriSearchService(
    { getModels: () => [] }, { editors: [] }, { publicLog2() {} }, log,
    { activateByEvent: event => { activations.push(event); return installed; }, whenInstalledExtensionsRegistered: () => installed },
    { exists: async () => true, onDidFilesChange: Event.None },
    { extUri: { getComparisonKey: uri => uri.toString() } },
    { onDidChangeFormatters: Event.None }, { onDidChange: Event.None }
  );
  t.after(() => {
    finishRegistration();
    service.dispose();
    mainWindow.__TAURI_INTERNALS__ = original;
    if (desktop === undefined) delete globalThis.__SIDEX_TAURI__;
    else globalThis.__SIDEX_TAURI__ = desktop;
  });
  return { service, activations, finishRegistration };
}

const query = folder => ({ type: QueryType.Text, contentPattern: { pattern: 'needle' }, folderQueries: [{ folder }] });
const nextTurn = () => new Promise(resolve => setTimeout(resolve, 0));

test('desktop search panel initializes and renders workspace matches with the registered notebook services', async t => {
  const root = URI.file('/workspace');
  const file = URI.joinPath(root, 'src/a.ts');
  const calls = [];
  const { service, activations } = createSearch(t, async (command, args) => {
    calls.push([command, args.root, args.query]);
    return [{ path: file.fsPath, line_number: 1, line_content: 'needle', column: 0, match_length: 6 }];
  });
  const notebookServices = new Set([INotebookEditorService, INotebookSearchService, INotebookService]);
  const services = new ServiceCollection(
    ...getSingletonServiceDescriptors().filter(([id]) => notebookServices.has(id)),
    [IConfigurationService, { getValue: () => ({ searchOnType: false, experimental: { closedNotebookRichContentResults: true } }) }],
    [IModelService, { getModels: () => [], getModel: () => null, onModelAdded: Event.None }],
    [IReplaceService, {}], [IWorkspaceContextService, {}], [IEditorGroupsService, {}], [IPathService, {}],
    [IEditorResolverService, { getAllUserAssociations: () => [] }],
    [ILabelService, { getUriBasenameLabel: uri => uri.path.split('/').at(-1) }],
    [IUriIdentityService, { extUri }],
    [ILogService, new NullLogService()], [ITelemetryService, { publicLog() {} }],
    [ISearchService, service]
  );
  const instantiationService = new InstantiationService(services, true);
  t.after(() => instantiationService.dispose());
  const panel = instantiationService.createInstance(SearchViewModelWorkbenchService).searchModel;
  t.after(() => panel.dispose());

  const { asyncResults } = panel.search(query(root));
  await nextTurn();
  assert.deepEqual(calls, [['search_text', root.fsPath, 'needle']]);
  assert.deepEqual(activations, []);
  const result = await asyncResults;
  assert.equal(result.results[0].resource.toString(), file.toString());
  assert.equal(panel.searchResult.fileCount(), 1);
  assert.equal(panel.searchResult.count(), 1);
});

test('desktop Find in Files returns native matches while extension registration is pending', async t => {
  const root = URI.file('/workspace');
  const file = URI.joinPath(root, 'src/a.ts');
  const calls = [];
  const progress = [];
  const { service, activations } = createSearch(t, async (command, args) => {
    calls.push([command, args.root, args.query]);
    return [{ path: file.fsPath, line_number: 1, line_content: 'needle', column: 0, match_length: 6 }];
  });
  const cts = new CancellationTokenSource();
  t.after(() => cts.dispose());
  const pending = service.textSearch(query(root), cts.token, item => progress.push(item));
  await nextTurn();
  assert.deepEqual(calls, [['search_text', root.fsPath, 'needle']]);
  assert.deepEqual(activations, []);
  const result = await pending;
  assert.equal(result.results[0].resource.toString(), file.toString());
  assert.equal(progress.length, 1);
});

test('extension-provided search schemes still wait for activation', async t => {
  const { service, activations, finishRegistration } = createSearch(t, async () => assert.fail('unexpected native search'));
  let providerCalls = 0;
  const root = URI.parse('example://server/workspace');
  service.registerSearchResultProvider('example', SearchProviderType.text, {
    textSearch: async () => { providerCalls++; return { results: [], messages: [] }; }
  });
  const pending = service.textSearch(query(root));
  await nextTurn();
  assert.ok(activations.includes('onSearch:example'));
  assert.equal(providerCalls, 0);
  finishRegistration();
  await pending;
  assert.equal(providerCalls, 1);
});

test('native workspace text scanning runs as a blocking worker task', () => {
  const source = readFileSync(new URL('../../src-tauri/src/commands/search.rs', import.meta.url), 'utf8');
  const command = source.match(/pub (?:async )?fn search_text\([\s\S]*?(?=\n\/\/ ---)/)?.[0] ?? '';
  assert.match(command, /pub async fn search_text\(/);
  assert.match(command, /spawn_blocking\(move \|\|[\s\S]*SearchEngine::search_with_options/);
});

test('native Find in Files maps search options, multiline ranges and context to the workbench', async t => {
  const root = URI.file('/workspace');
  const calls = [];
  const { service } = createSearch(t, async (command, args) => {
    calls.push({ command, ...args });
    return [
      { path: '/workspace/component.ts', line_number: 3, line_content: '中文😀 foo\nbar 名', column: 5,
        end_line_number: 4, end_column: 3, match_length: 7,
        context: [{ line_number: 2, text: 'before' }, { line_number: 5, text: 'after' }] }
    ];
  });
  const result = await service.textSearch({
    type: QueryType.Text,
    contentPattern: { pattern: 'foo\\nbar', isRegExp: true, isWordMatch: true, wordSeparators: '_+', isMultiline: true },
    surroundingContext: 2, maxFileSize: 12345, maxResults: 8,
    includePattern: { '**/*.js': false, '**/*.ts': true },
    excludePattern: { '**/build': true, '**/keep': true },
    folderQueries: [{
      folder: root, disregardIgnoreFiles: true, disregardGlobalIgnoreFiles: false,
      disregardParentIgnoreFiles: true, ignoreSymlinks: true, ignoreGlobCase: true,
      excludePattern: [{ pattern: { '**/keep': false, '**/exclude': true, '**/*.js': { when: '$(basename).ts' } } }]
    }]
  }, new CancellationTokenSource().token);
  const options = calls[0].options;
  assert.equal(options.whole_word, true);
  assert.equal(options.word_separators, '_+');
  assert.equal(options.is_multiline, true);
  assert.equal(options.context_lines, 2);
  assert.equal(options.max_file_size, 12345);
  assert.equal(options.disregard_ignore_files, true);
  assert.equal(options.disregard_global_ignore_files, false);
  assert.equal(options.disregard_parent_ignore_files, true);
  assert.equal(options.ignore_symlinks, true);
  assert.equal(options.ignore_glob_case, true);
  assert.deepEqual(options.include, ['**/*.ts']);
  assert.deepEqual(options.exclude, ['**/build', '**/exclude']);
  assert.deepEqual(options.sibling_excludes, [{ pattern: '**/*.js', when: '$(basename).ts' }]);
  const entries = result.results[0].results;
  const { source, preview } = entries.find(r => r.rangeLocations).rangeLocations[0];
  const coords = r => [r.startLineNumber, r.startColumn, r.endLineNumber, r.endColumn];
  assert.deepEqual(coords(source), [2, 5, 3, 3]);
  assert.deepEqual(coords(preview), [0, 5, 1, 3]);
  assert.deepEqual(entries.filter(r => !r.rangeLocations), [{ lineNumber: 2, text: 'before' }, { lineNumber: 5, text: 'after' }]);
});

test('native Find in Files does not publish stale results from cancelled scans or false limits', async t => {
  const root = URI.file('/workspace');
  const cts = new CancellationTokenSource();
  let cancel = false;
  const { service } = createSearch(t, async () => {
    if (cancel) cts.cancel();
    return [{ path: '/workspace/closed.ts', line_number: 1, line_content: '中文fooABCD', column: 2, match_length: 3 }];
  });
  const progress = [];
  const run = () => service.textSearch({ ...query(root), maxResults: 1 }, cts.token, p => progress.push(p));
  const result = await run();
  const hit = result.results[0].results[0];
  const range = hit.rangeLocations[0].source;
  assert.equal(hit.previewText.slice(range.startColumn, range.endColumn), 'foo');
  assert.equal(result.limitHit, false);
  cancel = true;
  await run().catch(e => assert.equal(e.name, 'Canceled'));
  assert.equal(progress.length, 1);
});

test('clipping long lines adjusts only preview columns, preserving the replacement location', async t => {
  const { service } = createSearch(t, async () => [{
    path: '/workspace/min.js', line_number: 1, line_content: '中文foo', column: 8002,
    match_length: 3, end_column: 8005, end_line_number: 1, preview_column: 2
  }]);
  const result = await service.textSearch(query(URI.file('/workspace')), new CancellationTokenSource().token);
  const { source, preview } = result.results[0].results[0].rangeLocations[0];
  assert.deepEqual([source.startColumn, source.endColumn], [8002, 8005]);
  assert.deepEqual([preview.startColumn, preview.endColumn], [2, 5]);
});
