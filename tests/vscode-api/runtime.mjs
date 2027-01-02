// Run in a separate Bun worker. The extension shim installs process-wide
// module hooks. Do not activate installed extensions or invoke real services.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRuntime } from './inventory.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function argument(api, row, param, index) {
  const { type, name } = param;
  const uri = api.Uri.parse('audit:/folder/file.ts');
  const start = new api.Position(1, 2);
  const range = new api.Range(start, new api.Position(4, 5));
  if (type.startsWith('Array<') || type.startsWith('ReadonlyArray<') || type.endsWith('[]')) return [];
  if (type.startsWith('string') || type.includes(' | string')) {
    if (name === 'mime' || name === 'mimeType') return 'text/plain';
    if (type.startsWith('WorkspaceFolder')) return '/audit';
    return 'case-' + name;
  }
  if (type.startsWith('number')) return row.parent === 'Color' ? (index + 1) / 5 : index + 1;
  if (type === 'boolean') return true;
  if (type.startsWith('(')) return () => {};
  if (type.startsWith('MarkdownString')) return new api.MarkdownString('example');
  if (type === 'Command') return { title: 'sample', command: 'test.sample' };
  if (type.startsWith('Range')) return range;
  if (type.startsWith('Uri')) return uri;
  if (type.startsWith('Position')) return start;
  if (type.startsWith('WorkspaceFolder')) return api.TaskScope.Workspace;
  if (type.startsWith('TerminalOptions')) return { name: 'fixture' };
  if (type.startsWith('TaskDefinition')) return { type: 'fixture' };
  if (type.startsWith('ProcessExecution')) return new api.ProcessExecution('fixture');
  if (type.startsWith('ShellQuotedString')) return name;
  const samples = {
    NotebookRange: () => new api.NotebookRange(1, 3), Location: () => new api.Location(uri, range),
    SemanticTokensLegend: () => new api.SemanticTokensLegend(['class'], []),
    TestCoverageCount: () => new api.TestCoverageCount(1, 2),
    CallHierarchyItem: () => new api.CallHierarchyItem(1, 'foo', '', uri, range, range),
    CodeActionKind: () => api.CodeActionKind.QuickFix, SnippetString: () => new api.SnippetString('x'),
    ThemeColor: () => new api.ThemeColor('editor.foreground'), Color: () => new api.Color(.2, .3, .4, .5),
    Uint32Array: () => new Uint32Array([0, 0, 1, 0, 0]), Uint8Array: () => new Uint8Array([32, 65]),
    DocumentDropOrPasteEditKind: () => api.DocumentDropOrPasteEditKind.Text,
    DebugSession: () => ({ id: 'session', name: 'test', type: 'fixture' }),
    DebugAdapter: () => ({ handleMessage() {}, dispose() {}, onDidSendMessage: new api.EventEmitter().event }),
    T: () => 'test', unknown: () => ({ sample: true }), any: () => 'sample', object: () => ({}), ChatResult: () => ({}),
    CompletionItemLabel: () => ({ label: 'result' }), TestRunProfile: () => ({ label: 'test', kind: api.TestRunProfileKind.Run })
  };
  if (samples[type]) return samples[type]();
  if (api[type] && Object.values(api[type]).some(x => typeof x === 'number')) return Object.values(api[type]).find(x => typeof x === 'number');
  if (type.includes('string')) return 'case-' + name;
  if (type.startsWith('{') || type.startsWith('Record<')) return {};
  if (param.optional) return undefined;
  throw Error('No input fixture for ' + type);
}

