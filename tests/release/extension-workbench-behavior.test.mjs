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
    assert.match(child.stdout.toString(), /fixture completed/);
  } finally { cleanupBunVscodeShim(shim.root); }
}

apiCase(['notebooks.createNotebookController', 'NotebookController.updateNotebookAffinity',
  'NotebookControllerAffinity.Preferred', 'NotebookControllerAffinity.Default', 'NotebookController.dispose'],
'Notebook affinity prefers a controller only for the requested notebook and can be reset', () => check(async (v, rpc) => {
  const doc = { uri: v.Uri.parse('file:///a.ipynb'), notebookType: 'jupyter-notebook' };
  const make = id => v.notebooks.createNotebookController(id, doc.notebookType, id);
  const a = make('A'), b = make('B');
  const list = async uri => (await rpc.handle({ op: 'kernels', uri })).map(k => [k.id, !!k.preferred]);
  const uri = doc.uri.toString();
  const normal = [['A', false], ['B', false]];
  b.updateNotebookAffinity(doc, v.NotebookControllerAffinity.Preferred);
  assert.deepEqual(await list(uri), [['B', true], ['A', false]]);
  assert.deepEqual(await list('file:///b.ipynb'), normal);
  b.updateNotebookAffinity(doc, v.NotebookControllerAffinity.Default);
  assert.deepEqual(await list(uri), normal);
  b.dispose();
  assert.deepEqual(await list(uri), [['A', false]]);
  a.dispose();
}));

apiCase(['notebooks.createNotebookController', 'NotebookController.id'],
'Controller ids are unique per extension and can be reused after disposal', () => check(async (v, rpc, host) => {
  const make = () => v.notebooks.createNotebookController('unique', 'jupyter-notebook', 'label');
  const a = make();
  assert.throws(make, /already|duplicate/i);
  const b = host._activationContext.run({ id: 'fixture.b' }, make);
  a.dispose();
  assert.equal(make().id, b.id);
  assert.equal(rpc.snapshot().filter(r => r.kind === 'kernel').length, 2);
}));

apiCase(['workspace.registerTimelineProvider', 'TimelineProvider.provideTimeline', 'TimelineItem.constructor',
  'TimelineItem.timestamp', 'TimelineItem.label', 'TimelineTriggerKind.Invoke', 'Timeline.cursor'],
'Timeline providers handle stable and legacy registration, cursor paging, invalidation and disposal', () => check(async (v, rpc) => {
  const uri = 'file:///audit.ts';
  for (const legacy of [true, false]) {
    const changed = new v.EventEmitter();
    const provider = {
      id: 'fixture', label: 'Timeline',
      [legacy ? 'onDidChange' : 'onDidChangeTimeline']: changed.event,
      provideTimeline(resource, options, token) {
        assert.equal(resource.toString(), uri);
        assert.equal(options.triggerKind, v.TimelineTriggerKind.Invoke);
        assert.equal(token.isCancellationRequested, false);
        const row = new v.TimelineItem(options.cursor || 'item', 123);
        row.command = { title: 'open', command: 'fixture.open' };
        return { items: [row], ...(legacy ? { paging: { cursor: 'next' } } : { cursor: 'next' }) };
      }
    };
    const registration = legacy ? v.workspace.registerTimelineProvider('file', provider)
      : v.workspace.registerTimelineProvider('fixture', 'Timeline', 'file', provider);
    const { key } = rpc.snapshot().find(s => s.id === 'fixture');
    const params = { op: 'timeline', key, uri };
    const page = await rpc.handle(params);
    assert.equal(page.cursor, 'next');
    assert.equal(page.items[0].timestamp, 123);
    assert.equal((await rpc.handle({ ...params, cursor: page.cursor })).items[0].label, 'next');
    await assert.rejects(rpc.handle({ ...params, uri: 'git:/invalid' }), /scheme/);
    changed.fire();
    await assert.rejects(rpc.handle({ key, op: 'timelineOpen', handle: page.items[0].handle }), /changed/);
    registration.dispose();
    await assert.rejects(rpc.handle(params));
  }
}));

apiCase(['authentication.getSession', 'authentication.getSession#2', 'authentication.getSession#3'],
'Authentication rejects contradictory options before contacting providers', () => check(async v => {
  for (const options of [{ forceNewSession: true, createIfNone: true }, { silent: true, createIfNone: {} }, { silent: true, forceNewSession: true }]) {
    await assert.rejects(v.authentication.getSession('test', [], options), /silent|forceNewSession/);
  }
}));

apiCase(['authentication.getAccounts', 'authentication.registerAuthenticationProvider', 'authentication.onDidChangeSessions',
  'authentication.getSession', 'authentication.getSession#2', 'authentication.getSession#3',
  'AuthenticationProvider.getSessions', 'AuthenticationProvider.createSession', 'AuthenticationSession.account'],
'Authentication deduplicates accounts, respects silent selection, forces renewal and discards stale replies', () => check(async v => {
  const auth = v.authentication;
  const emitter = new v.EventEmitter();
  const a = { id: 'a', label: 'Alice' }, b = { id: 'b', label: 'Bob' };
  const session = (id, account) => ({ id, account, accessToken: 'fixture', scopes: ['read'] });
  let creates = 0, changed = [];
  const provider = {
    onDidChangeSessions: emitter.event,
    async getSessions(scopes, options) {
      assert.ok(options);
      return [session('1', a), session('2', a), session('3', b)];
    },
    async createSession(scopes, options) { creates++; return session('4', options.account); }
  };
  const sub = auth.onDidChangeSessions(e => changed.push(e.provider.id));
  const reg = auth.registerAuthenticationProvider('test', 'Test', provider, { supportsMultipleAccounts: true });
  emitter.fire({});
  assert.deepEqual(await auth.getAccounts('test'), [a, b]);
  const get = opts => auth.getSession('test', ['read'], opts);
  assert.equal((await get({ silent: true, account: b })).id, '3');
  assert.equal((await get({ createIfNone: true, account: a })).id, '1');
  assert.equal(creates, 0);
  assert.equal((await get({ forceNewSession: true, account: b })).id, '4');
  assert.equal(creates, 1);
  provider.getSessions = async () => { reg.dispose(); return [session('5', a)]; };
  assert.equal(await get({ silent: true }), undefined);
  emitter.fire({});
  assert.deepEqual(changed, ['test']);
  sub.dispose();
}));

