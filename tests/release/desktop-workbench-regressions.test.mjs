import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { ExtensionsProposedApi } from '../../src/vs/workbench/services/extensions/common/extensionsProposedApi.ts';
import { ExtensionIdentifier } from '../../src/vs/platform/extensions/common/extensions.ts';

// Keep the WebKit globals and the workbench registries isolated from other tests.
function webkit(body) {
  const child = Bun.spawnSync([process.execPath, '-e', `
    import assert from 'node:assert/strict';
    globalThis.window = globalThis;
    globalThis.location = new URL('tauri://localhost/');
    globalThis.document = Object.assign(new EventTarget(), { hasFocus: () => true });
    globalThis.addEventListener = globalThis.removeEventListener = () => {};
    Object.defineProperty(navigator, 'userAgent', { value: 'AppleWebKit/605.1.15' });
    const { Event } = await import('./src/vs/base/common/event.ts');
    ${body}
    process.exit(0);
  `], { timeout: 10000 });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString() || 'WebKit fixture timed out');
}

test('desktop WebKit does not initiate a clipboard write on click or keydown', () => {
  webkit(`
    const { BrowserClipboardService } = await import('./src/vs/platform/clipboard/browser/clipboardService.ts');
    const listeners = [];
    const mainContainer = { addEventListener: name => listeners.push(name), removeEventListener() {} };
    const layout = { mainContainer, onDidAddContainer: Event.None };
    const service = new BrowserClipboardService(layout, {});
    assert.deepEqual(listeners, []);
    service.dispose();
    globalThis.location = new URL('https://example.org/');
    new BrowserClipboardService(layout, {}).dispose();
    assert.deepEqual(listeners, ['click', 'keydown']);
  `);
});

test('explicit desktop copies use native IPC, keep typed copies private and retain a fallback', () => {
  webkit(`
    const { BrowserClipboardService } = await import('./src/vs/platform/clipboard/browser/clipboardService.ts');
    const calls = [];
    globalThis.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
      calls.push([name, args?.text]);
      if (name === 'clipboard_read_text') return 'pasted';
    } };
    const service = new BrowserClipboardService({mainContainer: new EventTarget(), onDidAddContainer: Event.None},
      {trace() {}, debug() {}});
    service.fallbackWriteText = text => calls.push(['fallback', text]);
    await service.writeText('private', 'internal');
    assert.equal(await service.readText('internal'), 'private');
    await service.writeText('explicit');
    assert.equal(await service.readText(), 'pasted');
    globalThis.__TAURI_INTERNALS__.invoke = async () => { throw Error('offline'); };
    await service.writeText('offline');
    assert.deepEqual(calls, [['clipboard_write_text', 'explicit'], ['clipboard_read_text', undefined], ['fallback', 'offline']]);
    service.dispose();
  `);
});

test('packaged SideX enables the js-debug proposals and keeps other extensions restricted', () => {
  const html = readFileSync('index.html', 'utf8');
  const entry = html.match(/globalThis\._VSCODE_PRODUCT_JSON = (\{[\s\S]*?\n\s*\});/)[1];
  const product = new Function('return ' + entry)();
  const errors = [];
  const policy = new ExtensionsProposedApi({ error: message => errors.push(message), warn() {} }, { isBuilt: true }, product);
  const proposals = ['portsAttributes', 'workspaceTrust', 'tunnels', 'browser'];
  const debug = { identifier: new ExtensionIdentifier('ms-vscode.js-debug'), enabledApiProposals: [...proposals] };
  policy.updateEnabledApiProposals([debug]);
  expect(debug.enabledApiProposals).toEqual(proposals);
  expect(errors).toEqual([]);
  const other = { identifier: new ExtensionIdentifier('other.debug'), enabledApiProposals: ['browser'] };
  policy.updateEnabledApiProposals([other]);
  expect(other.enabledApiProposals).toEqual([]);
  expect(errors).toHaveLength(1);
});

test('desktop C++ tools retain the original manifest while unsupported optional APIs stay disabled', () => {
  const errors = [], warnings = [];
  const policy = new ExtensionsProposedApi({ error: m => errors.push(m), warn: m => warnings.push(m) },
    { isBuilt: true }, { applicationName: 'sidex', quality: 'stable' });
  const declared = ['terminalDataWriteEvent', 'chatParticipantAdditions'];
  const cpp = { identifier: new ExtensionIdentifier('ms-vscode.cpptools'), enabledApiProposals: [...declared] };
  policy.updateEnabledApiProposals([cpp]);
  expect(cpp.enabledApiProposals).toEqual([]);
  expect(cpp.originalEnabledApiProposals).toEqual(declared);
  expect(errors).toEqual([]);
  for (const name of declared) expect(warnings.join(' ')).toContain(name);
  const unknown = {identifier: cpp.identifier, enabledApiProposals: ['unknownProposal']};
  policy.updateEnabledApiProposals([unknown]);
  expect(unknown.enabledApiProposals).toEqual([]);
  expect(errors.join(' ')).toContain('unknownProposal');
});