function samples(v, host) {
  const ExtensionContext = host._createExtensionContext('fixture.api', { extensionPath: process.cwd(), activated: true, exports: { fixture: true }, manifest: { packageJSON: { name: 'api', publisher: 'fixture' } } });
  const SourceControl = v.scm.createSourceControl('audit', 'Audit');
  const CommentController = v.comments.createCommentController('audit', 'Audit');
  const TestController = v.tests.createTestController('audit', 'Audit');
  const QuickPick = v.window.createQuickPick();
  const InputBox = v.window.createInputBox();
  const OutputChannel = v.window.createOutputChannel('audit');
  const source = new v.CancellationTokenSource();
  const session = { id: 'audit', type: 'demo', name: 'fixture' };
  host.emit('debugFocus', { session, threadId: 1 });
  const DebugThread = v.debug.activeStackItem;
  host.emit('debugFocus', { session, threadId: 1, frameId: 42 });
  const DebugStackFrame = v.debug.activeStackItem;
  host.emit('debugFocus', {});
  const result = {
    SignatureHelp: new v.SignatureHelp(), LanguageModelError: v.LanguageModelError.NotFound('fixture'),
    Breakpoint: new v.SourceBreakpoint(new v.Location(v.Uri.file('/audit'), new v.Position(1, 2))),
    DebugThread, DebugStackFrame,
    ChatRequestTurn: new v.ChatRequestTurn('demo', 'ask', [], 'audit', []),
    ChatResponseTurn: new v.ChatResponseTurn([], {}, 'audit', 'ask'),
    EventEmitter: new v.EventEmitter(), WorkspaceEdit: new v.WorkspaceEdit(), Extension: ExtensionContext.extension,
    ExtensionContext, Memento: ExtensionContext.globalState, SecretStorage: ExtensionContext.secrets,
    LanguageModelAccessInformation: ExtensionContext.languageModelAccessInformation,
    SourceControl, SourceControlInputBox: SourceControl.inputBox, SourceControlResourceGroup: SourceControl.createResourceGroup('g', 'group'),
    CommentController, CommentThread: CommentController.createCommentThread(v.Uri.parse('audit:/demo'), new v.Range(0, 0, 1, 0), []),
    TestController, TestItemCollection: TestController.items, TestItem: TestController.createTestItem('item', 'item'),
    CancellationTokenSource: source, CancellationToken: source.token, Uri: v.Uri.parse('audit:/file.ts'),
    TaskGroup: v.TaskGroup.Build, CodeActionKind: v.CodeActionKind.QuickFix,
    DocumentDropOrPasteEditKind: v.DocumentDropOrPasteEditKind.Text,
    Clipboard: v.env.clipboard, FileSystem: v.workspace.fs, WorkspaceConfiguration: v.workspace.getConfiguration('editor'),
    DiagnosticCollection: v.languages.createDiagnosticCollection('fixture'), WindowState: v.window.state, TabGroups: v.window.tabGroups,
    QuickPick, QuickInput: QuickPick, InputBox, OutputChannel, StatusBarItem: v.window.createStatusBarItem(),
    TextEditorDecorationType: v.window.createTextEditorDecorationType({}),
    NotebookController: v.notebooks.createNotebookController('fixture', 'fixture', 'fixture'),
    TelemetryLogger: v.env.createTelemetryLogger({ sendEventData() { throw Error('Unexpected telemetry'); }, sendErrorData() { throw Error('Unexpected telemetry'); } })
  };
  return result;
}

