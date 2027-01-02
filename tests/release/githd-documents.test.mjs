import { apiCase } from '../vscode-api/case.mjs';
import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { transform } from 'esbuild';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';
import { URI } from '../../src/vs/base/common/uri.ts';
import { Range } from '../../src/vs/editor/common/core/range.ts';

apiCase([
  'TextDocumentContentProvider.provideTextDocumentContent', 'TextDocument.uri', 'TextDocument.getText',
  'languages.setTextDocumentLanguage'
], 'GitHD history document retains its URI, generated text and language', async () => {
  const { root } = prepareBunVscodeShim();
  const result = Bun.spawnSync([process.execPath, '-e', `
    await import('./src-tauri/extension-host/host.cjs');
    const { strict: assert } = require('node:assert');
    const vs = globalThis.__sidex_vscode_shim__;
  const uri = vs.Uri.parse('githd-logs://history//Git History');
  const registration = vs.workspace.registerTextDocumentContentProvider(uri.scheme, {
    provideTextDocumentContent: () => 'commit 123'
  });
  try {
    const doc = await vs.workspace.openTextDocument(uri);
    assert.equal(doc.uri.toString(), uri.toString());
    assert.equal(doc.getText(), 'commit 123');
    assert.equal((await vs.languages.setTextDocumentLanguage(doc, 'githd')).languageId, 'githd');
    console.log('history document verified');
  } finally { registration.dispose(); }
  `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root } });
  cleanupBunVscodeShim(root);
  expect(result.stderr.toString()).not.toContain('AssertionError');
  expect(result.exitCode).toBe(0);
  expect(result.stdout.toString()).toContain('history document verified');
});

test('the workbench creates the first GitHD model using the injected language service', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const constructor = source.slice(source.indexOf('\tconstructor('), source.indexOf('\tprivate async _init('));
  const method = source.slice(source.indexOf('\tprivate _handleMessage('), source.indexOf('\tprivate _onExecuteWorkbenchCommand('));
  const { code } = await transform(`class Host extends Base { ${constructor} _init() {} ${method} }`, {
    loader: 'ts', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } }
  });
  const services = Array.from(constructor.matchAll(/@(I\w+) /g), match => match[1]);
  const Host = new Function('Base', ...services, `${code}\nreturn Host;`)(class {}, ...services.map(() => () => {}));
  let provider;
  const bindings = {
    ITextModelService: { registerTextModelContentProvider(_scheme, value) { provider = value; } },
    ILanguageService: { createById: languageId => ({ languageId }) },
    IModelService: { getModel: () => null, createModel: (text, language, uri) => ({ text, language, uri }) }
  };
  const host = new Host(...services.map(name => bindings[name]));
  host._virtualDocuments = new Map();
  host._request = async () => ({ text: 'commit 123', languageId: 'githd' });
  host._refreshVirtualDocument = () => {};
  const uri = URI.parse('githd-logs://history//Git%20History');
  host._handleMessage({ type: 'registerVirtualDocument', scheme: uri.scheme });
  expect(await provider.provideTextContent(uri)).toEqual({ text: 'commit 123', language: { languageId: 'githd' }, uri });
});

test('the workbench sends content changes for extension-owned history documents', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const methods = source.slice(source.indexOf('\tprivate _canSyncExtHostDocument('), source.indexOf('\tprivate _syncActiveEditor('));
  const { code } = await transform(`class TestHost { ${methods} }`, { loader: 'ts' });
  const TestHost = new Function('isSyncedModelScheme', `${code}\nreturn TestHost;`)(scheme => scheme === 'file' || scheme === 'vscode-file');
  const host = new TestHost();
  const messages = [];
  const model = scheme => ({
    uri: { scheme, toString: () => `${scheme}://history//Git%20History` },
    getValue: () => 'Loading', getLanguageId: () => 'githd', getVersionId: () => 1,
    onDidChangeContent(listener) { this.change = listener; return { dispose() {} }; }
  });
  const history = model('githd-logs');
  const internal = model('private-preview');
  Object.assign(host, {
    _connected: true, _virtualDocuments: new Map([['githd-logs', {}]]), _hostDocumentVersions: new Map(),
    _modelContentListeners: new Map(), _register() {}, _nextId: () => messages.length,
    _send: message => messages.push(message),
    modelService: { onModelAdded() {}, onModelRemoved() {}, getModels: () => [history, internal] },
    textFileService: { isDirty: () => false, files: { onDidSave() {} } },
  });
  host._syncOpenDocuments();
  history.change?.({ changes: [], isFlush: true });
  expect(messages.map(({ type, params }) => [type, params.uri])).toEqual([
    ['documentOpened', 'githd-logs://history//Git%20History'],
    ['documentChanged', 'githd-logs://history//Git%20History'],
  ]);
});

