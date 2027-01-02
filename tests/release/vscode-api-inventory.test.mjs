import { expect, test } from 'bun:test';
import ts from 'typescript';
import { catalog, compare, inspectRuntime, report, writeReport } from '../vscode-api/inventory.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = `declare module 'vscode' {
  /** A test type. */
  export interface Sample<T> {
    /** Resolves one item. */
    get(key: string, token?: CancellationToken): Thenable<T>;
    get(index: number): T;
    [Symbol.iterator](): IterableIterator<T>;
    [key: string]: any;
    optional?: string;
  }
  export type Id = string | number;
  export class A {
    private constructor();
    readonly size: number;
    static create(): A;
    foo(): void;
  }
  export enum E { A = 2, B, C = 'red' }
  namespace comments {
    const onChanged: Event<string>;
    function register(item: Sample<string>): Disposable;
  }
}`;
test('complete per-member API cases retain overloads, callbacks, events, enums, modifiers and prose', () => {
  const cases = catalog(fixture);
  expect(new Set(cases.map(c => c.id)).size).toBe(cases.length);
  expect(cases.map(c => c.id)).toEqual([
    'Sample', 'Sample.get', 'Sample.get#2', 'Sample.[Symbol.iterator]', 'Sample.[index]', 'Sample.optional',
    'Id', 'A', 'A.size', 'A.create', 'A.foo', 'E', 'E.A', 'E.B', 'E.C', 'comments', 'comments.onChanged', 'comments.register'
  ]);
  expect(cases.find(c => c.id === 'Sample.get')).toMatchObject({ documentation: 'Resolves one item.', inputs: [
    { name: 'key', type: 'string', optional: false }, { name: 'token', type: 'CancellationToken', optional: true }
  ], returns: 'Thenable<T>' });
  expect(cases.find(c => c.id === 'comments.onChanged').kind).toBe('event');
  expect(cases.find(c => c.id === 'E.B').expected).toBe(3);
  expect(cases.find(c => c.id === 'E.C').expected).toBe('red');
  expect(cases.every(c => c.line > 0 && c.signature && c.steps.length >= 3 && c.steps.join('').includes(c.api))).toBe(true);
  expect(() => catalog('declare module "other" {}')).toThrow();
  expect(() => catalog(fixture.slice(0, -1))).toThrow();
});

test('missing, wrong, optional, signature-only and verified behavior are distinct', () => {
  const cases = catalog(fixture);
  const local = catalog(fixture.replace('get(index: number): T;', '').replace('size: number;', 'size: string;'));
  class A { static create() { return new A(); } foo() { this.called = true; } }
  const api = { A, E: { A: 2, B: 9, C: 'red' }, comments: { onChanged: 5 } };
  const objects = { A: new A(), Sample: { get() {} } };
  const results = compare(cases, local);
  expect(results.get('Sample.get#2')).toBe('signature');
  expect(results.get('A.size')).toBe('signature');
  expect(results.get('Sample.get')).toBe('match');
  const checks = inspectRuntime(cases, api, objects);
  expect(checks.get('E.B').status).toBe('error');
  expect(checks.get('comments.register').status).toBe('missing');
  expect(checks.get('comments.onChanged').status).toBe('error');
  expect(checks.get('Sample.optional').status).toBe('optional');
  expect(checks.get('A.size').status).toBe('missing');
  expect(checks.get('A.foo').status).toBe('shape');
  expect(checks.get('Id').status).toBe('type');
  const result = report(cases, local, checks, [{ name: 'only one', ids: ['A.foo'] }]);
  expect(result.cases.find(row => row.id === 'A.foo').evidence).toEqual(['only one']);
  expect(result.cases.find(row => row.id === 'A.create').evidence).toEqual([]);
  expect(() => report(cases, local, checks, [{name: 'typo', ids: ['A.unknown']}])).toThrow(/A.unknown/);
});

test('the pinned upstream declaration has one independently addressable case for every public declaration', async () => {
  const text = await Bun.file('tests/vscode-api/reference/vscode.d.ts').text();
  const source = ts.createSourceFile('vscode.d.ts', text, ts.ScriptTarget.Latest, true);
  let expected = 0;
  const visit = body => {
    for (const node of body.statements) {
      if (ts.isVariableStatement(node)) expected += node.declarationList.declarations.length;
      else expected++;
      if (ts.isModuleDeclaration(node)) visit(node.body);
      for (const member of node.members ?? []) {
        if (!(ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))) expected++;
      }
    }
  };
  visit(source.statements.find(s => ts.isModuleDeclaration(s)).body);
  const cases = catalog(text);
  expect(cases).toHaveLength(expected);
  expect(new Set(cases.map(c => c.id)).size).toBe(expected);
  expect(cases.filter(c => c.kind === 'namespace')).toHaveLength(16);
  expect(cases.filter(c => c.kind === 'interface')).toHaveLength(306);
  expect(cases.filter(c => c.kind === 'class')).toHaveLength(123);
  expect(cases.every(c => c.steps.length >= 3 && c.signature.length && c.line > 0)).toBe(true);
  expect(cases.filter(c => c.api === 'Range.constructor')).toHaveLength(2);
});

test('generated cases and findings retain API-specific examples without executing untrusted markup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sidex-api-'));
  try {
    const cases = catalog(fixture.replace('A test type.', 'A test type. </script><img src=x>'));
    const output = report(cases, cases, inspectRuntime(cases, {}, {}), []);
    await writeReport(dir, output);
    expect((await Bun.file(join(dir, 'cases.json')).json()).cases).toHaveLength(cases.length);
    const html = await Bun.file(join(dir, 'index.html')).text();
    expect(html).not.toContain('</script><img');
    expect(html).toContain('Sample.get#2');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('SideX ships every stable signature, preserving previously accepted session options', async () => {
  const reference = catalog(await Bun.file('tests/vscode-api/reference/vscode.d.ts').text());
  const actual = catalog(await Bun.file('src/vscode-dts/vscode.d.ts').text());
  const differences = [...compare(reference, actual)].filter(([, status]) => status !== 'match');
  expect(differences).toHaveLength(0);
  expect(actual.some(c => c.api === 'AuthenticationProviderSessionOptions.authorizationServer')).toBe(true);
});

test('extensions can typecheck the public and legacy timeline calls together with stable chat and LM', () => {
  const files = ['src/vscode-dts/vscode.d.ts', 'src/vscode-dts/vscode.proposed.timeline.d.ts'];
  const options = { noEmit: true, strict: true, types: [], target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext };
  const host = ts.createCompilerHost(options);
  const get = host.getSourceFile.bind(host);
  const source = `import * as v from 'vscode';
    declare const provider: v.TimelineProvider;
    v.workspace.registerTimelineProvider('sidex.audit','Audit','file',provider);
    v.workspace.registerTimelineProvider('file', {id:'audit', label:'Audit', provideTimeline: () => ({items:[]})});
    v.chat.createChatParticipant('sidex.audit', (request, context, stream) => { stream.markdown(request.prompt); });
    v.lm.selectChatModels({vendor:'test'}).then(([m]) => m.countTokens('text'));
    const item = new v.TimelineItem(v.Uri.file('/demo'), 1);
    // @ts-expect-error Numeric time required
    new v.TimelineItem('test', 'yesterday');
    // @ts-expect-error A provider requires provideTimeline
    v.workspace.registerTimelineProvider('sidex.audit','Audit','file',{});`;
  host.getSourceFile = (file, ...args) => file === 'plugin.ts'
    ? ts.createSourceFile(file, source, options.target, true) : get(file, ...args);
  const program = ts.createProgram([...files, 'plugin.ts'], options, host);
  const issues = program.getSemanticDiagnostics().map(d => ts.flattenDiagnosticMessageText(d.messageText, ' '));
  expect(issues).toEqual([]);
}, 15000);

test('undefined inside an event payload or return type does not make the function optional', () => {
  const cases = catalog(`declare module "vscode" { namespace demo {
    const onChanged: Event<string | undefined>;
    const value: string | undefined;
    function get(): string | undefined;
  } }`);
  const checks = inspectRuntime(cases, { demo: { onChanged: undefined, value: undefined, get: undefined } });
  expect(checks.get('demo.onChanged').status).toBe('error');
  expect(checks.get('demo.get').status).toBe('error');
  expect(checks.get('demo.value').status).toBe('shape');
});

test('omitted optional event is not a subscription target', () => {
  const cases = catalog('declare module "vscode" { interface A { onChange?: Event<string>; } }');
  expect(inspectRuntime(cases, {}, { A: { onChange: undefined } }).get('A.onChange').status).toBe('optional');
});

test('the audit rejects uncovered provider callbacks as well as class and namespace methods', async () => {
  const { annotate } = await import('../vscode-api/limitations.mjs');
  const { reference } = await import('../vscode-api/inventory.mjs');
  const cases = catalog(await Bun.file(reference).text());
  for (const item of cases) item.evidence = ['fixture'];
  const callback = cases.find(item => item.id === 'CompletionItemProvider.resolveCompletionItem');
  callback.evidence = [];
  const data = { cases, summary: {} };
  expect(() => annotate(data)).toThrow(/CompletionItemProvider.resolveCompletionItem/);
  callback.evidence.push('fixture');
  annotate(data);
  const count = cases.filter(c => c.owner === 'interface' && c.kind === 'method').length;
  expect(data.summary.interfaceMethods).toEqual({ total: count, tested: count });
});

test('the audit requires event and property evidence and keeps each old gap open until its regression passes', async () => {
  const { annotate } = await import('../vscode-api/limitations.mjs');
  const { reference } = await import('../vscode-api/inventory.mjs');
  const cases = catalog(await Bun.file(reference).text());
  for (const item of cases) item.evidence = ['fixture'];
  const data = { cases, summary: {} };
  for (const id of ['WebviewPanel.onDidChangeViewState','CompletionItem.tags']) {
    const row = cases.find(row => row.id === id);
    row.evidence = [];
    expect(() => annotate(data)).toThrow(id);
    row.evidence = ['fixture'];
  }
  annotate(data);
  expect(data.summary.partial).toBe(22);
  expect(data.summary.resolved).toBe(0);
  expect(data.summary.events).toEqual({total:113,tested:113});
  expect(data.summary.properties).toEqual({total:1212,tested:1212});
  cases.find(c=>c.id==='FileSystem.delete').evidence.push('trash routes a literal path to the platform service, honors nonrecursive requests and never falls back to unlink');
  annotate(data);
  expect(data.summary.partial).toBe(21);
  expect(data.summary.resolved).toBe(1);
  expect(data.summary.policy).toBe(6);
});