apiCase(['scm.createSourceControl', 'SourceControl.createResourceGroup', 'SourceControl.count', 'SourceControl.inputBox',
  'SourceControlInputBox.value', 'SourceControlResourceGroup.resourceStates', 'SourceControlResourceGroup.dispose',
  'comments.createCommentController', 'CommentController.createCommentThread', 'CommentThread.comments', 'CommentThread.dispose'],
'SCM and comments propagate resource, input and markdown updates and clean up on unload', () => check(async (v, rpc) => {
  const uri = v.Uri.parse('file:///src/test.ts');
  const scm = v.scm.createSourceControl('repo', 'Repo');
  const group = scm.createResourceGroup('changes', 'Changes');
  group.resourceStates = [{ resourceUri: uri }];
  scm.count = 1;
  scm.inputBox.value = 'message';
  const ctrl = v.comments.createCommentController('review', 'Review');
  const t = ctrl.createCommentThread(uri, new v.Range(0, 0, 0, 4), []);
  t.comments = [{ author: { name: 'Reviewer' }, body: new v.MarkdownString('**review**') }];
  const state = kind => rpc.snapshot().find(s => s.kind === kind);
  assert.equal(state('scm').count, 1);
  assert.equal(state('scm').input.value, 'message');
  assert.equal(state('scm').groups[0].items[0].uri, uri.toString());
  assert.deepEqual(state('comments').threads[0].comments, [{ text: '**review**', author: 'Reviewer' }]);
  group.dispose();
  t.dispose();
  assert.deepEqual(state('scm').groups, []);
  assert.deepEqual(state('comments').threads, []);
  rpc.disposeOwner('fixture.a');
  assert.equal(state('scm'), undefined);
  assert.equal(state('comments'), undefined);
}));

apiCase(['chat.createChatParticipant', 'ChatParticipant.id', 'ChatParticipant.requestHandler', 'ChatParticipant.followupProvider',
  'ChatParticipant.onDidReceiveFeedback', 'ChatParticipant.dispose', 'ChatContext.history', 'ChatRequest.prompt', 'ChatRequest.model',
  'ChatRequest.references', 'ChatRequest.toolReferences', 'ChatRequest.command', 'ChatResponseStream.markdown', 'ChatResponseStream.anchor',
  'ChatResponseStream.progress', 'ChatResponseStream.button', 'ChatResponseStream.reference', 'ChatResponseStream.filetree',
  'ChatResponseStream.push', 'ChatRequestTurn.prompt', 'ChatRequestTurn.participant', 'ChatRequestTurn.command',
  'ChatResponseTurn.response', 'ChatResponseTurn.result', 'ChatResponseTurn.participant', 'ChatFollowupProvider.provideFollowups',
  'ChatFollowup.prompt', 'ChatResult.metadata', 'ChatResultFeedback.result', 'ChatResultFeedback.kind',
  'lm.selectChatModels', 'LanguageModelChat.id', 'LanguageModelChat.vendor'],
'Chat requests deliver typed parts, preserve local history and keep action arguments and private metadata in the host', () => check(async (v, rpc, host) => {
  const privateData = { value: 'never-on-the-wire' };
  let feedback, argument, stream;
  host.on('event', event => {
    if (event.kind === 'modelRequest') rpc.handle({ op: 'modelResponse', id: event.id, value: [{ id: 'test/demo', name: 'Demo', provider: 'test' }] });
  });
  v.commands.registerCommand('fixture.action', data => { argument = data; });
  const p = v.chat.createChatParticipant('fixture.helper', (request, context, response, token) => {
    assert.equal(host._activationContext.getStore().id, 'fixture.a');
    assert.equal(request.model.id, 'test/demo');
    assert.equal(request.model.vendor, 'test');
    assert.deepEqual(request.references, []);
    assert.deepEqual(request.toolReferences, []);
    assert.equal(token.isCancellationRequested, false);
    if (request.prompt === 'first') {
      assert.equal(context.history.length, 0);
      assert.equal(request.command, 'test');
    } else {
      assert.equal(context.history.length, 2);
      const [q, a] = context.history;
      assert.ok(q instanceof v.ChatRequestTurn && a instanceof v.ChatResponseTurn);
      assert.equal(q.prompt, 'first');
      assert.equal(q.command, 'test');
      assert.equal(q.participant, p.id);
      assert.equal(a.participant, p.id);
      assert.equal(a.result.metadata, privateData);
      assert.equal(a.response.length, 5);
    }
    stream = response;
    response.progress('working');
    response.markdown('Hello ');
    response.push(new v.ChatResponseMarkdownPart('world'));
    response.reference(v.Uri.file('/doc'));
    response.anchor(v.Uri.file('/a'), 'A');
    response.filetree([{ name: 'folder', children: [{ name: 'file.ts' }] }], v.Uri.file('/'));
    response.button({ title: 'Run', command: 'fixture.action', arguments: [privateData] });
    return { metadata: privateData };
  });
  p.followupProvider = { provideFollowups(result) {
    assert.equal(result.metadata, privateData);
    return [{ prompt: 'second' }];
  }};
  p.onDidReceiveFeedback(f => feedback = f);
  assert.throws(() => v.chat.createChatParticipant(p.id, () => {}), /duplicate|already/i);
  const [{ key }] = await rpc.handle({ op: 'chatParticipants' });
  const call = (op, params = {}, window = 'one') => host._contextStorage.run(window, () =>
    rpc.handle({ key, op, session: 'case1', ...params }));
  const result = await call('chatAsk', { prompt: 'first', command: 'test', model: 'test/demo' });
  assert.match(result.text, /Hello world/);
  assert.match(result.text, /file\.ts/);
  assert.doesNotMatch(JSON.stringify(result), /never-on-the-wire|fixture.action/);
  assert.equal(argument, undefined);
  assert.throws(() => stream.markdown('late'), /closed/i);
  const handle = result.actions[0].handle;
  await assert.rejects(call('chatAction', { handle }, 'two'));
  await call('chatAction', { handle });
  assert.equal(argument, privateData);
  await call('chatFeedback', { helpful: true });
  assert.equal(feedback.result.metadata, privateData);
  assert.equal(feedback.kind, v.ChatResultFeedbackKind.Helpful);
  await call('chatAsk', { prompt: result.followups[0].prompt, model: 'test/demo' });
  await assert.rejects(call('chatAction', { handle }));
  await call('chatClose');
  await assert.rejects(call('chatFeedback', { helpful: false }));
  p.dispose();
  assert.deepEqual(await rpc.handle({ op: 'chatParticipants' }), []);
  await assert.rejects(call('chatAsk', { prompt: 'first' }));
}));