test('the desktop bridge invokes the registered workbench context command', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const method = source.slice(source.indexOf('\tprivate _onExecuteWorkbenchCommand('), source.indexOf('\tprivate _getActiveEditorState('));
  const { code } = await transform(`class TestHost { ${method} }`, { loader: 'ts' });
  const Host = new Function(`${code}\nreturn TestHost;`)();
  const host = new Host();
  const called = [];
  host.commandService = { executeCommand: async (...args) => { called.push(args); } };
  host._getActiveEditorState = () => null;
  host._send = () => {};
  host._nextId = () => 1;
  host._onExecuteWorkbenchCommand(1, 'setContext', ['githd.hasGitRepo', true]);
  expect(called).toEqual([['_setContext', 'githd.hasGitRepo', true]]);
});

test('GitHD can set workbench context, see a mouse selection and open a tree item', () => {
  const { root } = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      const assert = require('node:assert/strict');
      const host = require('./src-tauri/extension-host/host.cjs');
      host.initialize();
      const vs = globalThis.__sidex_vscode_shim__;
      const request = (type, params) => host.handleMessage({ id: 1, type, params });
      let context;
      host.on('event', event => {
        if (event.type === 'executeWorkbenchCommand') {
          context = [event.command, ...event.args];
          queueMicrotask(() => request('workbenchCommandResult', { reqId: event.reqId }));
        }
        if (event.type === 'showQuickPick') queueMicrotask(() => request('messageResponse', { requestId: event.id, value: 1 }));
      });
      await vs.commands.executeCommand('setContext', 'githd.hasGitRepo', true);
      assert.deepEqual(context, ['setContext', 'githd.hasGitRepo', true]);
      const firstBranch = { label: 'same name', ref: 'HEAD' };
      const secondBranch = { label: 'same name', ref: 'HEAD~' };
      assert.equal(await vs.window.showQuickPick(Promise.resolve([firstBranch, secondBranch])), secondBranch);
      let clicked = false;
      const uri = 'githd-logs://history//Git%20History';
      request('documentOpened', { uri, languageId: 'githd', version: 1, text: 'commit' });
      request('editorsDelta', { addedEditors: [{ id: 'history', documentUri: uri }], newActiveEditor: 'history' });
      vs.window.onDidChangeTextEditorSelection(event => {
        clicked = event.kind === vs.TextEditorSelectionChangeKind.Mouse && event.textEditor.document.uri.scheme === 'githd-logs';
      });
      request('editorPropertiesChanged', { editorId: 'history', selections: { source: 'mouse', selections: [] } });
      assert.equal(clicked, true);
      const file = vs.Uri.file('/repo/file with spaces.txt');
      const entry = { label: 'file with spaces.txt', command: { command: 'githd.testOpen', arguments: [file] } };
      vs.commands.registerCommand('githd.testOpen', uri => uri.with({ scheme: 'git' }).scheme);
      vs.window.createTreeView('githd.files', { treeDataProvider: { getChildren: () => [entry], getTreeItem: item => item } });
      const children = (await request('getTreeChildren', { viewId: 'githd.files' })).result;
      assert.equal(children[0].label, 'file with spaces.txt');
      assert.equal((await request('executeTreeItem', { viewId: 'githd.files', handle: children[0].handle })).result, 'git');
      console.log('history interaction verified');
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 5000 });
    expect(result.stderr.toString()).not.toContain('AssertionError');
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString(), result.stderr.toString()).toContain('history interaction verified');
  } finally {
    cleanupBunVscodeShim(root);
  }
});

