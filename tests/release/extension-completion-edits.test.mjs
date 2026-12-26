import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { CompletionItemKind, CompletionItemInsertTextRule } from '../../src/vs/editor/common/languages.ts';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Use an isolated extension host so its resolver hooks don't affect other tests.
function provide() {
  const shim = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '--no-install', '-e', `
      const host = require('./src-tauri/extension-host/host.cjs');
      const vs = require('vscode');
      const uri = vs.Uri.file('/project/index.ts').toString();
      const position = new vs.Position(0, 12);
      const prefix = new vs.Range(0, 10, 0, 12);
      const file = vs.CompletionItemKind.File;
      host.handleMessage({ id: 1, type: 'documentOpened', params: { uri, version: 1, languageId: 'typescript', text: "import './ca" } });
      vs.languages.registerCompletionItemProvider('typescript', {
        provideCompletionItems() {
          return [
            // Path Autocomplete adds a suffix at the cursor. Path Intellisense
            // offers a complete filename after a slash, before matching starts.
            { label: 'rd', kind: file, insertText: 'ignored', textEdit: vs.TextEdit.insert(position, 'rd') },
            { label: 'card.ts', kind: file, insertText: 'card', range: new vs.Range(0, 10, 0, 10) },
            { label: 'remove', insertText: 'ignored', textEdit: vs.TextEdit.delete(prefix) },
            { label: 'cards', kind: vs.CompletionItemKind.Folder, range: prefix, insertText: 'cards/',
              command: { title: 'Continue', command: 'editor.action.triggerSuggest' } },
            { label: 'fn', kind: vs.CompletionItemKind.Function, insertText: new vs.SnippetString('call($1)'),
              range: { inserting: prefix, replacing: new vs.Range(0, 10, 0, 14) }, keepWhitespace: true,
              preselect: true, commitCharacters: ['.'], additionalTextEdits: [vs.TextEdit.insert(new vs.Position(0, 0), 'prefix')] },
            ...Object.entries(vs.CompletionItemKind).map(([label, kind]) => new vs.CompletionItem(label, kind)),
          ];
        }
      });
      host.on('event', event => {
        if (event.id === 2) console.log(JSON.stringify(event.result.items));
      });
      host.handleMessage({ id: 2, type: 'provideCompletionItems', params: { uri, position, languageId: 'typescript' } });
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 5000 });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
const ranges = source.slice(source.indexOf('function toVscRange('), source.indexOf('function isSyncedModelScheme('));
const methods = source.slice(source.indexOf('private _normalizeCompletionItems('), source.indexOf('private _convertLocation('));
const code = transformSync(`${ranges}\nclass Client { ${methods} }`, { loader: 'ts' }).code;
const client = new Function('CompletionItemKind', 'CompletionItemInsertTextRule', code + ';return new Client();')(CompletionItemKind, CompletionItemInsertTextRule);
const wire = provide();
const cursor = { lineNumber: 1, column: 13 };
const range = (startColumn, endColumn) => ({ startLineNumber: 1, startColumn, endLineNumber: 1, endColumn });

test('path completions preserve suffix and deletion edits, with textEdit taking precedence', () => {
  const [suffix, , deletion, folder] = client._normalizeCompletionItems(wire, cursor);
  expect(suffix.range).toEqual(range(13, 13));
  expect(suffix.insertText).toBe('rd');
  expect("import './ca".slice(0, suffix.range.startColumn - 1) + suffix.insertText).toBe("import './card");
  expect(deletion.range).toEqual(range(11, 13));
  expect(deletion.insertText).toBe('');
  expect(folder.range).toEqual(range(11, 13));
  expect(folder.command.id).toBe('editor.action.triggerSuggest');
});

test('path fallback after a slash retains the correct range only for the original cursor', () => {
  const [file] = client._normalizeCompletionItems([wire[1]], { lineNumber: 1, column: 11 });
  expect(file.range).toEqual(range(11, 11));
  // A retry at the start of the word must not insert "card" before "ca".
  const [retry] = client._normalizeCompletionItems([wire[1]], cursor);
  expect(retry.range).toBeUndefined();
});

test('snippet completions preserve insert and replace spans, whitespace, edits and acceptance flags', () => {
  const [snippet] = client._normalizeCompletionItems([wire[4]], cursor);
  expect(snippet.range).toEqual({ insert: range(11, 13), replace: range(11, 15) });
  expect(snippet.insertText).toBe('call($1)');
  expect(snippet.insertTextRules).toBe(CompletionItemInsertTextRule.InsertAsSnippet | CompletionItemInsertTextRule.KeepWhitespace);
  expect(snippet.additionalTextEdits).toEqual([{ range: range(1, 1), text: 'prefix' }]);
  expect(snippet.preselect).toBe(true);
  expect(snippet.commitCharacters).toEqual(['.']);
});

test('all public extension completion kinds map by name and native Monaco items are not remapped', () => {
  const kinds = client._normalizeCompletionItems(wire.slice(5), cursor);
  expect(kinds.length).toBeGreaterThanOrEqual(27);
  for (const item of kinds) expect(item.kind, item.label).toBe(CompletionItemKind[item.label]);
  const [native] = client._normalizeCompletionItems([{ label: 'file', kind: CompletionItemKind.File }]);
  expect(native.kind).toBe(CompletionItemKind.File);
});