apiCase(['chat.createChatParticipant', 'ChatParticipant.dispose', 'ChatRequestHandler', 'CancellationToken.onCancellationRequested'],
'Closing a participant session cancels a pending request and discards a late response', () => check(async (v, rpc, host) => {
  host.on('event', e => {
    if (e.kind === 'modelRequest') rpc.handle({ op: 'modelResponse', id: e.id, value: [{ id: 'm', provider: 'test' }] });
  });
  const started = Promise.withResolvers();
  const p = v.chat.createChatParticipant('wait', (_, __, stream, token) => new Promise(resolve => {
    token.onCancellationRequested(() => resolve({}));
    started.resolve();
  }));
  const [{ key }] = await rpc.handle({ op: 'chatParticipants' });
  const pending = rpc.handle({ key, op: 'chatAsk', session: 's', model: 'm', prompt: 'wait' });
  await started.promise;
  await rpc.handle({ key, op: 'chatClose', session: 's' });
  await assert.rejects(pending, /cancel/i);
  p.dispose();
}));

apiCase(['ExtensionContext.languageModelAccessInformation', 'LanguageModelAccessInformation.onDidChange',
  'LanguageModelAccessInformation.canSendRequest', 'lm.onDidChangeChatModels', 'lm.registerLanguageModelChatProvider',
  'lm.selectChatModels', 'LanguageModelChatProvider.provideLanguageModelChatInformation'],
'Model access probes do not authorize other extensions and invalidate removed models', () => check(async (v, rpc, host) => {
  const access = id => host._createExtensionContext(id, { extensionPath: process.cwd(), manifest: {} }).languageModelAccessInformation;
  const a = access('fixture.a'), b = access('fixture.b');
  let changes = 0, consent = 0, models = 0;
  a.onDidChange(() => changes++);
  v.lm.onDidChangeChatModels(() => models++);
  host.on('event', e => { if (e.kind === 'toolRequest') consent++; });
  const reg = v.lm.registerLanguageModelChatProvider('local', {
    provideLanguageModelChatInformation: () => [{ id: 'demo', name: 'test' }]
  });
  const [model] = await v.lm.selectChatModels({ vendor: 'local' });
  assert.equal(a.canSendRequest(model), true);
  assert.equal(a.canSendRequest({ id: 'demo', vendor: 'local' }), undefined);
  assert.equal(b.canSendRequest(model), undefined);
  const before = changes;
  reg.dispose();
  assert.equal(a.canSendRequest(model), undefined);
  assert.ok(changes > before && models > 0);
  assert.equal(consent, 0);
}));

apiCase(['l10n.t', 'l10n.t#2', 'l10n.t#3'],
'Localization substitutes literal positional, named and options arguments in a single pass', () => check(v => {
  assert.equal(v.l10n.t('{0} {1} {0}', '$&', false), '$& false $&');
  assert.equal(v.l10n.t('{a} {b}', { a: '{b}', b: 2 }), '{b} 2');
  assert.equal(v.l10n.t({ message: 'Hello {name}', args: { name: 'SideX' }, comment: ['greeting'] }), 'Hello SideX');
  assert.equal(v.l10n.t({ message: 'Item {0}, {1}', args: [0] }), 'Item 0, {1}');
}));

apiCase(['env.createTelemetryLogger', 'env.isTelemetryEnabled', 'TelemetryLogger.logError',
 'TelemetryLogger.logError#2', 'TelemetryLogger.logUsage', 'TelemetrySender.sendEventData', 'TelemetrySender.sendErrorData', 'TelemetrySender.flush', 'TelemetryLogger.dispose', 'TelemetryLogger.isUsageEnabled', 'TelemetryLogger.isErrorsEnabled'],
'SideX telemetry policy disables all senders including on logger disposal', () => check(v => {
  let sends = 0;
  const logger = v.env.createTelemetryLogger({ sendEventData() { sends++; }, sendErrorData() { sends++; }, flush() { sends++; } });
  assert.equal(v.env.isTelemetryEnabled, false);
  assert.equal(v.env.telemetryConfiguration.isErrorsEnabled, false);
  assert.equal(logger.isUsageEnabled, false);
  assert.equal(logger.isErrorsEnabled, false);
  logger.logUsage('x');
  logger.logError('x');
  logger.logError(new Error('x'));
  logger.dispose();
  assert.equal(sends, 0);
}));