test('a GitHD comparison reads both revisions from the containing repository', async () => {
  const { readGitRevision } = await import('../../src/vs/workbench/contrib/scm/browser/gitRevisionContent.ts');
  const workspace = mkdtempSync(join(tmpdir(), 'sidex-githd-revisions-'));
  try {
    const repo = join(workspace, 'nested repo');
    const file = join(repo, 'src', 'with spaces.txt');
    mkdirSync(join(repo, 'src'), { recursive: true });
    const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    git(repo, ['init', '-q']);
    for (const content of ['before\n', 'after\n']) {
      writeFileSync(file, content);
      git(repo, ['add', '.']);
      git(repo, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', content.trim()]);
    }
    const uri = ref => URI.file(file).with({ scheme: 'git', query: JSON.stringify({ path: file, ref }) });
    const run = async (cwd, args) => git(cwd, args);
    expect(await readGitRevision(uri('HEAD~'), [URI.file(workspace)], run)).toBe('before\n');
    expect(await readGitRevision(uri('HEAD'), [URI.file(workspace)], run)).toBe('after\n');
    expect(await readGitRevision(uri('--help'), [URI.file(workspace)], run)).toBeNull();
    expect(await readGitRevision(uri('HEAD'), [URI.file(join(workspace, 'other'))], run)).toBeNull();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

apiCase([
  'HoverProvider.provideHover', 'Hover.contents', 'MarkdownString.isTrusted', 'TextDocument.isDirty',
  'TextDocument.isClosed'
], 'GitHD can compare editor document identity and compose trusted line-end hover details', () => {
  const { root } = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      const assert = require('node:assert/strict');
      const host = require('./src-tauri/extension-host/host.cjs');
      host.initialize();
      const vs = globalThis.__sidex_vscode_shim__;
      const request = (type, params) => host.handleMessage({ id: 1, type, params });
      const uri = 'file:///repo/source%20file.ts';
      request('documentOpened', { uri, languageId: 'typescript', version: 1, text: 'let n = 1;\\r\\n' });
      request('editorsDelta', { addedEditors: [{ id: 'source', documentUri: uri }], newActiveEditor: 'source' });
      const editor = vs.window.activeTextEditor;
      const document = editor.document;
      const file = document.uri;
      assert.equal(editor.document, document);
      assert.equal(editor.document.uri, file);
      assert.match(file.fsPath, /source file\\.ts$/);
      assert.equal(document.lineAt(0).range.end.character, 10);
      const hoverContents = [
        new vs.MarkdownString('Changed files'),
        new vs.MarkdownString('[commit](command:githd.openCommit) Alice'),
      ];
      hoverContents[1].isTrusted = { enabledCommands: ['githd.openCommit'] };
      for (const markdown of hoverContents) {
        vs.languages.registerHoverProvider({ scheme: 'file' }, {
          provideHover(doc, position) {
            if (doc.uri === file && !doc.isDirty && position.character === doc.lineAt(0).range.end.character) {
              return new vs.Hover(markdown);
            }
          },
        });
      }
      const hover = () => new Promise((resolve, reject) => {
        const listener = event => {
          if (event.id === 1) { host.off('event', listener); resolve(event.result); }
        };
        host.on('event', listener);
        try { request('provideHover', { uri, position: { line: 0, character: 10 } }); }
        catch (error) { reject(error); }
      });
      const detail = await hover();
      assert.deepEqual(detail.contents.map(content => content.value), hoverContents.map(content => content.value));
      assert.deepEqual(detail.contents[1].isTrusted, { enabledCommands: ['githd.openCommit'] });
      request('documentChanged', { uri, version: 2, text: 'let n = 2;\\r\\n', isDirty: true });
      assert.equal(document.getText(), 'let n = 2;\\r\\n');
      assert.equal(document.version, 2);
      assert.equal(await hover(), null);
      request('documentSaved', { uri });
      assert.equal(document.isDirty, false);
      request('documentClosed', { uri });
      assert.equal(document.isClosed, true);
      request('documentOpened', { uri, languageId: 'typescript', version: 1, text: '' });
      assert.notEqual(editor.document, document);
      console.log('line blame verified');
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 4500 });
    expect(result.stderr.toString()).not.toContain('AssertionError');
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString(), result.stderr.toString()).toContain('line blame verified');
  } finally {
    cleanupBunVscodeShim(root);
  }
});

