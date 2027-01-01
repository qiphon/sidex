import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fixture } from './helpers.mjs';

const require = createRequire(import.meta.url);
const { prepareBunVscodeShim, cleanupBunVscodeShim } = require('../../src-tauri/extension-host/bun-vscode-shim.cjs');
const shim = prepareBunVscodeShim();
const previousShim = process.env.SIDEX_BUN_SHIM_DIR;
process.env.SIDEX_BUN_SHIM_DIR = shim.root;
const host = require('../../src-tauri/extension-host/host.cjs');
if (previousShim === undefined) delete process.env.SIDEX_BUN_SHIM_DIR;
else process.env.SIDEX_BUN_SHIM_DIR = previousShim;
afterAll(() => cleanupBunVscodeShim(shim.root));
const api = globalThis.__sidex_vscode_shim__;

// Void reference 6703a7d1: extHostExtensionService.ts, extHostCommands.ts,
// and vscode-api-tests singlefolder-tests/state.test.ts.
function loadExtension(f, name, entry, manifest = {}) {
  const main = f.write(name + '/entry.cjs', entry);
  f.write(name + '/package.json', JSON.stringify({
    name, publisher: 'parity', version: '1.0.0', main: 'entry.cjs',
    activationEvents: ['onCommand:parity.lazy'], ...manifest,
  }));
  const reply = host.handleMessage({ type: 'loadExtension', params: { extensionPath: path.dirname(main) } });
  assert.equal(reply.error, undefined);
  return reply.result.extensionId;
}

test('extension metadata stays live and explicit activation shares one invocation', async () => {
  const f = fixture('sidex-void-extension-');
  try {
    const id = loadExtension(f, 'Consumer', `
      let calls = 0;
      exports.activate = async context => ({ calls: ++calls, context });
    `);
    const extension = api.extensions.getExtension(id.toUpperCase());
    const listed = api.extensions.all.find(item => item.id === id);
    assert.ok(extension);
    assert.equal(extension.id, id);
    assert.equal(extension.isActive, false);
    assert.equal(extension.exports, undefined);
    assert.equal(api.extensions.getExtension('parity.absent'), undefined);
    const [first, second] = await Promise.all([extension.activate(), listed.activate()]);
    assert.equal(first.calls, 1);
    assert.equal(first, second);
    assert.equal(extension.isActive, true);
    assert.equal(listed.exports, first);
    assert.equal(first.context.extension.exports, first);
  } finally {
    f.dispose();
  }
});

test('extension activation respects private exports and propagates repeat failures', async () => {
  const f = fixture('sidex-void-extension-');
  try {
    const privateId = loadExtension(f, 'private-api', 'exports.activate = () => ({ private: true });', { api: 'none' });
    const extension = api.extensions.getExtension(privateId);
    assert.equal(await extension.activate(), undefined);
    assert.equal(extension.isActive, true);
    assert.equal(extension.exports, undefined);

    const brokenId = loadExtension(f, 'broken', 'exports.activate = () => { throw new Error("fixture activation failed"); };');
    const broken = api.extensions.getExtension(brokenId);
    await assert.rejects(broken.activate(), /fixture activation failed/);
    await assert.rejects(broken.activate(), /fixture activation failed/);
    assert.equal(broken.isActive, false);
  } finally {
    f.dispose();
  }
});

test('command registration rejects invalid and duplicate IDs and disposes only once', async () => {
  const commands = api.commands;
  const id = 'parity.lifecycle';
  const privateId = '_parity.internal';
  const receiver = { prefix: '命令' };
  const events = [];
  const onEvent = event => { if (event.commandId === id) events.push(event.type); };
  host.on('event', onEvent);
  let internal, first, replacement;
  try {
    first = commands.registerCommand(id, function (arg) { return this.prefix + arg; }, receiver);
    internal = commands.registerCommand(privateId, () => true);
    assert.throws(() => commands.registerCommand('   ', () => {}), /invalid id/i);
    assert.throws(() => commands.registerCommand(id, () => {}), /already exists/i);
    assert.equal(await commands.executeCommand(id, '🚀'), '命令🚀');
    assert.ok((await commands.getCommands()).includes(privateId));
    assert.ok(!(await commands.getCommands(true)).includes(privateId));
    first.dispose();
    assert.ok(!(await commands.getCommands()).includes(id));
    replacement = commands.registerCommand(id, () => 'replacement');
    first.dispose();
    assert.equal(await commands.executeCommand(id), 'replacement');
    replacement.dispose();
    assert.deepEqual(events, ['commandRegistered', 'commandUnregistered', 'commandRegistered', 'commandUnregistered']);
  } finally {
    host.removeListener('event', onEvent);
    first?.dispose();
    replacement?.dispose();
    internal?.dispose();
  }
});

