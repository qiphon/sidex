import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import ts from 'typescript';
import path from 'node:path';
import { modulePathAt } from '../../src/vs/editor/common/core/modulePathAt.ts';
import { isJsxPropPosition } from '../../src/vs/editor/contrib/suggest/browser/jsxPropPosition.ts';
import { resolveModuleSource } from '../../src-tauri/extension-host/module-source.cjs';

test('the whole module string is one hover target including slash, alias and quotes', () => {
  const text = "import Card from '@/ui/Card';";
  for (let col = 18; col <= 28; col++) {
    expect(modulePathAt(text, col)?.word).toBe('@/ui/Card');
  }
  expect(modulePathAt("  './Card'", 5, 'import Card from')?.word).toBe('./Card');
  expect(modulePathAt(text, 10)).toBeUndefined();
});

test('a paths alias inherited from tsconfig resolves to the source file', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-module-'));
  try {
    fs.mkdirSync(path.join(root,'ui','Card'), {recursive:true});
    fs.writeFileSync(path.join(root,'ui/Card/index.tsx'),'export default () => null');
    fs.writeFileSync(path.join(root,'base.json'),JSON.stringify({compilerOptions:{paths:{'@/*':['./*']}}}));
    fs.writeFileSync(path.join(root,'tsconfig.json'),'{"extends":"./base.json"}');
    expect(resolveModuleSource(ts, path.join(root,'Home.tsx'),'@/ui/Card')).toBe(path.join(root,'ui/Card/index.tsx'));
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test('space prompts only in a JSX attribute slot', () => {
  for (const [source, expected] of [
    ['const x = <Demo |', true], ['const x = <UI.Card\n age={1} |/>', true],
    ['const x = <Demo name="a |b" />', false], ['const x = <Demo n={a |+ b} />',false],
    ['const x = a < b |',false], ['const x = "<Demo |"',false],
    ['const x = <Demo>hello |</Demo>',false],
  ]) {
    expect(isJsxPropPosition(source.replace('|',''),source.indexOf('|'))).toBe(expected);
  }
});

test('space after a supplied JSX prop offers the remaining declared props', () => {
  const text = 'interface Props { name: string; age: number; sex?: string }\n' +
    'declare function Demo(props: Props): any;\nconst view = <Demo name="Ada"  />;';
  const offset = text.indexOf('  />') + 1;
  expect(isJsxPropPosition(text, offset)).toBe(true);
  const file = '/example.tsx';
  const service = ts.createLanguageService({
    ...ts.sys,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getCompilationSettings: () => ({ jsx: ts.JsxEmit.Preserve, noLib: true }),
    getScriptFileNames: () => [file],
    getScriptVersion: () => '1',
    getScriptSnapshot: name => name === file ? ts.ScriptSnapshot.fromString(text) : undefined,
    getCurrentDirectory: () => '/',
    getDefaultLibFileName: () => 'lib.d.ts',
  });
  try {
    const names = service.getCompletionsAtPosition(file, offset, {})?.entries.map(entry => entry.name);
    expect(names).toContain('age');
    expect(names).toContain('sex');
    expect(names).not.toContain('name');
  } finally { service.dispose(); }
});

test('a declaration map opens the actual package source when it is shipped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sidex-package-'));
  try {
    const dir = path.join(root, 'node_modules', 'card');
    fs.mkdirSync(dir, {recursive:true});
    fs.writeFileSync(path.join(dir, 'package.json'), '{"types":"index.d.ts"}');
    fs.writeFileSync(path.join(dir, 'index.d.ts'), 'export declare const size: number;');
    fs.writeFileSync(path.join(dir, 'index.d.ts.map'), '{"sources":["source.ts"]}');
    fs.writeFileSync(path.join(dir, 'source.ts'), 'export const size = 1;');
    expect(resolveModuleSource(ts, path.join(root,'Home.tsx'), 'card')).toBe(path.join(dir, 'source.ts'));
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});