test('the workbench anchors a hover with no range at the end of the line', async () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const method = source.slice(source.indexOf('\tprivate async _provideHover('), source.indexOf('\tprivate async _provideDefinition('));
  const { code } = await transform(`class TestHost { ${method} }`, { loader: 'ts' });
  const Host = new Function('Range', 'modelToParams', `${code}\nreturn TestHost;`)(Range, () => ({}));
  const host = new Host();
  const content = { value: '[Alice](command:githd.openCommit)', isTrusted: { enabledCommands: ['githd.openCommit'] } };
  host._request = async () => ({ contents: [content] });
  const hover = await host._provideHover({ getWordAtPosition: () => null }, { lineNumber: 5, column: 11 });
  expect(hover).toEqual({ contents: [content], range: new Range(5, 11, 5, 11) });
});

test('GitHD blame defaults to detail immediately after extension installation', () => {
  const { root } = prepareBunVscodeShim();
  try {
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      publisher: 'lang2hong', name: 'githd',
      contributes: { configuration: { properties: { 'githd.blameView.enabled': { default: 'detail' } } } },
    }));
    const result = Bun.spawnSync([process.execPath, '-e', `
      const assert = require('node:assert/strict');
      const host = require('./src-tauri/extension-host/host.cjs');
      host.initialize();
      const load = () => host.handleMessage({ id: 1, type: 'loadExtension', params: { extensionPath: process.env.SIDEX_BUN_SHIM_DIR } });
      const configuration = globalThis.__sidex_vscode_shim__.workspace.getConfiguration('githd.blameView');
      assert.equal(load().result.extensionId, 'lang2hong.githd');
      assert.equal(configuration.get('enabled'), 'detail');
      await configuration.update('enabled', 'blame');
      load();
      assert.equal(configuration.get('enabled'), 'blame');
      console.log('GitHD configuration verified');
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 4500 });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString(), result.stderr.toString()).toContain('GitHD configuration verified');
  } finally {
    cleanupBunVscodeShim(root);
  }
});

test('file-wide history hover is independent of an unresponsive language server', () => {
  const { root } = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      const assert = require('node:assert/strict');
      const host = require('./src-tauri/extension-host/host.cjs');
      host.initialize();
      const vs = globalThis.__sidex_vscode_shim__;
      const uri = 'file:///repo/sample.ts';
      const send = (type, params) => host.handleMessage({ id: 10, type, params });
      send('documentOpened', { uri, languageId: 'typescript', version: 1, text: 'sample' });
      let languageCalls = 0;
      vs.languages.registerHoverProvider('typescript', { provideHover() { languageCalls++; return new Promise(() => {}); } });
      for (const text of ['Committed Files', 'Alice']) {
        vs.languages.registerHoverProvider({ scheme: 'file' }, { provideHover() { return new vs.Hover(text); } });
      }
      const caps = send('getProviderCapabilities', {}).result;
      const answer = new Promise(resolve => host.on('event', event => { if (event.id === 10) resolve(event.result); }));
      send('provideHover', { uri, position: { line: 0, character: 6 }, documentWide: true });
      assert.equal(languageCalls, 0);
      assert.equal(caps.hover.filter(p => p.documentWide).length, 2);
      assert.deepEqual((await answer).contents.map(c => c.value), ['Committed Files', 'Alice']);
      console.log('independent hover verified');
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 4500 });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString()).toContain('independent hover verified');
  } finally {
    cleanupBunVscodeShim(root);
  }
});