apiCase(['window.registerWebviewPanelSerializer', 'WebviewPanelSerializer.deserializeWebviewPanel', 'WebviewPanel.title',
 'WebviewPanel.viewType', 'WebviewPanel.webview', 'WebviewPanel.onDidDispose', 'Webview.postMessage',
 'Webview.onDidReceiveMessage', 'Webview.html', 'window.createWebviewPanel', 'WebviewPanel.dispose'],
'Webview serializer reconnects a restored panel without reopening it and prevents stale message delivery', () => check(async (v, rpc, host) => {
  const events = [];
  host.on('event', e => events.push(e));
  let revived, received, closed = 0;
  const register = () => v.window.registerWebviewPanelSerializer('test.panel', {
    async deserializeWebviewPanel(panel, state) {
      await Promise.resolve();
      assert.equal(panel.viewType, 'test.panel');
      assert.equal(panel.title, 'Revived');
      panel.webview.html = state.html;
      panel.webview.onDidReceiveMessage(value => received = value);
      panel.onDidDispose(() => closed++);
      revived = panel;
    }
  });
  const registration = register();
  assert.throws(register, /already|duplicate/i);
  const [{ key }] = rpc.snapshot().filter(s => s.kind === 'serializer');
  const panelId = 'revived.example';
  await rpc.handle({ op: 'deserialize', key, panelId, title: 'Revived', state: { html: 'restored' } });
  assert.equal(revived.webview.html, 'restored');
  assert.equal(events.some(e => e.type === 'createWebviewPanel'), false);
  assert.equal(events.find(e => e.type === 'webviewHtmlUpdate').panelId, panelId);
  assert.equal(await revived.webview.postMessage('x'), true);
  await host.handleMessage({ type: 'webviewMessage', params: { panelId, message: 'hello' } });
  assert.equal(received, 'hello');
  await host.handleMessage({ type: 'webviewPanelClosed', params: { panelId } });
  revived.dispose();
  assert.equal(closed, 1);
  assert.equal(await revived.webview.postMessage('late'), false);
  const original = v.window.createWebviewPanel('test.panel', 'Normal', 1);
  original.dispose();
  original.dispose();
  assert.equal(events.filter(e => e.type === 'webviewPanelDispose').length, 1);
  registration.dispose();
  await assert.rejects(rpc.handle({ op: 'deserialize', key, panelId }), /disconnected/);
}));

apiCase(['window.registerCustomEditorProvider', 'CustomTextEditorProvider.resolveCustomTextEditor',
 'CustomReadonlyEditorProvider.openCustomDocument', 'CustomReadonlyEditorProvider.resolveCustomEditor', 'CustomDocument.dispose'],
'Custom editors receive their own text or binary document and release it on close or failed resolution', () => check(async (v, rpc, host) => {
  let panel, disposed = 0, fail = false;
  const uri = v.Uri.parse('audit:/test.txt');
  const content = v.workspace.registerTextDocumentContentProvider('audit', { provideTextDocumentContent() { return 'demo'; } });
  const provider = {
    async openCustomDocument(resource) {
      assert.equal(resource.toString(), uri.toString());
      return { uri: resource, dispose() { disposed++; } };
    },
    resolveCustomEditor(doc, next, token) {
      assert.equal(host._activationContext.getStore().id, 'fixture.a');
      assert.equal(token.isCancellationRequested, false);
      assert.equal(doc.uri.toString(), uri.toString());
      if (fail) throw Error('failed');
      panel = next;
    }
  };
  const reg = v.window.registerCustomEditorProvider('example', provider);
  assert.throws(() => v.window.registerCustomEditorProvider('example', provider), /duplicate|already/i);
  const [entry] = await rpc.handle({ op: 'customEditors' });
  const open = e => rpc.handle({ op: 'openCustomEditor', uri: uri.toString(), key: e.key });
  await open(entry);
  panel.dispose();
  assert.equal(disposed, 1);
  fail = true;
  await assert.rejects(open(entry), /failed/);
  assert.equal(disposed, 2);
  reg.dispose();
  const text = v.window.registerCustomEditorProvider('example.text', {
    resolveCustomTextEditor(doc, next) { assert.equal(doc.getText(), 'demo'); panel = next; }
  });
  const [editor] = await rpc.handle({ op: 'customEditors' });
  await open(editor);
  assert.equal(panel.viewType, 'example.text');
  panel.dispose();
  text.dispose();
  content.dispose();
}));

apiCase(['authentication.getSession#3', 'AuthenticationGetSessionOptions.account', 'AuthenticationWwwAuthenticateRequest.fallbackScopes',
  'AuthenticationProviderSessionOptions.account', 'AuthenticationProvider.getSessions'],
'Consent is tied to the original account, scopes and window and expires on window close', () => check(async (v, rpc, host) => {
  const account = { id: 'a', label: 'original' };
  const events = [], seen = [];
  v.authentication.registerAuthenticationProvider('test', 'Test', {
    async getSessions(scopes, options) {
      seen.push([scopes, options.account?.id]);
      return [{ id: 'one', account: { id: 'a', label: 'original' }, scopes, accessToken: 'local' }];
    }
  });
  host.on('event', e => { if (e.kind === 'authRequest') events.push(e); });
  const get = (scopes, options) => host._contextStorage.run('first', () => host._activationContext.run({ id: 'fixture.b' }, () =>
    v.authentication.getSession('test', scopes, options)));
  const reply = (windowId, value) => host._contextStorage.run(windowId, () => rpc.handle({ op: 'modelResponse', id: events.at(-1).id, value }));
  const scopes = ['read'];
  const first = get(scopes, { account });
  await Bun.sleep(1);
  scopes.push('other');
  account.id = 'b';
  await reply('second', true);
  await Bun.sleep(1);
  assert.deepEqual(seen, []);
  assert.deepEqual(events[0].scopes, ['read']);
  await reply('first', true);
  assert.equal((await first).id, 'one');
  assert.deepEqual(seen, [[['read'], 'a']]);
  const denied = get(['read']);
  await Bun.sleep(1);
  await reply('first', 'false');
  assert.equal(await denied, undefined);
  const challenge = get({ wwwAuthenticate: 'Bearer realm="sample"', fallbackScopes: ['profile'] });
  await Bun.sleep(1);
  assert.deepEqual(events.at(-1).scopes, ['profile']);
  rpc.forgetWindow('first');
  await assert.rejects(challenge, /closed/i);
  await reply('first', true);
  assert.equal(seen.length, 1);
}));