test('workspace and global mementos preserve JSON values and delete undefined keys', async () => {
  const f = fixture('sidex-void-extension-');
  try {
    const id = loadExtension(f, 'state', 'exports.activate = context => context;');
    await host._activateExtension(id);
    const { globalState, workspaceState } = api.extensions.getExtension(id).exports;
    for (const state of [globalState, workspaceState]) {
      assert.deepEqual(state.keys(), []);
      assert.equal(state.get('value', 'fallback'), 'fallback');
      await state.update('value', null);
      assert.equal(state.get('value', 'fallback'), null);
      const value = { date: new Date('2026-01-01T00:00:00Z'), pattern: /parity/ };
      await state.update('value', value);
      value.date.setUTCFullYear(2027);
      assert.deepEqual(state.get('value'), { date: '2026-01-01T00:00:00.000Z', pattern: {} });
      const cycle = {};
      cycle.self = cycle;
      assert.throws(() => state.update('value', cycle), /circular|cyclic/i);
      await state.update('value', undefined);
      assert.deepEqual(state.keys(), []);
      assert.equal(state.get('value', 'fallback'), 'fallback');
    }
    await globalState.update('isolated', true);
    assert.equal(workspaceState.get('isolated'), undefined);
  } finally {
    f.dispose();
  }
});

test('deactivation awaits the module hook and disposes subscriptions once', async () => {
  const f = fixture('sidex-void-extension-');
  try {
    const id = loadExtension(f, 'deactivate', `
      const calls = [];
      exports.activate = context => {
        context.subscriptions.push(globalThis.__sidex_vscode_shim__.commands.registerCommand('parity.cleanup', () => true));
        context.subscriptions.push({ dispose: () => calls.push('disposed') });
        return { calls };
      };
      exports.deactivate = async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        calls.push('deactivated');
      };
    `);
    const extension = api.extensions.getExtension(id);
    const exported = await extension.activate();
    assert.equal(await api.commands.executeCommand('parity.cleanup'), true);
    const deactivate = () => host.handleMessage({ type: 'deactivateExtension', params: { extensionId: id } });
    const replies = await Promise.all([deactivate(), deactivate()]);
    for (const reply of replies) assert.equal(reply.result?.deactivated, true);
    assert.ok(exported.calls.includes('deactivated'));
    assert.equal(exported.calls.filter(call => call === 'deactivated').length, 1);
    assert.equal(exported.calls.filter(call => call === 'disposed').length, 1);
    assert.equal(extension.isActive, false);
    assert.equal(extension.exports, undefined);
    assert.ok(!(await api.commands.getCommands()).includes('parity.cleanup'));
  } finally {
    f.dispose();
  }
});

test('Bun exposes declared VS Code runtime symbols without relying on fallback proxies', async () => {
  const ts = (await import('typescript')).default;
  const file = 'src/vscode-dts/vscode.d.ts';
  const source = ts.createSourceFile(file, await Bun.file(file).text(), ts.ScriptTarget.Latest);
  const root = source.statements.find(s => s.name?.text === 'vscode');
  const missing = [];
  function inspect(body, target, prefix) {
    for (const s of body.statements) {
      const names = ts.isVariableStatement(s) ? s.declarationList.declarations.map(d => d.name.text)
        : ts.isClassDeclaration(s) || ts.isEnumDeclaration(s) || ts.isModuleDeclaration(s) || ts.isFunctionDeclaration(s) ? [s.name.text] : [];
      for (const key of names) {
        if (!Object.hasOwn(target, key) || ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && typeof target[key] !== 'function')) missing.push(prefix + key);
        else if (ts.isModuleDeclaration(s)) inspect(s.body, target[key], key + '.');
        else if (ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) {
          for (const member of s.members) {
            const name = member.name?.text;
            if (!name) continue;
            const isStatic = ts.isEnumDeclaration(s) || member.modifiers?.some(m => m.kind === ts.SyntaxKind.StaticKeyword);
            if (!isStatic && !ts.isMethodDeclaration(member)) continue;
            const owner = isStatic ? target[key] : target[key].prototype;
            if (!(name in owner) || (ts.isMethodDeclaration(member) && typeof owner[name] !== 'function')) missing.push(key + '.' + name);
          }
        }
      }
    }
  }
  inspect(root.body, api, '');
  assert.deepEqual([...new Set(missing)], []);
});