test('native bootstrap passes the same probed Bun and scanned catalog to the JS worker', () => {
  const platform = readFileSync('src-tauri/src/commands/extension_platform.rs', 'utf8');
  const bootstrap = platform.slice(platform.indexOf('pub async fn extension_platform_bootstrap('), platform.indexOf('pub async fn extension_platform_status('));
  const host = readFileSync('src-tauri/src/commands/ext_host.rs', 'utf8');
  const spawn = host.slice(host.indexOf('fn spawn_host_process('), host.indexOf('fn build_manifest_summaries('));
  expect(bootstrap.match(/resolve_(?:extension|ts)_runtime\(&app\)/g)).toHaveLength(1);
  expect(bootstrap).toContain('supervisor.ensure_started(&app, runtime, &init_data_json, &search_paths)');
  expect(spawn).not.toMatch(/scan_extensions\(|resolve_extension_runtime\(|build_init_data\(/);
  expect(spawn).toContain('Command::new(&runtime.path)');
  expect(spawn).toContain('std::fs::write(&init_data_file, init_data_json)');
});

test('editor symbol command is available to extension menus and opens the @ picker', () => {
  webkit(`
    const { GotoSymbolQuickAccessProvider } = await import('./src/vs/workbench/contrib/codeEditor/browser/quickaccess/gotoSymbolQuickAccess.ts');
    const { CommandsRegistry } = await import('./src/vs/platform/commands/common/commands.ts');
    const { MenuRegistry } = await import('./src/vs/platform/actions/common/actions.ts');
    const { Extensions } = await import('./src/vs/platform/quickinput/common/quickAccess.ts');
    const { Registry } = await import('./src/vs/platform/registry/common/platform.ts');
    const id = 'workbench.action.gotoSymbol';
    assert.ok(MenuRegistry.getCommand(id));
    let prefix;
    await CommandsRegistry.getCommand(id).handler({get: () => ({quickAccess: {show: value => prefix = value}})});
    assert.equal(prefix, '@');
    assert.equal(Registry.as(Extensions.Quickaccess).getQuickAccessProvider('@:', {}).ctor, GotoSymbolQuickAccessProvider);
  `);
});

test('file@symbol filters document symbols, preserves ranges and respects cancellation', () => {
  webkit(`
    const { GotoSymbolQuickAccessProvider } = await import('./src/vs/workbench/contrib/codeEditor/browser/quickaccess/gotoSymbolQuickAccess.ts');
    const { DisposableStore } = await import('./src/vs/base/common/lifecycle.ts');
    const { CancellationToken } = await import('./src/vs/base/common/cancellation.ts');
    const { URI } = await import('./src/vs/base/common/uri.ts');
    const { Range } = await import('./src/vs/editor/common/core/range.ts');
    const range = new Range(9, 4, 9, 10);
    const model = { uri: URI.file('/demo.ts') };
    const symbols = ['restart', 'unrelated'].map(name => ({name, kind: 11, range, selectionRange: range, tags: []}));
    const provider = new GotoSymbolQuickAccessProvider({onDidActiveEditorChange: Event.None},
      {documentSymbolProvider: {has: () => true}}, {getOrCreate: async () => ({asListOfDocumentSymbols: () => symbols})});
    const store = new DisposableStore();
    const picks = await provider.getSymbolPicks(model, 'rest', {extraContainerLabel: 'demo.ts'}, store, CancellationToken.None);
    const items = picks.filter(p => p.type !== 'separator');
    assert.equal(items.length, 1);
    assert.match(items[0].label, /restart/);
    assert.equal(items[0].range.selection.startLineNumber, 9);
    assert.equal(items[0].description, 'demo.ts');
    assert.deepEqual(await provider.getSymbolPicks(model, '', {}, store, CancellationToken.Cancelled), []);
    store.dispose();
  `);
});

test('SideX reports unsupported Python integrations without granting proposals or masking unrelated requests', () => {
  const errors = [], warnings = [];
  const policy = new ExtensionsProposedApi({ error: m => errors.push(m), warn: m => warnings.push(m) },
    { isBuilt: true }, { applicationName: 'sidex', quality: 'stable' });
  for (const [id, proposals] of Object.entries({
    'ms-python.debugpy': ['portsAttributes', 'debugVisualization', 'contribViewsWelcome'],
    'ms-python.python': ['contribEditorContentMenu', 'quickPickSortByLabel', 'testObserver', 'quickPickItemTooltip',
      'terminalDataWriteEvent', 'terminalExecuteCommandEvent', 'codeActionAI', 'notebookReplDocument', 'notebookVariableProvider'],
    'ms-python.vscode-pylance': ['portsAttributes', 'codeActionAI'],
    'ms-python.vscode-python-envs': ['terminalShellEnv', 'terminalDataWriteEvent', 'taskExecutionTerminal']
  })) {
    const extension = { identifier: new ExtensionIdentifier(id), enabledApiProposals: [...proposals] };
    policy.updateEnabledApiProposals([extension]);
    expect(extension.enabledApiProposals).toEqual([]);
    expect(extension.originalEnabledApiProposals).toEqual(proposals);
    for (const name of proposals) expect(warnings.at(-1)).toContain(name);
  }
  expect(errors).toEqual([]);
  const extra = { identifier: new ExtensionIdentifier('ms-python.debugpy'), enabledApiProposals: ['browser', 'portsAttributes'] };
  policy.updateEnabledApiProposals([extra]);
  expect(extra.enabledApiProposals).toEqual([]);
  expect(errors.join(' ')).toContain('browser');
});