apiCase(['window.registerWebviewViewProvider', 'WebviewViewProvider.resolveWebviewView', 'WebviewViewResolveContext.state',
 'WebviewView.onDidDispose', 'WebviewView.visible', 'WebviewView.onDidChangeVisibility', 'WebviewView.show', 'WebviewView.viewType',
 'WebviewView.title', 'WebviewView.description', 'WebviewView.badge', 'WebviewView.webview', 'Webview.postMessage'],
'Webview views await resolution, relay visibility once per transition and stop after disposal', () => check(async (v, rpc, host) => {
  const events = [], visibility = [];
  host.on('event', msg => events.push(msg));
  let view, closed = 0, resolved = false;
  const register = () => v.window.registerWebviewViewProvider('sidebar', {
    async resolveWebviewView(webview, context) {
      view = webview;
      assert.equal(context.state, 42);
      assert.equal(view.viewType, 'sidebar');
      view.onDidDispose(() => closed++);
      view.onDidChangeVisibility(() => visibility.push(view.visible));
      await Bun.sleep(5);
      view.title = 'Updated';
      view.description = 'Desc';
      view.badge = { value: 2, tooltip: 'items' };
      view.show(true);
      resolved = true;
    }
  });
  const reg = register();
  assert.throws(register, /already/);
  const send = (type, extra) => host.handleMessage({ type, params: { viewId: 'sidebar', webviewHandle: 'handle', ...extra } });
  assert.equal((await send('resolveWebviewView', { state: 42 })).error, undefined);
  assert.equal(resolved, true);
  assert.equal(events.find(e => e.type === 'webviewViewShow').preserveFocus, true);
  const update = events.filter(e => e.type === 'webviewViewUpdate').at(-1);
  assert.deepEqual([update.title, update.description, update.badge.value], ['Updated', 'Desc', 2]);
  for (const visible of [false, false, true]) await send('webviewViewVisible', { visible });
  assert.deepEqual(visibility, [false, true]);
  await send('webviewViewDispose');
  await send('webviewViewDispose');
  assert.equal(closed, 1);
  assert.equal(await view.webview.postMessage('late'), false);
  reg.dispose();
  assert.ok((await send('resolveWebviewView')).error);
}));

apiCase(['workspace.registerTaskProvider', 'tasks.fetchTasks', 'workspace.registerTextDocumentContentProvider',
 'TextDocumentContentProvider.provideTextDocumentContent', 'workspace.openTextDocument', 'TextDocument.getText'],
'Legacy workspace tasks share registration lifetime and virtual documents retain text', () => check(async (v, rpc, host) => {
  host.on('event', async e => {
    if (e.action !== 'fetchTasks') return;
    const value = [];
    for (const entry of host._execution.snapshot().filter(p => p.action === 'taskProvider' && p.taskType === e.filter.type)) {
      const r = await host.handleMessage({ id: 23, type: 'extensionExecution', params: { action: 'provideTasks', handle: entry.handle } });
      value.push(...r.result);
    }
    await host.handleMessage({ type: 'messageResponse', params: { requestId: e.requestId, value } });
  });
  const reg = v.workspace.registerTaskProvider('demo', { provideTasks: () => [new v.Task({ type: 'demo' }, v.TaskScope.Workspace, 'Demo', 'demo')] });
  assert.equal((await v.tasks.fetchTasks({ type: 'demo' })).length, 1);
  reg.dispose();
  assert.equal((await v.tasks.fetchTasks({ type: 'demo' })).length, 0);
  const provider = v.workspace.registerTextDocumentContentProvider('virtual', { provideTextDocumentContent: uri => uri.path });
  const doc = await v.workspace.openTextDocument(v.Uri.parse('virtual:/demo'));
  assert.equal(doc.getText(), '/demo');
  provider.dispose();
}));

apiCase(['env.openExternal', 'env.asExternalUri', 'Uri.parse', 'Uri.file', 'Uri.joinPath', 'Uri.from', 'Uri.with',
 'Uri.toString', 'Uri.toJSON', 'Uri.query', 'Uri.fragment', 'Uri.path'],
'Local URIs round trip without losing encoded paths and openExternal reports the desktop result', () => check(async (v, rpc, host) => {
  const file = v.Uri.joinPath(v.Uri.file('/demo'), '文件 #1.txt');
  const restored = v.Uri.from(file.toJSON()).with({ query: 'name=1', fragment: 'line' });
  assert.equal(restored.path, '/demo/文件 #1.txt');
  const parsed = v.Uri.parse(restored.toString());
  assert.equal(parsed.query, 'name=1');
  assert.equal(parsed.fragment, 'line');
  assert.equal(parsed.path, restored.path);
  const uri = v.Uri.parse('https://example.org/page#anchor');
  assert.equal((await v.env.asExternalUri(uri)).toString(), uri.toString());
  const requests = [];
  host._workbenchCommands = true;
  host.on('event', e => {
    if (e.type !== 'openExternal') return;
    requests.push([e.url, e.windowId]);
    host.handleMessage({ type: 'messageResponse', params: { requestId: e.requestId, value: false } });
  });
  assert.equal(await host._contextStorage.run('here', () => v.env.openExternal(uri)), false);
  assert.deepEqual(requests, [[uri.toString(), 'here']]);
}));

