import assert from 'node:assert/strict';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function probe(run) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', [
      "import assert from 'node:assert/strict';",
      "const host = require('./src-tauri/extension-host/host.cjs'), v = require('vscode');",
      "const rpc = host._workbench, wire = value => JSON.parse(JSON.stringify(value));",
      "const snapshot = kind => wire(rpc.snapshot().find(entry => entry.kind === kind));",
      "const source = await Bun.file('src/vs/workbench/contrib/extensions/browser/workbenchProviders.ts').text();",
      "const { URI } = await import('./src/vs/base/common/uri.ts');",
      "function ui(methods, context){ const code = new Bun.Transpiler({loader: 'ts'}).transformSync('class Bridge {' + methods + '}');",
      " return new Function('URI', ...Object.keys(context), code + 'return new Bridge()')(URI, ...Object.values(context)); }",
      "try { await host._activationContext.run({id:'fixture.a'}, (" + run + ")); process.exit(0) }",
      "catch(error) {console.error(error.stack); process.exit(1)}"
    ].join('\n')], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root }, timeout: 8000 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

apiCase(['scm.inputBox', 'SourceControl.id', 'SourceControl.label', 'SourceControl.rootUri', 'SourceControl.commitTemplate',
  'SourceControl.acceptInputCommand', 'SourceControl.statusBarCommands', 'SourceControlInputBox.placeholder',
  'SourceControlInputBox.enabled', 'SourceControlInputBox.visible', 'SourceControlResourceGroup.id',
  'SourceControlResourceGroup.label', 'SourceControlResourceGroup.hideWhenEmpty', 'SourceControlResourceGroup.contextValue',
  'SourceControlResourceState.resourceUri', 'SourceControlResourceState.command', 'SourceControlResourceState.decorations',
  'SourceControlResourceState.contextValue', 'SourceControlResourceThemableDecorations.iconPath',
  'SourceControlResourceDecorations.strikeThrough', 'SourceControlResourceDecorations.faded',
  'SourceControlResourceDecorations.tooltip', 'SourceControlResourceDecorations.light', 'SourceControlResourceDecorations.dark'],
'SCM provider input ownership, theme icons and status commands stay live through repository registration and removal', () =>
  probe(async () => {
    const { ResourceTree } = await import('./src/vs/base/common/resourceTree.ts');
    const { Event, Emitter } = await import('./src/vs/base/common/event.ts');
    const { DisposableStore, MutableDisposable, toDisposable } = await import('./src/vs/base/common/lifecycle.ts');
    const { observableValue } = await import('./src/vs/base/common/observable.ts');
    const { extUri } = await import('./src/vs/base/common/resources.ts');
    const { CommandsRegistry } = await import('./src/vs/platform/commands/common/commands.ts');
    const desktop = ui(source.slice(source.indexOf('private registerRepository('), source.lastIndexOf('}')),
      { ResourceTree, Event, Emitter, DisposableStore, MutableDisposable, toDisposable, observableValue, CommandsRegistry,
        ISCMService:'scm', ILanguageService:'lang', IUriIdentityService:'identity', Schemas:{ vscodeSourceControl: 'scm' } });
    let provider;
    const input = { value: '', onDidChange: Event.None };
    const services = { scm: { registerSCMProvider(p) { provider = p; return { input, dispose() {} }; } },
      identity: { extUri }, lang: { createById() {} } };
    Object.assign(desktop, { instantiation: { invokeFunction: run => run({ get: key => services[key] }) },
      modelService: { createModel: () => ({ dispose() {} }) }, repositories: new Map(), records: new Map(),
      request: p => rpc.handle(wire(p)) });
    const root = v.Uri.file('/project'), uri = v.Uri.joinPath(root, 'x.ts');
    const sc = v.scm.createSourceControl('mygit', 'MyGit', root);
    const other = host._activationContext.run({ id:'other' }, () => v.scm.createSourceControl('other', 'Other'));
    assert.equal(v.scm.inputBox, sc.inputBox);
    other.dispose();
    const extra = v.scm.createSourceControl('extra', 'Extra');
    assert.equal(v.scm.inputBox, extra.inputBox);
    extra.dispose();
    assert.equal(v.scm.inputBox, sc.inputBox);
    Object.assign(sc.inputBox, { placeholder: 'Commit', enabled: false, visible: false });
    const calls = [], privateArg = { value: 'private' };
    privateArg.self = privateArg;
    v.commands.registerCommand('example.run', (arg, token) => { assert.equal(token, privateArg); calls.push(arg); });
    const cmd = name => ({ title: name, command: 'example.run', tooltip: 'Click ' + name, arguments: [name, privateArg] });
    sc.commitTemplate = 'subject';
    sc.statusBarCommands = [cmd('Sync')];
    sc.acceptInputCommand = cmd('Send');
    const group = sc.createResourceGroup('files', 'Files');
    group.hideWhenEmpty = true;
    group.contextValue = 'tracked';
    group.resourceStates = [{ resourceUri: uri, command: cmd('Open'), contextValue: 'added', decorations: {
      tooltip: 'new', strikeThrough: true, faded: true, light: { iconPath: v.Uri.file('/light.svg') },
      dark: { iconPath: new v.ThemeIcon('add') } } }];
    const data = snapshot('scm');
    desktop.registerRepository(data);
    const refresh = desktop.repositories.get(data.key);
    refresh(data);
    assert.deepEqual([input.placeholder, input.enabled, input.visible], ['Commit', false, false]);
    assert.deepEqual([provider.providerId, provider.label, provider.rootUri.toString()], ['mygit', 'MyGit', root.toString()]);
    assert.equal(provider.commitTemplate.get(), 'subject');
    const [g] = provider.groups;
    assert.deepEqual([g.id, g.label, g.hideWhenEmpty, g.contextValue], ['files', 'Files', true, 'tracked']);
    const [r] = g.resources;
    assert.deepEqual([r.sourceUri.toString(), r.contextValue], [uri.toString(), 'added']);
    const d = r.decorations;
    assert.deepEqual([d.tooltip, d.strikeThrough, d.faded, d.icon.path, d.iconDark.id], ['new', true, true, '/light.svg', 'add']);
    const [bar] = provider.statusBarCommands.get();
    assert.deepEqual([bar.title, bar.tooltip], ['Sync', 'Click Sync']);
    const fire = command => CommandsRegistry.getCommand(command.id).handler({}, ...(command.arguments ?? []));
    await fire(bar);
    await fire(provider.acceptInputCommand);
    await r.open(true);
    assert.deepEqual(calls, ['Sync', 'Send', 'Open']);
    sc.commitTemplate = '';
    sc.statusBarCommands = undefined;
    refresh(snapshot('scm'));
    assert.equal(provider.statusBarCommands.get(), undefined);
    assert.equal(provider.commitTemplate.get(), '');
    desktop.records.get(data.key).dispose();
    assert.equal(CommandsRegistry.getCommand(bar.id), undefined);
    sc.dispose();
  }));

