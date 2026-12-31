import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transform } from 'esbuild';
import { URI } from '../../src/vs/base/common/uri.ts';
import { LanguageFeatureRegistry } from '../../src/vs/editor/common/languageFeatureRegistry.ts';
import { ExtensionIdentifier } from '../../src/vs/platform/extensions/common/extensions.ts';
import { groupByExtension } from '../../src/vs/platform/extensionManagement/common/extensionManagementUtil.ts';

test('group installed extensions without rescanning every earlier identifier', () => {
  const catalog = Array.from({ length: 1000 }, (_, i) => ({ id: 'fixture.extension-' + i }));
  let reads = 0;
  const groups = groupByExtension(catalog, extension => { reads++; return extension; });
  expect(groups.flat()).toEqual(catalog);
  expect(groups).toHaveLength(1000);
  expect(reads).toBeLessThanOrEqual(catalog.length * 2);
});

test('aliases, UUID conflicts and missing UUIDs preserve first matching group and input order', () => {
  const catalog = [
    { id: 'Example.A', uuid: 'one' }, { id: 'example.a', uuid: 'two' },
    { id: 'new.name', uuid: 'two' }, { id: 'NEW.name' },
    { id: 'example.a' }, { id: 'EXAMPLE.A', uuid: 'two' },
    { id: 'renamed.a', uuid: 'two' }, { id: 'Renamed.A' },
    { id: 'new.name', uuid: 'one' }, { id: 'new.name' },
  ];
  const groups = groupByExtension(catalog, extension => extension);
  expect(groups.map(group => group.map(item => catalog.indexOf(item)))).toEqual([
    [0, 4, 5, 6, 7, 8, 9], [1, 2, 3]
  ]);
});

// Exercise the desktop bridge with real Monaco registries, including their change notifications.
const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
const methods = source.slice(source.indexOf('private _providerRegistrations'), source.indexOf('private readonly _providerRequestQueue'))
  + source.slice(source.indexOf('private _acceptProviderSnapshot('), source.indexOf('private async _provideCompletionItems('));
const { code } = await transform('class Host { ' + methods + ' }', { loader: 'ts' });
const Host = new Function('ExtensionIdentifier', 'startupSpan', code + ';return Host;')(
  ExtensionIdentifier, () => ({ ready() {}, failed() {} }));
const model = { uri: URI.file('/a.ts'), getLanguageId: () => 'typescript', isTooLargeForSyncing: () => false };

function bridge() {
  const host = new Host();
  const changes = {};
  host.languageFeatures = {};
  for (const key of ['hoverProvider', 'completionProvider', 'documentFormattingEditProvider', 'documentRangeFormattingEditProvider']) {
    changes[key] = 0;
    host.languageFeatures[key] = new LanguageFeatureRegistry();
    host.languageFeatures[key].onDidChange(() => changes[key]++);
  }
  host.logService = { info() {}, warn() {} };
  host._provideFormatting = (entry, ...args) => [entry.providerId, ...args];
  const send = caps => host._acceptProviderSnapshot(JSON.parse(JSON.stringify(caps)));
  return { host, changes, send, ...host.languageFeatures };
}

const formatter = providerId => ({ providerId, selector: 'typescript', extensionId: 'sample.format' });

test('activating 100 formatters emits one registry change each and preserves unrelated providers', () => {
  const { changes, send, hoverProvider, completionProvider, documentFormattingEditProvider: docs } = bridge();
  const caps = { hover: [['typescript']], completion: [{ selector: 'typescript', triggerCharacters: ['.'] }], formatting: [] };
  send(caps);
  const [hover] = hoverProvider.all(model);
  for (let i = 1; i <= 100; i++) {
    caps.formatting.push(formatter(i));
    send(caps);
  }
  expect(docs.all(model)).toHaveLength(100);
  expect(changes.documentFormattingEditProvider).toBe(100);
  expect(changes.completionProvider).toBe(1);
  expect(changes.hoverProvider).toBe(1);
  caps.completion[0].triggerCharacters.push(':');
  send(caps);
  expect(hoverProvider.all(model)[0]).toBe(hover);
  expect(completionProvider.all(model)[0].triggerCharacters).toEqual(['.', ':']);
  send({});
  for (const registry of [docs, completionProvider, hoverProvider]) expect(registry.all(model)).toEqual([]);
});

test('formatter removal, reordering, retry and reconnect keep the correct live handles', () => {
  const { host, send, documentFormattingEditProvider: docs, documentRangeFormattingEditProvider: ranges } = bridge();
  const caps = { formatting: [1, 2, 3].map(formatter), rangeFormatting: [formatter(4)] };
  const ids = () => docs.all(model).map(f => f.provideDocumentFormattingEdits()[0]);
  send(caps);
  expect(ids()).toEqual([3, 2, 1]);
  const [range] = ranges.all(model);
  caps.formatting = [1, 3].map(formatter);
  send(caps);
  expect(ids()).toEqual([3, 1]);
  caps.formatting = [3, 1].map(formatter);
  send(caps);
  expect(ids()).toEqual([1, 3]);
  expect(ranges.all(model)[0]).toBe(range);
  expect(range.provideDocumentRangeFormattingEdits('doc', 'range', 'options', 'token')).toEqual([4, 'doc', 'options', 'token', 'range']);
  const register = docs.register.bind(docs);
  docs.register = () => { throw new Error('failed to register'); };
  caps.formatting.push(formatter(5));
  send(caps);
  expect(host._capabilitiesQueried).toBe(false);
  expect(ids()).toEqual([1, 3]);
  docs.register = register;
  send(caps);
  expect(ids()).toEqual([5, 1, 3]);
  host._providerSnapshot = undefined; // new handshake after a missed disposal
  send({ formatting: [formatter(6)] });
  expect(ids()).toEqual([6]);
  expect(ranges.all(model)).toEqual([]);
});

test('an invalid formatter list cannot block a valid hover provider or leave a stale handle', () => {
  const { send, hoverProvider, documentFormattingEditProvider: docs } = bridge();
  send({ formatting: [formatter(1)] });
  send({ formatting: null, hover: [['typescript']] });
  expect(hoverProvider.all(model)).toHaveLength(1);
  expect(docs.all(model)).toEqual([]);
});

test('a provider can be removed on Safari 15 without Object.hasOwn', () => {
  const { send, hoverProvider } = bridge();
  send({ hover: [['typescript']] });
  expect(hoverProvider.all(model)).toHaveLength(1);
  const original = Object.hasOwn;
  try {
    Object.hasOwn = undefined;
    send({});
  } finally {
    Object.hasOwn = original;
  }
  expect(hoverProvider.all(model)).toEqual([]);
});