apiCase(['EventEmitter.fire', 'EventEmitter.dispose', 'EventEmitter.event', 'Disposable.from', 'Disposable.dispose',
 'CancellationTokenSource.cancel', 'CancellationTokenSource.dispose', 'CancellationTokenSource.token',
 'CancellationToken.isCancellationRequested', 'CancellationToken.onCancellationRequested'],
'Cancellation is idempotent, late subscriptions run asynchronously, and disposing a group removes all listeners', () => check(async v => {
  const events = new v.EventEmitter();
  const source = new v.CancellationTokenSource();
  const observed = [];
  const first = events.event(n => observed.push(n));
  const second = source.token.onCancellationRequested(() => observed.push('cancel'));
  events.fire(1);
  source.cancel();
  source.cancel();
  assert.equal(source.token.isCancellationRequested, true);
  const late = source.token.onCancellationRequested(() => observed.push('late'));
  assert.deepEqual(observed, [1, 'cancel']);
  await Bun.sleep(5);
  const all = v.Disposable.from(first, second, late);
  all.dispose();
  all.dispose();
  events.fire(2);
  events.dispose();
  source.dispose();
  assert.deepEqual(observed, [1, 'cancel', 'late']);
}));

apiCase(['LanguageModelChatMessage.User', 'LanguageModelChatMessage.Assistant', 'LanguageModelChatMessage.role',
 'LanguageModelChatMessage.content', 'LanguageModelChatMessage.name', 'LanguageModelTextPart.value',
 'LanguageModelError.NoPermissions', 'LanguageModelError.Blocked', 'LanguageModelError.NotFound', 'LanguageModelError.code'],
'Language model message factories normalize string and typed parts and preserve error identity', () => check(v => {
  const user = v.LanguageModelChatMessage.User('text', 'author');
  assert.equal(user.role, v.LanguageModelChatMessageRole.User);
  assert.equal(user.content[0].value, 'text');
  assert.equal(user.name, 'author');
  const answer = v.LanguageModelChatMessage.Assistant(user.content);
  assert.equal(answer.role, v.LanguageModelChatMessageRole.Assistant);
  assert.deepEqual(answer.content, user.content);
  for (const code of ['NoPermissions', 'Blocked', 'NotFound']) {
    const error = v.LanguageModelError[code]('detail');
    assert.ok(error instanceof Error && error instanceof v.LanguageModelError);
    assert.equal(error.name, 'LanguageModelError');
    assert.equal(error.code, code);
    assert.equal(error.message, 'detail');
  }
}));

apiCase(['notebooks.createRendererMessaging', 'NotebookRendererMessaging.postMessage', 'NotebookRendererMessaging.onDidReceiveMessage'],
'Notebook messaging rejects undeclared renderers and reports non-delivery without a live recipient', () => check(async (v, rpc, host) => {
  host._extensions.set('fixture.a', { manifest: { contributes: { notebookRenderer: [
    { id: 'mine', requiresMessaging: 'optional' }, { id: 'disabled', requiresMessaging: 'never' }
  ] } } });
  assert.throws(() => v.notebooks.createRendererMessaging('foreign'), /renderer/i);
  assert.throws(() => v.notebooks.createRendererMessaging('disabled'), /messaging/i);
  const channel = v.notebooks.createRendererMessaging('mine');
  let delivered = 0;
  const sub = channel.onDidReceiveMessage(() => delivered++);
  assert.equal(await channel.postMessage('test'), false);
  assert.equal(delivered, 0);
  sub.dispose();
}));

apiCase(['TextDocument.save', 'TextEditor.show', 'TextEditor.hide', 'window.activeTextEditor', 'window.visibleTextEditors',
  'window.onDidChangeActiveTextEditor', 'window.onDidChangeVisibleTextEditors'],
'Editor show and hide target the original resource and save reports a cancelled or successful write', () => check(async (v, rpc, host) => {
  const uri = v.Uri.file('/test.ts').toString(), active = [], visible = [], events = [];
  const send = (type, params) => host.handleMessage({ id: 2, type, params });
  v.window.onDidChangeActiveTextEditor(e => active.push(e));
  v.window.onDidChangeVisibleTextEditors(e => visible.push(e));
  await send('documentOpened', { uri, languageId: 'typescript', version: 1, text: 'hello' });
  await send('editorsDelta', { addedEditors: [{ id: 'editor', documentUri: uri }], newActiveEditor: 'editor' });
  const editor = v.window.activeTextEditor;
  assert.equal(active.at(-1), editor);
  assert.equal(visible.at(-1)[0], v.window.visibleTextEditors[0]);
  let saved = false;
  host.on('event', e => {
    events.push(e);
    if (e.type === 'saveResource') send('messageResponse', { requestId: e.requestId, value: saved ? { uri } : {} });
  });
  assert.equal(await editor.document.save(), false);
  saved = true;
  assert.equal(await editor.document.save(), true);
  editor.show(2);
  editor.hide();
  assert.equal(events.find(e => e.type === 'showTextDocument').options.viewColumn, 2);
  assert.equal(events.find(e => e.type === 'hideTextEditor').editorId, 'editor');
}));

apiCase(['window.createQuickPick', 'QuickInput.show', 'window.showTextDocument', 'WebviewPanel.onDidDispose'],
'Focus changes never redirect a picker or editor and closing one window cleans up only its panels', () => check(async (v, rpc, host) => {
  const events = [], closed = [];
  host._activeWindowId = 'second';
  host.on('event', e => {
    events.push(e);
    if (e.type === 'showTextDocument') host.handleMessage({ type: 'messageResponse', params: { requestId: e.requestId, value: { editorId: 'e' } } });
  });
  for (const id of ['first', 'second']) host._contextStorage.run(id, () => {
    const panel = v.window.createWebviewPanel('fixture', 'Test', 1);
    panel.onDidDispose(() => closed.push(id));
  });
  await host._contextStorage.run('first', async () => {
    const uri = v.Uri.file('/demo.ts').toString();
    await host.handleMessage({ type: 'documentOpened', params: { uri, languageId: 'typescript', version: 1, text: 'ok' } });
    await host.handleMessage({ type: 'editorsDelta', params: { addedEditors: [{ id: 'e', documentUri: uri }], newActiveEditor: 'e' } });
    const input = v.window.createQuickPick();
    input.show();
    await v.window.showTextDocument(v.Uri.parse(uri));
    input.dispose();
    assert.equal(events.find(e => e.type === 'quickInput').windowId, 'first');
    assert.equal(events.find(e => e.type === 'showTextDocument').windowId, 'first');
    await host.handleMessage({ type: 'disposeWorkspaceContext', sidexWindowId: 'first' });
    assert.deepEqual(closed, ['first']);
    assert.equal(host._webviewPanels.size, 1);
  });
}));