test('extension value types preserve ranges, payloads and kind hierarchy', () => {
  const p = new api.Position(1, 2);
  const edit = api.SnippetTextEdit.insert(p, new api.SnippetString('hello'));
  assert.ok(edit.range.isEmpty);
  assert.equal(edit.snippet.value, 'hello');
  const kind = api.DocumentDropOrPasteEditKind.Text;
  assert.ok(kind.contains(kind.append('html')));
  assert.ok(!kind.contains(api.DocumentDropOrPasteEditKind.Empty.append('textual')));
  assert.equal(api.QuickPickItemKind.Separator, -1);
  const data = new Uint32Array([1,2]);
  assert.equal(new api.SemanticTokensEdits([new api.SemanticTokensEdit(0,1,data)]).edits[0].data, data);
});

test('Bun workspace encoding round trips Unicode and authentication deduplicates accounts', async () => {
  for (const encoding of ['utf8','utf8bom','utf16le','utf16be']) {
    const bytes = await api.workspace.encode('测试🚀', {encoding});
    assert.equal(await api.workspace.decode(bytes), '测试🚀');
  }
  const account = { id:'a', label:'A' };
  const reg = api.authentication.registerAuthenticationProvider('fixture.accounts','Test',{
    async getSessions() { return [{account,accessToken:'secret'}, {account}]; }
  });
  try { assert.deepEqual(await api.authentication.getAccounts('fixture.accounts'), [account]); }
  finally { reg.dispose(); }
});

test('notebook serializer opens, edits and saves a file with lifecycle events', async () => {
  const f = fixture('sidex-notebook-');
  const uri = api.Uri.file(f.write('sample.demo','first'));
  const events = [];
  const w = api.workspace;
  const regs = [
    w.registerNotebookSerializer('demo', {
      deserializeNotebook: bytes => new api.NotebookData([new api.NotebookCellData(2,new TextDecoder().decode(bytes),'python')]),
      serializeNotebook: data => new TextEncoder().encode(data.cells.map(c=>c.value).join(','))
    }),
    w.onDidOpenNotebookDocument(()=>events.push('open')),
    w.onDidChangeNotebookDocument(()=>events.push('change')),
    w.onWillSaveNotebookDocument(()=>events.push('will')),
    w.onDidSaveNotebookDocument(()=>events.push('saved'))
  ];
  try {
    const doc = await w.openNotebookDocument(uri);
    assert.equal(await w.openNotebookDocument(uri), doc);
    assert.equal(doc.cellAt(0).document.getText(), 'first');
    assert.equal((await api.window.showNotebookDocument(doc)).document, doc);
    const edit = new api.WorkspaceEdit();
    edit.set(uri,[api.NotebookEdit.insertCells(1,[new api.NotebookCellData(2,'second','python')])]);
    assert.ok(await w.applyEdit(edit));
    assert.ok(doc.isDirty);
    assert.ok(await doc.save());
    assert.equal(await Bun.file(uri.fsPath).text(),'first,second');
    assert.deepEqual(events,['open','change','will','saved']);
  } finally { regs.forEach(r=>r.dispose()); f.dispose(); }
});

test('terminal focus, stack changes and save responses are observable', async () => {
  const terminal = api.window.createTerminal('demo');
  terminal.show();
  assert.equal(api.window.activeTerminal, terminal);
  terminal.dispose();
  assert.ok(!api.window.terminals.includes(terminal));
  const frames = [];
  const reg = api.debug.onDidChangeActiveStackItem(item => frames.push(item));
  await host.handleMessage({id:101,type:'debugFocus',params:{session:{id:'s'},threadId:2,frameId:0}});
  assert.ok(frames[0] instanceof api.DebugStackFrame);
  reg.dispose();
  const uri = api.Uri.file('/test.txt');
  host.once('event', e => host.handleMessage({id:102,type:'messageResponse',params:{requestId:e.requestId,value:{uri:uri.toString()}}}));
  assert.equal((await api.workspace.save(uri)).toString(),uri.toString());
});

test('registered virtual files stay in the owning provider', async () => {
  const w = api.workspace;
  const uri = api.Uri.parse('demo-fs:/sidex-test-nonexistent-dir/file.txt');
  let data;
  const reg = w.registerFileSystemProvider(uri.scheme,{
    writeFile(resource, bytes, options) { assert.equal(resource,uri); assert.ok(options.create && options.overwrite); data = bytes; },
    readFile() { return data; }
  });
  try {
    await w.fs.writeFile(uri,await w.encode('virtual'));
    assert.equal(await w.decode(await w.fs.readFile(uri)),'virtual');
    assert.equal((await w.openTextDocument(uri)).getText(),'virtual');
  } finally { reg.dispose(); }
  assert.equal(w.fs.isWritableFileSystem(uri.scheme),undefined);
  await assert.rejects(w.fs.readFile(uri), {code:'Unavailable'});
});

