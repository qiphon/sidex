import assert from 'node:assert/strict';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function check(run) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      const host = require('./src-tauri/extension-host/host.cjs');
      const v = require('vscode');
      const rpc = host._workbench;
      try { await host._activationContext.run({id:'fixture.a'}, () => (${run})(v, rpc, host));
      } catch (error) { console.error(error.stack); process.exit(1); }
      console.log("fixture completed");
      process.exit(0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 8000 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
    assert.match(child.stdout.toString(), /fixture completed/, child.stderr.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

apiCase(['TreeDragAndDropController.handleDrag', 'TreeDragAndDropController.handleDrop',
 'TreeItem.iconPath', 'TreeItem.accessibilityInformation', 'AccessibilityInformation.label', 'AccessibilityInformation.role', 'DataTransferItem.asFile',
 'DataTransferFile.name', 'DataTransferFile.uri', 'DataTransferFile.data'],
'Tree drag and drop preserves same-MIME files, fetches bytes lazily and releases private handles', () => check(async (v, rpc, host) => {
  const { transformSync } = await import('esbuild');
  const { VSDataTransfer, createFileDataTransferItem, createStringDataTransferItem } = await import('./src/vs/base/common/dataTransfer.ts');
  const { decodeBase64 } = await import('./src/vs/base/common/buffer.ts');
  const { URI } = await import('./src/vs/base/common/uri.ts');
  const { registerTransferFile, resolveTransferFile } = await import('./src/vs/workbench/contrib/extensions/browser/desktopTransferProviders.ts');
  const src = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
  const methods = src.slice(src.indexOf('private _onRegisterTreeDataProvider('), src.indexOf('private _onTreeViewUpdate('));
  const code = transformSync('class Bridge {' + methods + '}', { loader: 'ts' }).code;
  const ui = new Function('VSDataTransfer', 'createStringDataTransferItem', 'createFileDataTransferItem', 'generateUuid',
    'registerTransferFile', 'decodeBase64', 'URI', code + 'return new Bridge()')
    (VSDataTransfer, createStringDataTransferItem, createFileDataTransferItem, () => crypto.randomUUID(), registerTransferFile, decodeBase64, URI);
  const tree = {}, ids = [];
  let options, payload, readers = 0, files, message;
  host.on('event', e => { if (e.viewId === 'bin') options = e; });
  host._requestWorkbench = async (type, params) => {
    assert.equal(type, 'resolveTransferFile');
    ids.push(params.id);
    return resolveTransferFile(params.id);
  };
  Object.assign(ui, {
    _treeDataProviders: new Map(), _getOrCreateTreeView: () => tree, _nextId: () => 1, _send() {},
    async _request(type, params) {
      payload = JSON.stringify(params);
      const response = await host.handleMessage({ type, params: JSON.parse(payload) });
      if (response.error) throw Error(response.error);
      return JSON.parse(JSON.stringify(response.result ?? null));
    }
  });
  const item = new v.TreeItem('文件');
  item.accessibilityInformation = { label: 'attachment', role: 'treeitem' };
  item.iconPath = { light: v.Uri.file('/a.svg'), dark: v.Uri.file('/b.svg') };
  const view = v.window.createTreeView('bin', {
    treeDataProvider: { getChildren: () => [item], getTreeItem: n => n },
    dragAndDropController: {
      dragMimeTypes: ['image/png', 'application/x-sidex'], dropMimeTypes: ['files', 'application/x-sidex'],
      async handleDrag(nodes, data) {
        assert.equal(nodes[0], item);
        data.set('application/x-sidex', new v.DataTransferItem('safe'));
        const binary = new v.DataTransferItem('');
        binary.asFile = () => ({ name: 'out.png', uri: v.Uri.file('/out.png'), data: async () => Uint8Array.of(0, 255, 1) });
        data.set('image/png', binary);
      },
      async handleDrop(target, data) {
        assert.equal(target, item);
        message = await data.get('application/x-sidex').asString();
        files = [...data].filter(([mime]) => mime === 'image/png').map(([, value]) => value.asFile());
        assert.equal(readers, 0);
        assert.deepEqual(files.map(f => f.name), ['a.png', 'b.png']);
        assert.equal(files[0].uri.fsPath, '/drop/a.png');
        assert.equal(files[1].uri, undefined);
        assert.deepEqual(await files[0].data(), Uint8Array.of(0, 1, 255));
        assert.deepEqual(await files[0].data(), Uint8Array.of(0, 1, 255));
      }
    }
  });
  ui._onRegisterTreeDataProvider('bin', false, options);
  const [node] = await tree.dataProvider.getChildren();
  assert.deepEqual(node.accessibilityInformation, item.accessibilityInformation);
  assert.equal(node.icon.path, '/a.svg');
  assert.equal(node.iconDark.path, '/b.svg');
  const token = new v.CancellationTokenSource().token;
  const dnd = tree.dragAndDropController;
  const drag = await dnd.handleDrag([node.handle], 'drag', token);
  const binary = drag.get('image/png').asFile();
  assert.equal(binary.uri.path, '/out.png');
  assert.deepEqual(await binary.data(), Uint8Array.of(0, 255, 1));
  const data = new VSDataTransfer();
  data.append('application/x-sidex', drag.get('application/x-sidex'));
  data.append('text/private', createStringDataTransferItem('secret'));
  data.append('image/png', createFileDataTransferItem('a.png', URI.file('/drop/a.png'), async () => {
    readers++;
    return Uint8Array.of(0, 1, 255);
  }));
  data.append('image/png', createFileDataTransferItem('b.png', undefined, async () => { throw Error('unused'); }));
  await dnd.handleDrop(data, node, token);
  assert.equal(readers, 1);
  assert.equal(ids.length, 1);
  assert.equal(message, 'safe');
  assert.doesNotMatch(payload, /secret/);
  assert.equal(await resolveTransferFile(ids[0]), undefined);
  await assert.rejects(files[1].data(), /no longer available/);
  view.dispose();
}));

apiCase(['AuthenticationProvider.onDidChangeSessions', 'authentication.onDidChangeSessions',
 'AuthenticationSessionsChangeEvent.provider', 'AuthenticationProviderInformation.id', 'AuthenticationProviderInformation.label',
 'AuthenticationSession.id', 'AuthenticationSession.accessToken', 'AuthenticationSession.idToken', 'AuthenticationSession.scopes',
 'AuthenticationSessionAccountInformation.id', 'AuthenticationSessionAccountInformation.label',
 'AuthenticationProviderOptions.supportsMultipleAccounts', 'AuthenticationProviderAuthenticationSessionsChangeEvent.added',
 'AuthenticationProviderAuthenticationSessionsChangeEvent.removed', 'AuthenticationProviderAuthenticationSessionsChangeEvent.changed',
 'AuthenticationGetSessionOptions.clearSessionPreference', 'AuthenticationGetSessionOptions.createIfNone', 'AuthenticationGetSessionOptions.forceNewSession',
 'AuthenticationGetSessionOptions.silent', 'AuthenticationGetSessionPresentationOptions.detail', 'AuthenticationWwwAuthenticateRequest.wwwAuthenticate'],
'Account choices stay scoped to the caller, challenge and event payloads never enter broadcast messages', () => check(async (v, rpc, host) => {
  const events = [], signals = [], changed = new v.EventEmitter();
  const session = id => ({ id, accessToken: 'token-private-' + id, idToken: 'jwt-private-' + id, scopes: ['read'], account: { id, label: id.toUpperCase() } });
  const [a, b, c] = ['a', 'b', 'c'].map(session);
  host.on('event', event => {
    events.push(event);
    if (event.kind === 'authRequest') rpc.handle({ op: 'modelResponse', id: event.id, value: true });
  });
  const auth = v.authentication;
  const reg = auth.registerAuthenticationProvider('acct', 'Account', {
    getSessions: () => [a, b], createSession: () => c, onDidChangeSessions: changed.event
  }, { supportsMultipleAccounts: true });
  const { key, multiple } = rpc.snapshot().find(s => s.kind === 'auth');
  assert.equal(multiple, true);
  const listener = auth.onDidChangeSessions(e => signals.push(e.provider));
  const get = opts => auth.getSession('acct', ['read'], opts);
  assert.equal((await get({ account: b.account })).id, 'b');
  assert.equal((await get({ silent: true })).id, 'b');
  assert.equal((await get({ clearSessionPreference: true })).id, 'a');
  const renewed = await get({ forceNewSession: true });
  assert.deepEqual([renewed.id, renewed.account.id, renewed.account.label, renewed.accessToken, renewed.idToken, renewed.scopes],
    ['c', 'c', 'C', 'token-private-c', 'jwt-private-c', ['read']]);
  await host._activationContext.run({ id: 'consumer' }, async () => {
    assert.equal(await get({ silent: true }), undefined);
    const challenge = { wwwAuthenticate: 'Bearer realm="private-header"', fallbackScopes: ['read'] };
    assert.equal((await auth.getSession('acct', challenge, { createIfNone: { detail: 'Access account' } })).id, 'a');
    assert.equal(events.find(e => e.kind === 'authRequest').detail, 'Access account');
    await assert.rejects(auth.getSession('acct', { ...challenge, wwwAuthenticate: 2 }), /challenge/i);
  });
  const delta = { added: [c], removed: [b], changed: [a] };
  changed.fire(delta);
  assert.deepEqual(signals, [{ id: 'acct', label: 'Account' }]);
  const event = events.find(e => e.kind === 'sessionsChanged');
  assert.deepEqual(await rpc.handle({ key, op: 'sessionChanges', handle: event.handle }), delta);
  assert.doesNotMatch(JSON.stringify(events), /private-header|token-private|jwt-private/);
  listener.dispose();
  reg.dispose();
  changed.fire(delta);
  assert.equal(signals.length, 1);
  assert.equal(events.filter(e => e.kind === 'sessionsChanged').length, 1);
  await assert.rejects(rpc.handle({ key, op: 'sessionChanges', handle: event.handle }), /disconnected/);
}));

apiCase(['LanguageModelChat.name', 'LanguageModelChat.family', 'LanguageModelChat.version', 'LanguageModelChat.maxInputTokens',
 'LanguageModelChatSelector.vendor', 'LanguageModelChatSelector.family', 'LanguageModelChatSelector.version', 'LanguageModelChatSelector.id',
 'LanguageModelChatRequestOptions.justification', 'LanguageModelChatRequestOptions.modelOptions', 'LanguageModelChatRequestOptions.tools',
 'LanguageModelChatRequestOptions.toolMode', 'ProvideLanguageModelChatResponseOptions.modelOptions',
 'ProvideLanguageModelChatResponseOptions.tools', 'ProvideLanguageModelChatResponseOptions.toolMode',
 'LanguageModelChatInformation.id', 'LanguageModelChatInformation.name', 'LanguageModelChatInformation.family',
 'LanguageModelChatInformation.tooltip', 'LanguageModelChatInformation.detail', 'LanguageModelChatInformation.version',
 'LanguageModelChatInformation.maxInputTokens', 'LanguageModelChatInformation.maxOutputTokens', 'LanguageModelChatInformation.capabilities',
 'LanguageModelChatCapabilities.imageInput', 'LanguageModelChatCapabilities.toolCalling', 'LanguageModelChatRequestMessage.role',
 'LanguageModelChatRequestMessage.content', 'LanguageModelChatRequestMessage.name', 'LanguageModelChatProvider.onDidChangeLanguageModelChatInformation',
 'PrepareLanguageModelChatModelOptions.silent', 'LanguageModelChatTool.name', 'LanguageModelChatTool.description', 'LanguageModelChatTool.inputSchema'],
'Model metadata selectors, provider invalidation and call controls preserve typed messages and keep consent out of provider options', () => check(async (v, rpc, host) => {
  const info = { id: 'one', name: 'Original', family: 'tiny', version: 'v1', maxInputTokens: 2100, maxOutputTokens: 70,
    capabilities: { imageInput: true, toolCalling: 3 }, tooltip: 'Local model', detail: 'Test provider' };
  const changed = new v.EventEmitter();
  let notifications = 0, approval, observed;
  host.on('event', e => {
    if (e.kind === 'toolRequest') {
      approval = e.detail;
      rpc.handle({ op: 'modelResponse', id: e.id, value: true });
    }
  });
  const reg = v.lm.registerLanguageModelChatProvider('vendor', {
    onDidChangeLanguageModelChatInformation: changed.event,
    provideLanguageModelChatInformation(opts) { assert.equal(opts.silent, true); return [info]; },
    provideLanguageModelChatResponse(meta, messages, opts, progress) {
      observed = structuredClone({ meta, messages, opts });
      progress.report(new v.LanguageModelTextPart('done'));
    }
  });
  v.lm.onDidChangeChatModels(() => notifications++);
  const selector = { vendor: 'vendor', id: 'one', family: 'tiny', version: 'v1' };
  for (const key of ['id', 'family', 'version']) assert.deepEqual(await v.lm.selectChatModels({ ...selector, [key]: 'other' }), []);
  const [model] = await v.lm.selectChatModels(selector);
  assert.deepEqual([model.vendor, model.id, model.name, model.family, model.version, model.maxInputTokens], ['vendor', 'one', 'Original', 'tiny', 'v1', 2100]);
  await host._activationContext.run({ id: 'other' }, async () => {
    const options = { tools: [{ name: 'organize', description: 'Doc', inputSchema: { type: 'object' } }],
      toolMode: v.LanguageModelChatToolMode.Required, modelOptions: { limit: 3 } };
    const response = await model.sendRequest([v.LanguageModelChatMessage.User('question', 'User 1')], { ...options, justification: 'Sort docs' });
    assert.deepEqual(await Array.fromAsync(response.text), ['done']);
    assert.deepEqual(observed.meta, info);
    assert.deepEqual(observed.messages, [{ role: v.LanguageModelChatMessageRole.User, name: 'User 1', content: [{ value: 'question' }] }]);
    assert.deepEqual(observed.opts, options);
    assert.match(approval, /Sort docs/);
  });
  const before = notifications;
  info.name = 'Replacement';
  changed.fire();
  assert.equal(notifications, before + 1);
  assert.equal((await v.lm.selectChatModels(selector))[0].name, 'Replacement');
  reg.dispose();
  const after = notifications;
  changed.fire();
  assert.equal(notifications, after);
}));

apiCase(['McpServerDefinitionProvider.onDidChangeMcpServerDefinitions', 'lm.registerMcpServerDefinitionProvider'],
'MCP invalidation revokes stale handles, refreshes visible entries and unsubscribes on disposal', () => check(async (v, rpc, host) => {
  const changed = new v.EventEmitter(), events = [];
  let label = 'Before';
  host.on('event', e => { if (e.kind === 'mcp') events.push(e); });
  const reg = v.lm.registerMcpServerDefinitionProvider('fixture', {
    onDidChangeMcpServerDefinitions: changed.event,
    provideMcpServerDefinitions: () => [new v.McpStdioServerDefinition(label, 'local')]
  });
  const { key } = rpc.snapshot().find(e => e.kind === 'mcp');
  const list = () => rpc.handle({ key, op: 'mcp' });
  const [{ handle }] = await list();
  const before = events.length;
  label = 'After';
  changed.fire();
  await Promise.resolve();
  assert.equal(events.length, before + 1);
  await assert.rejects(rpc.handle({ key, op: 'mcpResolve', handle }));
  assert.equal((await list())[0].label, label);
  reg.dispose();
  changed.fire();
  await Promise.resolve();
  assert.equal(events.length, before + 1);
}));

apiCase(['chat.createChatParticipant', 'ChatParticipant.iconPath', 'ChatResponseStream.markdown', 'ChatResponseStream.filetree',
 'ChatResponseStream.anchor', 'ChatErrorDetails.message', 'ChatErrorDetails.responseIsFiltered', 'ChatResult.errorDetails',
 'ChatFollowup.label', 'ChatFollowup.participant', 'ChatFollowup.command', 'ChatPromptReference.id', 'ChatPromptReference.range',
 'ChatPromptReference.modelDescription', 'ChatPromptReference.value', 'ChatRequest.toolInvocationToken',
 'ChatResponseMarkdownPart.value', 'ChatResponseFileTree.name', 'ChatResponseFileTree.children', 'ChatResponseFileTreePart.value',
 'ChatResponseFileTreePart.baseUri', 'ChatResponseAnchorPart.value', 'ChatResponseAnchorPart.title', 'ChatResponseProgressPart.value',
 'ChatResponseReferencePart.value', 'ChatResponseReferencePart.iconPath', 'ChatResponseCommandButtonPart.value',
 'ChatLanguageModelToolReference.name', 'ChatLanguageModelToolReference.range'],
'Participant rich parts, active file and registered tool references preserve order, isolate peers and hide filtered responses', () => check(async (v, rpc, host) => {
  const events = [];
  host.on('event', e => {
    if (e.kind === 'modelRequest') rpc.handle({ op: 'modelResponse', id: e.id, value: [{ id: 'm', provider: 'p' }] });
    if (e.kind === 'chatProgress') events.push(e.message);
  });
  v.lm.registerTool('check', {});
  v.chat.createChatParticipant('second', () => {});
  host._activationContext.run({ id: 'other' }, () => v.chat.createChatParticipant('outsider', () => {}));
  const helper = v.chat.createChatParticipant('helper', (request, context, stream) => {
    assert.ok(request.toolInvocationToken);
    if (request.prompt === 'filtered') {
      assert.equal(context.history[0].references[0].value.fsPath, '/doc/active.ts');
      assert.equal(context.history[0].toolReferences[0].name, 'check');
      stream.markdown('private');
      stream.button({ command: 'private', title: 'secret' });
      return { errorDetails: { responseIsFiltered: true, message: 'hidden' } };
    }
    assert.deepEqual(request.references.map(r => [r.id, r.range, r.modelDescription, r.value.fsPath]),
      [['file', [18, 23], 'active.ts', '/doc/active.ts'], ['file', [0, 5], 'active.ts', '/doc/active.ts']]);
    assert.deepEqual(request.toolReferences, [{ name: 'check', range: [6, 17] }]);
    stream.progress('Working');
    const md = new v.MarkdownString('**bold**');
    md.isTrusted = true;
    stream.markdown(md);
    stream.anchor(new v.Location(v.Uri.file('/doc/a.ts'), new v.Range(2, 3, 2, 8)), 'Go');
    stream.filetree([{ name: 'folder', children: [{ name: 'x.ts', internal: 'private' }] }], v.Uri.file('/doc'));
    stream.reference(v.Uri.file('/doc/y.ts'), new v.ThemeIcon('book'));
    stream.button({ command: 'internal', title: 'Execute', arguments: ['private'] });
  });
  helper.iconPath = new v.ThemeIcon('lightbulb');
  helper.followupProvider = { provideFollowups() { return [
    { prompt: 'do it', participant: 'second', command: 'apply', label: 'Apply' },
    { prompt: 'private', participant: 'outsider' }
  ]; } };
  const parts = await rpc.handle({ op: 'chatParticipants' });
  const { key, icon } = parts.find(p => p.id === 'helper');
  assert.equal(icon, 'lightbulb');
  const ask = prompt => rpc.handle({ key, session: 's', op: 'chatAsk', prompt, model: 'm', activeFile: 'file:///doc/active.ts' });
  const answer = JSON.parse(JSON.stringify(await ask('#file #tool:check #file #tool:unregistered')));
  assert.deepEqual(events, ['Working']);
  assert.deepEqual(answer.parts, [
    { kind: 'markdown', value: '**bold**' },
    { kind: 'anchor', uri: 'file:///doc/a.ts', title: 'Go', selection: { startLineNumber: 3, startColumn: 4, endLineNumber: 3, endColumn: 9 } },
    { kind: 'tree', baseUri: 'file:///doc', items: [{ name: 'folder', children: [{ name: 'x.ts' }] }] },
    { kind: 'reference', uri: 'file:///doc/y.ts', icon: 'book' },
    { kind: 'button', handle: answer.actions[0].handle, title: 'Execute' }
  ]);
  assert.deepEqual(answer.followups, [{ prompt: 'do it', label: 'Apply', command: 'apply', participant: 'second' }]);
  assert.doesNotMatch(JSON.stringify(answer), /private|internal|isTrusted/);
  const filtered = await ask('filtered');
  assert.deepEqual(filtered.parts, []);
  assert.deepEqual(filtered.actions, []);
  assert.equal(filtered.error, 'hidden');
  assert.doesNotMatch(JSON.stringify(filtered), /private|secret/);
}));

apiCase(['ChatResponseStream.markdown', 'ChatResponseStream.filetree', 'ChatResponseStream.anchor', 'chat.createChatParticipant'],
'The SideX chat participant surface renders safe markdown, expandable file links and locations, and closes its request on disposal', async () => {
  const { transformSync } = await import('esbuild');
  const { URI } = await import('../../src/vs/base/common/uri.ts');
  const { DisposableStore, toDisposable } = await import('../../src/vs/base/common/lifecycle.ts');
  const src = await Bun.file('src/vs/workbench/contrib/sidexChat/browser/participantChat.ts').text();
  const code = transformSync(src.replace(/^import .*$/gm, '').replace(/^export /gm, ''), { loader: 'ts' }).code;
  const doc = { createElement: tag => new Node(tag) };
  class Node {
    ownerDocument = doc; children = []; classList = { add() {}, remove() {} };
    constructor(tag) { this.tag = tag; }
    appendChild(child) { this.children.push(child); return child; }
    append(...nodes) { this.children.push(...nodes); }
    setAttribute(key, value) { this[key] = value; }
    addEventListener(name, fn) { this['on' + name] = fn; }
    focus() {}
    remove() { this.removed = true; }
    all() { return [this, ...this.children.flatMap(c => c.all())]; }
  }
  const calls = [], opened = [];
  let closed = 0, disposed = 0;
  const render = (md, options) => {
    assert.equal(!!md.isTrusted, false);
    assert.equal(options.sanitizerConfig.remoteImageIsAllowed(), false);
    calls.push(md.value);
    options.actionHandler('command:evil');
    options.actionHandler('https://example.org/');
    return { element: new Node('article'), dispose() { disposed++; } };
  };
  const mount = new Function('URI','renderMarkdown','DisposableStore','toDisposable', code + 'return mountParticipantChat;')
    (URI, render, DisposableStore, toDisposable);
  const parent = new Node('main');
  const panel = mount(parent, {
    name: 'fixture', model: 'test', close() { closed++; },
    ask: async text => ({ parts: [
      { kind: 'markdown', value: '**' + text + '**' },
      { kind: 'anchor', title: 'jump', uri: 'file:///doc/source.ts', selection: { startLineNumber: 3, startColumn: 1 } },
      { kind: 'anchor', title: 'bad', uri: 'javascript:alert(1)' },
      { kind: 'tree', baseUri: 'file:///doc', items: [{ name: 'src', children: [{ name: 'unit.vue' }, { name: '../escape' }] }] }
    ], followups: [] }),
    open: (uri, selection) => opened.push([uri.toString(), selection?.startLineNumber])
  }, () => {});
  const form = parent.all().find(el => el.tag === 'form');
  parent.all().find(el => el.tag === 'textarea').value = 'example';
  await form.onsubmit({ preventDefault() {} });
  await Bun.sleep(1);
  assert.deepEqual(calls, ['**example**']);
  assert.equal(parent.all().find(el => el.tag === 'summary').textContent, 'src');
  for (const name of ['unit.vue', 'jump', 'bad', '../escape']) {
    const item = parent.all().find(el => el.textContent === name);
    if (['unit.vue', 'jump'].includes(name)) assert.ok(item?.onclick);
    await item?.onclick?.();
  }
  assert.deepEqual(opened, [['https://example.org/', undefined], ['file:///doc/src/unit.vue', undefined], ['file:///doc/source.ts', 3]]);
  panel.dispose(); panel.dispose();
  assert.equal(closed, 1);
  assert.equal(disposed, 1);
});

apiCase(['chat.createChatParticipant', 'ChatFollowup.participant', 'ChatFollowup.command', 'ChatRequest.references', 'ChatRequest.toolReferences'],
'The participant command opens the floating session and routes followups only to peers from the same extension', async () => {
  const { transformSync } = await import('esbuild');
  const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/workbenchProviders.ts').text();
  const methods = source.slice(source.indexOf('private async askParticipant()'), source.indexOf('private async modelRequest('));
  const code = transformSync('class Bridge {' + methods + '}', { loader: 'ts' }).code;
  const services = {
    quick: { pick: async xs => xs[0] }, dialog: {}, chat: { availableModels: [{ name: 'Demo', provider: 'Vendor', id: 'vendor/demo' }] }
  };
  let session, opens = 0;
  const calls = [], opened = [];
  const floating = { showParticipant(s) { opens++; session = s; return { dispose() {} }; } };
  const bridge = new Function('IQuickInputService', 'ISidexChatService', 'IDialogService', 'IProgressService', 'IOpenerService',
    'generateUuid', 'getWorkbenchContribution', 'SIDEX_FLOATING_CHAT_ID', code + 'return new Bridge()')
    ('quick', 'chat', 'dialog', 'progress', 'opener', () => crypto.randomUUID(), () => floating, 'sidex.floatingChat');
  Object.assign(bridge, {
    instantiation: { invokeFunction: fn => fn({ get: key => services[key] }) },
    editorService: { activeEditor: { resource: { scheme: 'file', toString: () => 'file:///active' } }, openEditor: value => opened.push(value) },
    chatProgress: new Map(), participantPanel: {},
    request: async params => {
      calls.push(params);
      if (params.op === 'chatParticipants') return [
        { id: 'first', owner: 'a', key: 'a1' }, { id: 'peer', owner: 'a', key: 'a2' }, { id: 'other', owner: 'b', key: 'b1' }
      ];
      if (params.op === 'chatAsk') bridge.chatProgress.get(params.session)?.('seen');
      return { parts: [], actions: [], followups: [] };
    }
  });
  await bridge.askParticipant();
  assert.equal(opens, 1);
  const progress = [];
  await session.ask('/test hello', msg => progress.push(msg));
  assert.deepEqual([calls.at(-1).command, calls.at(-1).prompt, calls.at(-1).key, calls.at(-1).activeFile], ['test','hello','a1',undefined]);
  await session.ask('see #file', msg => progress.push(msg), { participant: 'peer', command: 'fix' });
  assert.deepEqual([calls.at(-1).command, calls.at(-1).prompt, calls.at(-1).key, calls.at(-1).activeFile], ['fix', 'see #file', 'a2', 'file:///active']);
  await assert.rejects(session.ask('no', () => {}, { participant: 'other' }));
  assert.equal(calls.some(c => c.key === 'b1'), false);
  assert.deepEqual(progress, ['seen', 'seen']);
  assert.equal(bridge.chatProgress.size, 0);
  await session.open({ scheme: 'file' }, { startLineNumber: 3, startColumn: 1 });
  assert.equal(opened[0].options.selection.startLineNumber, 3);
  await session.feedback(true);
  assert.equal(calls.at(-1).key, 'a2');
  session.close();
  assert.deepEqual(calls.filter(c => c.op === 'chatClose').map(c => c.key).sort(), ['a1', 'a2']);
});
