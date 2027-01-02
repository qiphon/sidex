import { apiCase } from '../vscode-api/case.mjs';
import { expect, test } from 'bun:test';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Exercise registration, capability snapshots and serialized responses in the real host.
function exerciseHost() {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '--no-install', '-e', `
      const host = require('./src-tauri/extension-host/host.cjs');
      const vs = require('vscode');
      const uri = vs.Uri.file('/project/demo.ts').toString();
      const input = { uri, languageId: 'typescript', version: 2, text: 'let x=1' };
      host.handleMessage({ id: 1, type: 'documentOpened', params: input });
      const calls = [];
      const caps = () => host.handleMessage({ id: 2, type: 'getProviderCapabilities' }).result;
      const register = (name, range = false) => host._activationContext.run({
        id: name === 'ts' ? 'ts.preview' : 'oxc.oxc-vscode', displayName: name
      }, () => {
        function format(doc, span, options) {
          calls.push([name, doc.getText(), span.start.character, options.tabSize]);
          if (name === 'broken') throw new Error('formatter failed');
          if (name === 'empty') return [];
          return [vs.TextEdit.replace(span, name)];
        }
        return range
          ? vs.languages.registerDocumentRangeFormattingEditProvider('typescript', {
            provideDocumentRangeFormattingEdits: format
          })
          : vs.languages.registerDocumentFormattingEditProvider({ scheme: 'file', pattern: '**/*.{js,ts,tsx}' }, {
            provideDocumentFormattingEdits: (doc, options) => format(doc, new vs.Range(0, 0, 0, 7), options)
          });
      });
      const ts = register('ts');
      const oxc = register('oxc');
      register('ts', true);
      register('oxc', true);
      register('empty');
      register('broken');
      const snapshot = caps();
      const request = async (entry, selection = false) => {
        calls.length = 0;
        const params = { uri, languageId: input.languageId, version: 2, options: { tabSize: 2, insertSpaces: true },
          providerId: entry.providerId, extensionId: entry.extensionId,
          range: { start: { line: 0, character: 4 }, end: { line: 0, character: 7 } } };
        const response = await new Promise(resolve => {
          const receive = event => {
            if (event.id !== 3) return;
            host.off('event', receive);
            resolve(event);
          };
          host.on('event', receive);
          const result = host.handleMessage({ id: 3, type: selection ? 'provideRangeFormatting' : 'provideFormatting', params });
          if (result) receive(result);
        });
        return { ...response, calls: [...calls] };
      };
      const [first, second, empty, broken] = snapshot.formatting;
      const result = { document: await request(second), range: await request(snapshot.rangeFormatting[1], true),
        empty: await request(empty), error: await request(broken) };
      ts.dispose();
      result.afterRemoval = await request(second);
      oxc.dispose();
      register('replacement');
      result.stale = await request(first);
      console.log(JSON.stringify(result));
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 10000 });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    return JSON.parse(child.stdout.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

const wire = exerciseHost();

apiCase([
  'DocumentFormattingEditProvider.provideDocumentFormattingEdits', 'FormattingOptions.tabSize', 'TextEdit.newText'
], 'only the selected formatter sees the current buffer and formatting options', () => {
  expect(wire.document.calls).toEqual([['oxc', 'let x=1', 0, 2]]);
  expect(wire.document.result.map(edit => edit.newText)).toEqual(['oxc']);
});

apiCase([
  'DocumentRangeFormattingEditProvider.provideDocumentRangeFormattingEdits', 'FormattingOptions.tabSize',
  'TextEdit.range'
], 'range formatting routes to one registration and preserves the selected span', () => {
  expect(wire.range.calls).toEqual([['oxc', 'let x=1', 4, 2]]);
  expect(wire.range.result).toEqual([{ newText: 'oxc', range: {
    start: { line: 0, character: 4 }, end: { line: 0, character: 7 }
  } }]);
});

test('empty edits and errors do not fall through to a different formatter', () => {
  expect(wire.empty.result).toEqual([]);
  expect(wire.error.error).toContain('formatter failed');
  expect(wire.error.calls).toEqual([['broken', 'let x=1', 0, 2]]);
});

test('removing another provider preserves the selected formatter and never recycles its handle', () => {
  expect(wire.afterRemoval).toEqual(wire.document);
  expect(wire.stale.calls).toEqual([]);
});