test('snippet nesting, escaping and per-resource edits', () => {
  const snippet = new api.SnippetString().appendText('$').appendPlaceholder(s => s.appendChoice(['a,b','c'])).appendVariable('NAME',s=>s.appendTabstop()).appendTabstop(0);
  assert.equal(snippet.value, '\\$${1:${2|a\\,b,c|}}${NAME:$3}$0');
  const edit = new api.WorkspaceEdit();
  const uri = api.Uri.file('/src/file.ts');
  edit.insert(uri,new api.Position(0,0),'one');
  edit.insert(uri,new api.Position(0,1),'two');
  assert.equal(edit.size,1);
  assert.deepEqual(edit.get(uri).map(e=>e.newText),['one','two']);
});

test('notebook validation rejects a bad batch without changing cells and disposal closes documents', async () => {
  const w = api.workspace;
  const reg = w.registerNotebookSerializer('scratch', {});
  const doc = await w.openNotebookDocument('scratch', new api.NotebookData([new api.NotebookCellData(2,'one','javascript')]));
  await api.window.showNotebookDocument(doc);
  const edit = new api.WorkspaceEdit();
  edit.set(doc.uri,[api.NotebookEdit.deleteCells(new api.NotebookRange(0,1)),api.NotebookEdit.updateCellMetadata(9,{})]);
  assert.equal(await w.applyEdit(edit),false);
  assert.equal(doc.cellCount,1);
  assert.equal(doc.version,1);
  reg.dispose();
  assert.ok(doc.isClosed);
  assert.ok(!w.notebookDocuments.includes(doc));
  assert.ok(!api.window.visibleNotebookEditors.some(e=>e.document===doc));
});

test('Bun interop does not mistake the VS Code API for an ES module or thenable', async () => {
  assert.equal(api.__esModule, undefined);
  assert.equal(api.then, undefined);
  assert.equal(await Promise.resolve(api), api);
  assert.equal(api.nonexistentExtensionFeature, undefined);
});

test('desktop kernel lifecycle uses real notebook cells, serializes output and releases documents on close', async () => {
  const ctrl = api.notebooks.createNotebookController('fixture-kernel', 'jupyter-notebook', 'Fixture', async ([cell]) => {
    const execution = ctrl.createNotebookCellExecution(cell);
    execution.start();
    execution.executionOrder = 7;
    await execution.replaceOutput(new api.NotebookCellOutput([api.NotebookCellOutputItem.text(cell.document.getText())]));
    execution.end(true);
  });
  const key = host._workbench.snapshot().find(p => p.id === ctrl.id).key;
  const uri = 'file:///example/real.ipynb';
  try {
    const result = await host._workbench.handle({ op: 'run', key, uri, index: 0, cells: [{ kind: 2, languageId: 'python', value: 'print(1)' }] });
    assert.equal(result.success, true);
    assert.equal(result.order, 7);
    assert.equal(result.outputs[0][0].value, 'print(1)');
    const doc = api.window.activeNotebookEditor.document;
    await host._workbench.handle({ op: 'close', key, uri });
    assert.equal(doc.isClosed, true);
    assert.equal(api.workspace.notebookDocuments.includes(doc), false);
    assert.notEqual(api.window.activeNotebookEditor?.document, doc);
  } finally {
    ctrl.dispose();
  }
});

test('discovering notebook kernels and accounts lazily activates only their contributing extensions', async () => {
  const f = fixture('sidex-lazy-providers-');
  const auth = loadExtension(f, 'lazy-auth', `
    exports.activate = ctx => ctx.subscriptions.push(globalThis.__sidex_vscode_shim__.authentication.registerAuthenticationProvider(
      'lazyLogin', 'Account', { getSessions: async () => [{account:{id:'a', label:'Example'}}] }
    ));
  `, { activationEvents: [], contributes: { authentication: [{ id: 'lazyLogin', label: 'Account' }] } });
  const kernel = loadExtension(f, 'lazy-kernel', `
    exports.activate = ctx => ctx.subscriptions.push(globalThis.__sidex_vscode_shim__.notebooks.createNotebookController(
      'lazyController', 'jupyter-notebook', 'Kernel'
    ));
  `, { activationEvents: [], contributes: { notebooks: [{ type: 'jupyter-notebook', displayName: 'Test' }] } });
  try {
    assert.equal(api.extensions.getExtension(auth).isActive, false);
    assert.deepEqual(await api.authentication.getAccounts('lazyLogin'), [{ id: 'a', label: 'Example' }]);
    assert.equal(api.extensions.getExtension(kernel).isActive, false);
    const controllers = await host._workbench.handle({ op: 'kernels' });
    assert.ok(controllers.some(c => c.id === 'lazyController'));
  } finally {
    host._workbench.disposeOwner(auth);
    host._workbench.disposeOwner(kernel);
    f.dispose();
  }
});