function exercise(cases, api, host) {
  const instances = samples(api, host);
  const actions = new Map();
  function run(row, status, check) {
    try {
      check();
      actions.set(row.id, { status });
    } catch (error) {
      actions.set(row.id, { status: 'error', detail: error.message.slice(0, 256) });
    }
  }
  for (const row of cases.filter(c => c.kind === 'constructor')) {
    run(row, 'constructed', () => {
      const Ctor = api[row.parent];
      const args = row.inputs.map((param, i) => argument(api, row, param, i));
      const instance = new Ctor(...args);
      assert.ok(instance instanceof Ctor);
      if (row.inputs.some(p => p.optional)) {
        const minimal = new Ctor(...args.slice(0, row.inputs.findIndex(p => p.optional)));
        assert.ok(minimal instanceof Ctor);
        minimal.dispose?.();
      }
      // Only compare ordinary scalar fields that are constructor arguments.
      // A formatted string or typed part may be converted by VS Code.
      row.inputs.forEach((p, index) => {
        if (!(p.name in instance) || !['number', 'string', 'boolean'].includes(p.type)) return;
        if (p.name === 'value' && row.parent === 'ChatResponseMarkdownPart') return;
        assert.deepEqual(instance[p.name], args[index], row.id + ' failed to retain ' + p.name);
      });
      if (!instances[row.parent]) instances[row.parent] = instance;
      else instance.dispose?.();
    });
  }
  const results = inspectRuntime(cases, api, instances);
  for (const row of cases) {
    if (row.kind !== 'event' || results.get(row.id).status !== 'shape') continue;
    run(row, 'event', () => {
      const owner = row.owner === 'namespace' ? api[row.parent] : instances[row.parent];
      const subscriptions = [];
      const disposable = owner[row.name](() => {}, undefined, subscriptions);
      assert.equal(typeof disposable?.dispose, 'function');
      disposable.dispose();
      disposable.dispose();
      assert.ok(subscriptions.includes(disposable), 'Missing registration in the supplied disposable array');
    });
  }
  // Exercise the same capability table that is exported to the desktop,
  // with a second live registration to catch over-broad removal.
  for (const row of cases.filter(r => r.parent === 'languages' && r.name.startsWith('register'))) {
    run(row, 'registration', () => {
      const args = { selector: 'typescript', provider: {}, triggerCharacters: '.', firstTriggerCharacter: ':',
        moreTriggerCharacter: ',', legend: new api.SemanticTokensLegend(['keyword'], []),
        metadata: { triggerCharacters: ['.'], pasteMimeTypes: ['text/plain'], dropMimeTypes: ['text/plain'] }, metaData: { label: 'fixture' } };
      const register = () => host._activationContext.run({ id: 'fixture.api' }, () =>
        api.languages[row.name](...row.inputs.map(p => args[p.name])));
      const before = host._providerCapabilities();
      const first = register();
      const second = register();
      try {
        const caps = host._providerCapabilities();
        const kinds = Object.keys(caps).filter(k => caps[k].length !== (before[k]?.length ?? 0));
        assert.equal(kinds.length, 1);
        const [key] = kinds;
        assert.equal(caps[key].length, (before[key]?.length ?? 0) + 2);
        assert.equal(caps[key].at(-1).extensionId, 'fixture.api');
        first.dispose();
        first.dispose();
        assert.equal(host._providerCapabilities()[key].length, caps[key].length - 1);
      } finally { first.dispose(); second.dispose(); }
      assert.deepEqual(host._providerCapabilities(), before);
    });
  }
  for (const [id, value] of actions) results.set(id, value);
  for (const item of new Set(Object.values(instances))) item?.dispose?.();
  return results;
}

export function probe(cases) {
  const shim = prepareBunVscodeShim();
  const before = process.env.SIDEX_BUN_SHIM_DIR;
  const original = process.env.SIDEX_USER_DATA_DIR;
  const sandbox = mkdtempSync(join(tmpdir(), 'sidex-vscode-'));
  try {
    process.env.SIDEX_BUN_SHIM_DIR = shim.root;
    process.env.SIDEX_USER_DATA_DIR = sandbox;
    const host = require('../../src-tauri/extension-host/host.cjs');
    return exercise(cases, globalThis.__sidex_vscode_shim__, host);
  } finally {
    if (before === undefined) delete process.env.SIDEX_BUN_SHIM_DIR;
    else process.env.SIDEX_BUN_SHIM_DIR = before;
    if (original === undefined) delete process.env.SIDEX_USER_DATA_DIR;
    else process.env.SIDEX_USER_DATA_DIR = original;
    cleanupBunVscodeShim(shim.root);
    rmSync(sandbox, { recursive: true, force: true });
  }
}