apiCase(['CommentController.id', 'CommentController.label', 'CommentController.options', 'CommentController.reactionHandler',
  'CommentOptions.prompt', 'CommentOptions.placeHolder', 'CommentThread.uri', 'CommentThread.range', 'CommentThread.collapsibleState',
  'CommentThread.canReply', 'CommentThread.contextValue', 'CommentThread.label', 'CommentThread.state', 'CommentAuthorInformation.name',
  'CommentAuthorInformation.iconPath', 'CommentReaction.label', 'CommentReaction.iconPath', 'CommentReaction.count',
  'CommentReaction.authorHasReacted', 'Comment.body', 'Comment.mode', 'Comment.author', 'Comment.contextValue', 'Comment.reactions',
  'Comment.label', 'Comment.timestamp', 'CommentReply.thread', 'CommentReply.text'],
'desktop review picker presents live comment metadata and routes replies and reactions to their original provider objects', () =>
  probe(async () => {
    const { ContextKeyExpr } = await import('./src/vs/platform/contextkey/common/contextkey.ts');
    const desktop = ui(source.slice(source.indexOf('private threads('), source.indexOf('private async showTimeline(')),
      { IQuickInputService:'quick', IContextKeyService:'keys', ContextKeyExpr });
    const calls = [], picks = [], prompts = [], opened = [];
    let choice = 0;
    const services = { quick: {
      async pick(items) { picks.push(items); return items[items[0].uri ? 0 : choice]; },
      async input(options) { prompts.push(options); return 'New reply'; }
    }, keys: { createOverlay(entries) {
      const keys = new Map(entries);
      return { contextMatchesRules: expr => expr.evaluate({ getValue: k => keys.get(k) }), dispose() {} };
    } } };
    Object.assign(desktop, { instantiation: { invokeFunction: run => run({ get: key => services[key] }) },
      reviews: new Map(), editorService: { async openEditor(o) { opened.push(o); } },
      request: p => rpc.handle(wire(p)) });
    const manifest = { contributes: { commands: [
      { command:'review.reply', title:'Reply' }, { command:'review.foreign', title:'Foreign' }, { command:'review.blocked', title:'Blocked' }
    ], menus: { 'comments/commentThread/context': [
      { command:'review.reply', when:'commentController == review && commentThread == editable' },
      { command:'review.foreign' },
      { command:'review.blocked', when:'commentThread == locked' }
    ] } } };
    host._extensions.set('fixture.a', { manifest });
    v.commands.registerCommand('review.reply', reply => calls.push(reply));
    v.commands.registerCommand('review.blocked', () => assert.fail('conditional command ran'));
    host._activationContext.run({id:'fixture.b'}, () => v.commands.registerCommand('review.foreign', () => assert.fail('foreign command ran')));
    const controller = v.comments.createCommentController('review', 'Team');
    controller.options = { prompt:'Reply now', placeHolder:'Type reply' };
    controller.reactionHandler = async (comment, reaction) => calls.push({ comment, reaction });
    const author = { name:'User', iconPath:v.Uri.file('/me.svg') };
    const reaction = { label:'Like', count:3, authorHasReacted:true, iconPath:v.Uri.file('/like.svg') };
    const comment = { body:new v.MarkdownString('Check this'), author, mode:v.CommentMode.Preview, timestamp:new Date(5000),
      contextValue:'reviewer', label:'Owner', reactions:[reaction] };
    const thread = controller.createCommentThread(v.Uri.file('/repo/x.ts'), new v.Range(0, 0, 3, 9), [comment]);
    Object.assign(thread, { collapsibleState:v.CommentThreadCollapsibleState.Expanded, label:'Team thread',
      state:v.CommentThreadState.Unresolved, canReply:author, contextValue:'editable' });
    const review = snapshot('comments');
    desktop.reviews.set(review.key, review);
    const [row] = review.threads;
    assert.deepEqual([review.id, review.label, row.uri, row.range.end.line, row.collapsibleState, row.label, row.state,
      row.canReply.name, row.contextValue], ['review','Team',thread.uri.toString(),3,1,'Team thread',0,'User','editable']);
    const c = row.comments[0];
    assert.deepEqual([c.author, c.authorIcon, c.text, c.mode, c.timestamp, c.contextValue, c.label],
      ['User',author.iconPath.toString(),'Check this',v.CommentMode.Preview,5000,'reviewer','Owner']);
    assert.deepEqual(c.reactions[0], { ...reaction, iconPath:reaction.iconPath.toString() });
    await desktop.showComments();
    assert.equal(opened[0].options.selection.startLineNumber, 4);
    assert.equal(picks[1].length, 2);
    assert.match(picks[1][0].label, /Reply/);
    assert.match(picks[1][1].label, /Like/);
    assert.equal(prompts[0].placeHolder,'Type reply');
    assert.equal(prompts[0].prompt,'Reply now');
    assert.equal(calls[0].thread, thread);
    assert.equal(calls[0].text, 'New reply');
    choice = 1;
    await desktop.showComments();
    assert.equal(calls[1].comment, comment);
    assert.equal(calls[1].reaction, reaction);
    const msg = { key:review.key, op:'commentReply', thread:row.handle, revision:row.revision, action:1, text:'invalid' };
    await assert.rejects(rpc.handle(msg));
    thread.canReply = false;
    await assert.rejects(rpc.handle({ ...msg, action:0 }));
    thread.dispose();
    await assert.rejects(rpc.handle({ ...msg, op:'commentReaction', comment:0, reaction:0 }));
    assert.equal(calls.length, 2);
    controller.dispose();
  }));
