import { test, expect } from 'bun:test';
import { URI } from '../../src/vs/base/common/uri.ts';
import { offlineModule, importedBinding } from '../../src/vs/workbench/contrib/extensions/browser/offlineDefinition.ts';

const file = URI.file('/app/src/views/Page.tsx');
const root = URI.file('/app');
const files = new Map([
  ['/app/tsconfig.json', '{"compilerOptions": { // alias\n "baseUrl": ".", "paths": {"@/*":["src/*"]}, }}'],
  ['/app/src/Card/index.tsx', 'export const Card = 1;'],
  ['/app/src/helpers.ts', 'export function run() {}'],
  ['/app/src/views/Header.vue', ''],
]);
const resolve = (name, active = () => true) => offlineModule(file, root, name,
  async uri => files.get(uri.path), async uri => files.has(uri.path), active);
test('offline aliases use JSONC paths and directory entries', async () => {
  expect((await resolve('@/Card')).path).toBe('/app/src/Card/index.tsx');
});
test('offline imports support Vue and emitted JS paths', async () => {
  expect((await resolve('./Header.vue')).path).toBe('/app/src/views/Header.vue');
  expect((await resolve('../helpers.js')).path).toBe('/app/src/helpers.ts');
});
test('cancelled requests and missing modules return no target', async () => {
  expect(await resolve('@/Card', () => false)).toBeUndefined();
  expect(await resolve('unknown')).toBeUndefined();
});
test('resolve renamed and default imports but ignore comments', () => {
  const text = "// import Fake from './Fake';\nimport Header, {\n Card as Item, type Props } from '@/Card';";
  expect(importedBinding(text, 'Item')).toEqual({ specifier: '@/Card', symbol: 'Card' });
  expect(importedBinding(text, 'Header')?.symbol).toBe('default');
  expect(importedBinding(text, 'Fake')).toBeUndefined();
});

import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { Range } from '../../src/vs/editor/common/core/range.ts';
import { modulePathAtPosition } from '../../src/vs/editor/common/core/modulePathAt.ts';

test('registered provider opens the alias and locates the renamed export with both hosts offline', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const start = source.indexOf('provideDefinition: (model, position, _token)');
  const body = source.slice(start, source.indexOf('\n\t\t\t})', start));
  const code = ts.transpileModule('const provider = {' + body + '};', {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
  const scope = { offlineModule, importedBinding, Range, modulePathAtPosition, isSyncedModelScheme: () => true,
    isTypeScriptModel: () => true, wasmProvideDefinitionAll: async () => [] };
  const host = {
    workspaceContextService: { getWorkspaceFolder: () => ({uri:root}) },
    fileService: { stat: async uri => ({isFile:files.has(uri.path)}), readFile: async uri => {
      if (!files.has(uri.path)) { throw Error('missing'); }
      return {value:files.get(uri.path)};
    } },
    modelService: {getModel:()=>null}, logService:{info(){}}, _syncWasmModel:async()=>{},
    _tsDefinitionRequests:{queue:fn=>fn()}, _escapeForRegExp:s=>s,
  };
  const provider = new Function(...Object.keys(scope), code + 'return provider;').call(host, ...Object.values(scope));
  const line = "import { Card as Item } from '@/Card';";
  const model = {uri:file, getVersionId:()=>1, isDisposed:()=>false, getLanguageId:()=> 'typescriptreact',
    getLineContent:()=>line, getValue:()=>line, getValueLength:()=>line.length, getWordAtPosition:()=>({word:'Item'})};
  for (const [word, column] of [['@/Card', 1], ['Item', 14]]) {
    const [target] = await provider.provideDefinition(model, {lineNumber:1,column:line.indexOf(word)+1}, {});
    expect(target.uri.path).toBe('/app/src/Card/index.tsx');
    expect(target.range.startColumn).toBe(column);
  }
});