apiCase(['SourceControl.quickDiffProvider', 'QuickDiffProvider.provideOriginalResource', 'SourceControl.dispose',
 'CommentController.commentingRangeProvider', 'CommentingRangeProvider.provideCommentingRanges',
 'CommentingRanges.ranges', 'CommentingRanges.enableFileComments', 'CommentController.dispose', 'AuthenticationProvider.removeSession'],
'SCM baselines and new comment ranges resolve through scoped providers, and logout removes the requested account session', () => check(async (v, rpc, host) => {
  const uri = v.Uri.file('/repo/input.ts').toString();
  await host.handleMessage({ type: 'documentOpened', params: { uri, version: 1, languageId: 'typescript', text: 'hello' } });
  const scm = v.scm.createSourceControl('scm', 'Repo', v.Uri.file('/repo'));
  const comments = v.comments.createCommentController('review', 'Review');
  let removed;
  const auth = v.authentication.registerAuthenticationProvider('account', 'Account', { removeSession(id) { removed = id; } });
  scm.quickDiffProvider = {
    provideOriginalResource(value, token) {
      assert.equal(token.isCancellationRequested, false);
      assert.equal(host._activationContext.getStore().id, 'fixture.a');
      return value.with({ scheme: 'original' });
    }
  };
  comments.commentingRangeProvider = { provideCommentingRanges(doc, token) {
    assert.equal(token.isCancellationRequested, false);
    assert.equal(doc.getText(), 'hello');
    return { ranges: [new v.Range(0, 1, 0, 4)], enableFileComments: true };
  }};
  const [repo, review, account] = rpc.snapshot();
  assert.equal(repo.quickDiff, true);
  assert.equal(review.canComment, true);
  const call = (key, op) => rpc.handle({ key, op, uri, session: 'session' });
  assert.equal(await call(repo.key, 'original'), v.Uri.parse(uri).with({ scheme: 'original' }).toString());
  const result = await call(review.key, 'commentRanges');
  assert.equal(result.enableFileComments, true);
  assert.deepEqual(result.ranges.map(r => [r.start.character, r.end.character]), [[1, 4]]);
  await call(account.key, 'logout');
  assert.equal(removed, 'session');
  scm.quickDiffProvider = undefined;
  assert.equal(await call(repo.key, 'original'), undefined);
  scm.dispose();
  comments.dispose();
  auth.dispose();
  assert.deepEqual(rpc.snapshot(), []);
  await assert.rejects(call(repo.key, 'original'));
}));

apiCase(['TreeDataProvider.resolveTreeItem', 'TreeItem.command', 'TreeItem.tooltip'],
'Tree items defer command and tooltip resolution and keep private argument identity', () => check(async (v, rpc, host) => {
  const element = { private: 'not-serializable' };
  let result, calls = 0;
  v.commands.registerCommand('test.open', value => { result = value; });
  const reg = v.window.registerTreeDataProvider('lazy', {
    getChildren() { return [element]; },
    getTreeItem() { return new v.TreeItem('entry'); },
    resolveTreeItem(item, node, token) {
      calls++;
      assert.equal(node, element);
      assert.equal(token.isCancellationRequested, false);
      item.tooltip = 'resolved';
      item.command = { title: 'open', command: 'test.open', arguments: [element] };
      return item;
    }
  });
  const call = async (type, handle) => (await host.handleMessage({ id: 7, type, params: { viewId: 'lazy', handle } })).result;
  const [item] = await call('getTreeChildren');
  assert.equal(calls, 0);
  assert.equal(item.resolvable, true);
  const lazy = await call('resolveTreeItem', item.handle);
  assert.equal(lazy.tooltip, 'resolved');
  assert.equal(lazy.command.id, 'test.open');
  assert.equal(JSON.stringify(lazy).includes('not-serializable'), false);
  await call('executeTreeItem', item.handle);
  assert.equal(result, element);
  await call('resolveTreeItem', item.handle);
  assert.equal(calls, 1);
  reg.dispose();
  assert.equal(await call('resolveTreeItem', item.handle), undefined);
}));

apiCase(['NotebookCellExecution.clearOutput', 'NotebookCellExecution.appendOutput', 'NotebookCellExecution.replaceOutputItems',
  'NotebookCellExecution.appendOutputItems', 'NotebookCellExecution.replaceOutput', 'NotebookCellExecution.end',
  'NotebookCell.outputs', 'NotebookCellOutput.items', 'NotebookCellOutputItem.data'],
'Notebook append, replace and clear output operations respect target identity and reject late writes', () => check(async (v, rpc, host) => {
  const doc = await host._openWorkbenchNotebook('file:///audit.ipynb', 'jupyter-notebook', { cells: [{ kind: 2, languageId: 'python', value: '1' }] });
  const ctrl = v.notebooks.createNotebookController('k', 'jupyter-notebook', 'Test');
  const cell = doc.cellAt(0);
  const task = ctrl.createNotebookCellExecution(cell);
  const a = v.NotebookCellOutputItem.text('a'), b = v.NotebookCellOutputItem.text('b');
  const output = new v.NotebookCellOutput([a]);
  task.start(100);
  await task.replaceOutput(output);
  await task.appendOutputItems([b], output);
  assert.equal(cell.outputs[0].items.length, 2);
  await task.replaceOutputItems([b], output);
  assert.equal(new TextDecoder().decode(cell.outputs[0].items[0].data), 'b');
  await task.appendOutput(new v.NotebookCellOutput([a]));
  assert.equal(cell.outputs.length, 2);
  await task.clearOutput();
  assert.equal(cell.outputs.length, 0);
  await assert.rejects(task.appendOutputItems([a], output));
  task.end(true, 101);
  await assert.rejects(task.appendOutput(output));
  ctrl.dispose();
}));

