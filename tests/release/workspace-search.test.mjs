import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { mainWindow } from '../../src/vs/base/browser/window.ts';
import { CancellationTokenSource } from '../../src/vs/base/common/cancellation.ts';
import { Event } from '../../src/vs/base/common/event.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { TauriSearchService } from '../../src/vs/workbench/services/search/browser/tauriSearchService.ts';
import { QueryType, SearchProviderType } from '../../src/vs/workbench/services/search/common/search.ts';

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