apiCase(['Webview.asWebviewUri', 'WebviewPanel.reveal', 'WebviewPanel.viewColumn'],
'An existing webview panel reveals in a new column, preserving focus and external URLs', () => check(async (v, rpc, host) => {
  const events = [];
  host.on('event', e => events.push(e));
  const panel = v.window.createWebviewPanel('demo', 'Demo', v.ViewColumn.One);
  assert.equal(panel.viewColumn, 1);
  const url = v.Uri.parse('https://example.org');
  assert.equal(panel.webview.asWebviewUri(url).toString(), url.toString());
  panel.reveal(v.ViewColumn.Two, true);
  const reveal = events.find(e => e.type === 'webviewPanelReveal');
  assert.equal(reveal.viewColumn, 2);
  assert.equal(reveal.preserveFocus, true);
  panel.dispose();
}));

apiCase(['CustomEditorProvider.saveCustomDocument', 'CustomEditorProvider.saveCustomDocumentAs',
  'CustomEditorProvider.revertCustomDocument', 'CustomEditorProvider.backupCustomDocument',
  'CustomEditorProvider.onDidChangeCustomDocument', 'CustomDocumentEditEvent.undo', 'CustomDocumentEditEvent.redo',
  'CustomDocumentBackup.delete', 'CustomDocumentBackup.id', 'CustomDocumentBackupContext.destination', 'CustomDocumentOpenContext.backupId'],
'Custom document changes track undo, redo, failed saves, save-as destination, backup recovery and revert', () => check(async (v, rpc, host) => {
  const events = [], changes = new v.EventEmitter(), backups = [];
  const state = new Map();
  const memento = { get: key => state.get(key), update: async (key, value) => { if (value === undefined) state.delete(key); else state.set(key, value); } };
  host._contextStorage.storage = () => ({ folder: () => '/fixture', workspaceState: memento, globalState: memento });
  let doc, panel, number = 1, fail = true, saved, deleted = 0, restored;
  host.on('event', e => { if (e.type === 'customDocument') events.push(e); });
  const get = () => events.at(-1);
  const reg = v.window.registerCustomEditorProvider('binary', {
    onDidChangeCustomDocument: changes.event,
    openCustomDocument(uri, context) { restored = context.backupId; return doc = { uri, dispose() {} }; },
    resolveCustomEditor(d, p) { assert.equal(d, doc); panel = p; },
    saveCustomDocument(d, token) {
      assert.equal(token.isCancellationRequested, false);
      assert.equal(d, doc);
      if (fail) throw Error('save failed');
      saved = d.uri.toString();
    },
    saveCustomDocumentAs(d, target) { saved = target.toString(); },
    revertCustomDocument() { number = 0; },
    backupCustomDocument(d, context) {
      assert.equal(context.destination.scheme, 'file');
      backups.push(context.destination.toString());
      return { id: backups.at(-1), delete() { deleted++; } };
    }
  });
  const [provider] = await rpc.handle({ op: 'customEditors' });
  const open = (uri = 'file:///asset.bin') => rpc.handle({ op: 'openCustomEditor', uri, key: provider.key });
  const action = (action, destination) => rpc.handle({ op: 'customAction', key: provider.key, panelId: get().panelId, action, destination });
  await open();
  assert.equal(get().dirty, false);
  changes.fire({ document: doc, undo() { number--; }, redo() { number++; } });
  assert.ok(get().dirty && get().canUndo);
  assert.equal(await action('undo'), true);
  assert.equal(number, 0);
  assert.ok(!get().dirty && get().canRedo);
  await action('redo');
  assert.equal(number, 1);
  await assert.rejects(action('save'), /save failed/);
  assert.equal(get().dirty, true);
  await Bun.sleep(1150);
  assert.equal(backups.length, 1);
  fail = false;
  await action('save');
  assert.equal(deleted, 1);
  assert.equal(saved, 'file:///asset.bin');
  assert.equal(get().dirty, false);
  changes.fire({ document: doc });
  await action('saveAs', 'file:///copy.bin');
  assert.equal(saved, 'file:///copy.bin');
  assert.equal(doc.uri.toString(), saved);
  changes.fire({ document: doc });
  await Bun.sleep(1150);
  assert.equal(backups.length, 2);
  panel.dispose();
  await open('file:///copy.bin');
  assert.equal(restored, backups.at(-1));
  assert.equal(get().dirty, true);
  await action('revert');
  assert.equal(number, 0);
  assert.equal(get().dirty, false);
  panel.dispose();
  await assert.rejects(action('save'));
  reg.dispose();
}));

apiCase(['LanguageModelToolTokenizationOptions.countTokens', 'LanguageModelToolTokenizationOptions.tokenBudget',
 'LanguageModelToolInvocationOptions.tokenizationOptions', 'lm.invokeTool'],
'Tool invocations retain tokenizer callbacks and the token budget without transferring either to the UI', () => check(async (v, rpc, host) => {
  const reg = v.lm.registerTool('fixture.token', {
    async invoke({ tokenizationOptions }) {
      assert.equal(tokenizationOptions.tokenBudget, 10);
      assert.equal(await tokenizationOptions.countTokens('abc'), 3);
      return new v.LanguageModelToolResult([]);
    }
  });
  await v.lm.invokeTool('fixture.token', { input: {}, tokenizationOptions: { tokenBudget: 10, countTokens: async text => text.length } });
  reg.dispose();
}));
