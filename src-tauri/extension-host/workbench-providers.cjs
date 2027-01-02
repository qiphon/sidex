'use strict';

// Keep extension objects in the worker. Only send presentation data on the broadcast channel.
function install(api, host) {
  const providers = new Map();
  const pending = new Map();
  let next = 0;
  const owner = () => host._activationContext?.getStore()?.id;
  const send = data => host.emit('event', { type: 'workbenchProvider', ...data });
  const track = (kind, id, read, object, cleanup) => {
    const key = kind + ':' + ++next;
    const snapshot = () => ({ kind, key, id, ...read() });
    let scheduled = false;
    const change = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (providers.has(key)) send(snapshot());
      });
    };
    const dispose = () => {
      if (!providers.delete(key)) return;
      cleanup?.();
      send({ kind: 'remove', key });
    };
    providers.set(key, { kind, owner: owner(), object, snapshot, dispose });
    change();
    return { key, change, dispose };
  };
  function watch(object, key, changed) {
    let value = object[key];
    Object.defineProperty(object, key, {
      enumerable: true,
      get: () => value,
      set(next) {
        if (value !== next) {
          value = next;
          changed();
        }
      }
    });
  }

  api.scm.createSourceControl = (id, label, rootUri) => {
    const groups = new Set();
    const changed = new api.EventEmitter();
    let message = '';
    function setInput(value) {
      if (message === value) return;
      message = value;
      changed.fire(value);
    }
    const inputBox = {
      placeholder: '',
      enabled: true,
      visible: true,
      get value() {
        return message;
      },
      set value(value) {
        if (message === value) return;
        setInput(value);
        reg.change();
      }
    };
    const sc = {
      id,
      label,
      rootUri,
      inputBox,
      onInputBoxValueChange: changed.event,
      createResourceGroup(id, label) {
        const group = {
          id,
          label,
          hideWhenEmpty: false,
          resourceStates: [],
          dispose() {
            groups.delete(group);
            reg.change();
          }
        };
        for (const k of ['resourceStates', 'label', 'hideWhenEmpty']) watch(group, k, reg.change);
        groups.add(group);
        reg.change();
        return group;
      }
    };
    const reg = track(
      'scm',
      id,
      () => ({
        label,
        root: rootUri?.toString(),
        count: sc.count,
        quickDiff: !!sc.quickDiffProvider?.provideOriginalResource,
        input: { ...inputBox },
        groups: [...groups].map(g => ({
          id: g.id,
          label: g.label,
          hideWhenEmpty: g.hideWhenEmpty,
          items: g.resourceStates.map(s => ({
            uri: s.resourceUri.toString(),
            context: s.contextValue,
            tooltip: s.decorations?.tooltip,
            strikeThrough: s.decorations?.strikeThrough,
            faded: s.decorations?.faded,
            hasCommand: !!s.command
          }))
        })),
        accept: sc.acceptInputCommand?.title
      }),
      { sc, groups, setInput },
      () => changed.dispose()
    );
    watch(sc, 'count', reg.change);
    watch(sc, 'quickDiffProvider', reg.change);
    watch(sc, 'acceptInputCommand', reg.change);
    for (const k of ['placeholder', 'enabled', 'visible']) watch(inputBox, k, reg.change);
    sc.dispose = reg.dispose;
    return sc;
  };

  api.comments.createCommentController = (id, label) => {
    const threads = new Set();
    const controller = { id, label };
    const reg = track(
      'comments',
      id,
      () => ({
        label,
        canComment: !!controller.commentingRangeProvider,
        threads: [...threads].map(t => ({
          uri: t.uri.toString(),
          range: t.range,
          label: t.label,
          state: t.state,
          comments: t.comments.map(c => ({
            author: c.author?.name,
            text: typeof c.body === 'string' ? c.body : c.body?.value
          }))
        }))
      }),
      controller,
      () => threads.clear()
    );
    watch(controller, 'commentingRangeProvider', reg.change);
    return Object.assign(controller, {
      dispose: reg.dispose,
      createCommentThread(uri, range, comments) {
        const thread = {
          uri,
          range,
          comments: comments || [],
          canReply: true,
          collapsibleState: 1,
          dispose() {
            threads.delete(thread);
            reg.change();
          }
        };
        for (const key of ['comments', 'range', 'label', 'state']) watch(thread, key, reg.change);
        threads.add(thread);
        reg.change();
        return thread;
      }
    });
  };

  const auth = new Map();
  const sessions = new api.EventEmitter();
  api.authentication.onDidChangeSessions = sessions.event;
  api.authentication.registerAuthenticationProvider = (id, label, provider, options) => {
    if (auth.has(id)) throw new Error('Duplicate authentication provider: ' + id);
    const reg = track(
      'auth',
      id,
      () => ({ label, multiple: !!options?.supportsMultipleAccounts }),
      provider,
      () => {
        auth.delete(id);
        listener?.dispose();
      }
    );
    const listener = provider.onDidChangeSessions?.(() => {
      sessions.fire({ provider: { id, label } });
      send({ kind: 'sessionsChanged', key: reg.key });
    });
    auth.set(id, { provider, owner: owner() });
    return { dispose: reg.dispose };
  };
  async function activateAuth(id) {
    if (auth.has(id)) return;
    const ids = host._activationOwners().events.get('onAuthenticationRequest:' + id) || [];
    await Promise.allSettled(ids.filter(ext => ext !== owner()).map(ext => host._activateExtension(ext)));
  }
  api.authentication.getAccounts = async id => {
    await activateAuth(id);
    const entry = auth.get(id);
    if (!entry) return [];
    const list = (await asOwner(host, entry.owner, () => entry.provider.getSessions(undefined, {}))) || [];
    if (entry !== auth.get(id)) return [];
    return [...new Map(list.map(s => [s.account.id, s.account])).values()];
  };
  api.authentication.getSession = async (id, scopes, opts = {}) => {
    // Capture the exact request before any activation/consent awaits. Never
    // put a raw WWW-Authenticate header or a session token on the event bus.
    const requested = Array.isArray(scopes) ? scopes : scopes?.fallbackScopes;
    if (!Array.isArray(requested) || requested.some(s => typeof s !== 'string')) throw new TypeError('Expected authentication scopes');
    scopes = [...requested];
    opts = { ...opts };
    const account = opts.account ? { id: opts.account.id, label: opts.account.label } : undefined;
    if (account && (typeof account.id !== 'string' || typeof account.label !== 'string')) throw new TypeError('Invalid account');
    const options = account ? { account } : {};
    if (opts.forceNewSession && opts.createIfNone) throw new Error('forceNewSession and createIfNone cannot be combined');
    if (opts.silent && (opts.createIfNone || opts.forceNewSession)) throw new Error('silent cannot be combined with interactive session options');
    await activateAuth(id);
    const entry = auth.get(id);
    if (!entry) return;
    const { provider } = entry;
    const caller = owner();
    if (!caller || entry.owner !== caller) {
      if (opts.silent || await modelRequest({ kind: 'authRequest', caller, provider: id, scopes, account }) !== true) return;
      if (auth.get(id) !== entry) return;
    }
    const list = await asOwner(host, entry.owner, () => provider.getSessions(scopes, options));
    if (auth.get(id) !== entry) return;
    const found = list.find(s => !account || account.id === s.account.id);
    if (found && !opts.forceNewSession) return found;
    if (opts.createIfNone || opts.forceNewSession) {
      const session = await asOwner(host, entry.owner, () => provider.createSession(scopes, options));
      if (auth.get(id) !== entry) throw new Error('Authentication provider was removed');
      if (account && session.account.id !== account.id) throw new Error('Unexpected authentication account');
      return session;
    }
  };

  installEditors(api, host, track);
  const participants = installParticipants(api, host, track, send);
  const discover = installDiscovery(api, host, track, providers);
  const kernels = installKernels(api, host, track);
  function modelRequest(payload, token) {
    const windowId = host._contextStorage?.windowId ?? host._activeWindowId;
    if (!windowId && host._workbenchCommands) return Promise.reject(new Error('No active extension window'));
    if (token?.isCancellationRequested) return Promise.reject(new Error('Cancelled'));
    return new Promise((resolve, reject) => {
      const id = ++next;
      const finish = (value, error) => {
        if (!pending.delete(id)) return;
        clearTimeout(timeout);
        cancel?.dispose();
        if (error) reject(new Error(error));
        else resolve(value);
      };
      const timeout = setTimeout(() => finish(null, 'Language model request timed out'), 180000);
      const cancel = token?.onCancellationRequested(() => {
        send({ kind: 'modelCancel', id, windowId });
        finish(null, 'Cancelled');
      });
      pending.set(id, { windowId, finish });
      send({ kind: 'modelRequest', id, windowId, ...payload });
    });
  }
  let models = [];
  const modelsChanged = new api.EventEmitter();
  const extensionModels = installLanguageModels(api, host, owner, modelRequest, modelsChanged);
  api.lm.onDidChangeChatModels = modelsChanged.event;
  Object.defineProperty(api.lm, 'languageModels', { get: () => models });
  api.lm.selectChatModels = async (selector = {}) => {
    const caller = owner();
    const local = await extensionModels.select(selector.vendor);
    const list = local.length && !host._workbenchCommands ? [] : await modelRequest({ caller });
    const old = models.map(m => m.id).join();
    models = list.map(m => ({
      id: m.id,
      name: m.name,
      vendor: m.provider,
      family: m.id.split('/').pop(),
      version: '',
      maxInputTokens: m.contextWindow || 8192,
      async countTokens(value) {
        return Math.ceil((typeof value === 'string' ? value : JSON.stringify(value)).length / 4);
      },
      async sendRequest(messages, options, token) {
        const text = await modelRequest(
          {
            caller: owner(),
            model: m.id,
            messages: messages.map(message => ({
              role: message.role === 2 ? 'assistant' : 'user',
              content:
                typeof message.content === 'string'
                  ? message.content
                  : message.content.map(p => (typeof p.value === 'string' ? p.value : '')).join('')
            }))
          },
          token
        );
        return {
          text: (async function* () {
            yield text;
          })(),
          stream: (async function* () {
            yield new api.LanguageModelTextPart(text);
          })()
        };
      }
    }));
    models.push(...local);
    if (old !== models.map(m => m.id).join()) modelsChanged.fire();
    return models.filter(model =>
      ['id', 'vendor', 'family', 'version'].every(k => selector[k] === undefined || selector[k] === model[k])
    );
  };
  return {
    forgetWindow(windowId) {
      participants.forgetWindow(windowId);
      for (const request of pending.values()) {
        if (request.windowId === windowId) request.finish(null, 'Window closed');
      }
    },
    accessInformation(extensionId) {
      return {
        onDidChange: modelsChanged.event,
        canSendRequest: model => extensionModels.hasAccess(extensionId, model)
      };
    },
    snapshot: () => [...providers.values()].map(p => p.snapshot()),
    disposeOwner(id) {
      extensionModels.disposeOwner(id);
      for (const p of providers.values()) if (p.owner === id) p.dispose();
    },
    async handle(p) {
      if (p.op === 'modelResponse') {
        const request = pending.get(p.id);
        const windowId = host._contextStorage?.windowId ?? host._activeWindowId;
        if (request && request.windowId === windowId) request.finish(p.value, p.error);
        return;
      }
      if (p.op === 'customEditors') {
        await activateContributions(host, 'onCustomEditor:');
        return [...providers.values()].filter(p => p.kind === 'customEditor').map(p => p.snapshot());
      }
      if (p.op === 'chatParticipants') {
        await activateContributions(host, 'onChatParticipant:');
        return [...providers.values()].filter(p => p.kind === 'participant').map(p => p.snapshot());
      }
      if (p.op === 'discover') return discover(p.kind);
      if (p.op === 'kernels') return kernels.list(providers, p.uri);
      if (p.op === 'cellStatus') return kernels.status(p, providers);
      if (p.op === 'cellStatusOpen') return kernels.openStatus(p, providers);
      if (p.op === 'cellStatusClose') return kernels.closeStatus(p.uri);
      const entry = providers.get(p.key);
      if (!entry) throw new Error('Provider disconnected');
      const expected = {
        chatAsk: 'participant', chatFeedback: 'participant', chatAction: 'participant', chatClose: 'participant',
        customAction: 'customEditor', openCustomEditor: 'customEditor', deserialize: 'serializer',
        timeline: 'timeline',
        timelineOpen: 'timeline',
        mcp: 'mcp',
        mcpResolve: 'mcp',
        original: 'scm', commentRanges: 'comments',
        input: 'scm',
        accept: 'scm',
        open: 'scm',
        sessions: 'auth',
        login: 'auth',
        logout: 'auth',
        run: 'kernel',
        interrupt: 'kernel',
        close: 'kernel'
      };
      if (expected[p.op] !== entry.kind) throw new Error('Invalid provider operation');
      const obj = entry.object;
      if (entry.kind === 'participant') return asOwner(host, entry.owner, () => obj.request(p));
      switch (p.op) {
        case 'customAction':
        case 'openCustomEditor':
        case 'deserialize':
        case 'timeline':
        case 'timelineOpen':
        case 'mcp':
        case 'mcpResolve':
          return asOwner(host, entry.owner, () => obj[p.op](p));
        case 'original':
        case 'commentRanges': {
          const source = new api.CancellationTokenSource();
          const uri = api.Uri.parse(p.uri);
          try {
            if (p.op === 'original') {
              const original = await asOwner(host, entry.owner, () => obj.sc.quickDiffProvider?.provideOriginalResource?.(uri, source.token));
              return original?.toString();
            }
            const doc = await api.workspace.openTextDocument(uri);
            const value = await asOwner(host, entry.owner, () => obj.commentingRangeProvider?.provideCommentingRanges(doc, source.token));
            return { ranges: Array.isArray(value) ? value : value?.ranges ?? [], enableFileComments: !!value?.enableFileComments };
          } finally { source.dispose(); }
        }
        case 'input':
          obj.setInput(p.value);
          return;
        case 'accept':
        case 'open': {
          const group = [...obj.groups].find(g => g.id === p.group);
          const command =
            p.op === 'accept'
              ? obj.sc.acceptInputCommand
              : group?.resourceStates.find(s => s.resourceUri.toString() === p.uri)?.command;
          if (command) await api.commands.executeCommand(command.command, ...(command.arguments || []));
          return;
        }
        case 'sessions':
          return obj.getSessions(p.scopes, p.options);
        case 'login':
          return obj.createSession(p.scopes, p.options);
        case 'logout':
          return obj.removeSession(p.session);
        case 'close':
          return obj.close(p.uri);
        case 'interrupt':
          return obj.interrupt(p.uri);
        case 'run':
          return obj.run(p);
        default:
          throw new Error('Unknown provider operation');
      }
    }
  };
}

module.exports = { install };

// Keep live edit callbacks, provider backups and document contents in the
// worker. The desktop receives dirty state and command availability only.
function editableDocument(api, host, provider, document, panel, registration, storage, slot, restored, reopen) {
  const undo = [], redo = [];
  const owner = host._activationContext.getStore()?.id;
  const windowId = panel._windowId;
  const lifetime = new api.CancellationTokenSource();
  let revision = {}, saved = restored ? undefined : revision;
  let timer, backup, updating = false, disposed = false;
  let tail = Promise.resolve();
  const queue = operation => {
    const result = tail.then(() => {
      if (disposed) throw new api.CancellationError();
      return asOwner(host, owner, operation);
    });
    tail = result.catch(() => {});
    return result;
  };
  function publish() {
    if (disposed) return;
    host.emit('event', { type: 'customDocument', key: registration.key, windowId, panelId: panel._panelId,
      uri: document.uri.toString(), dirty: saved !== revision, canUndo: undo.length > 0, canRedo: redo.length > 0 });
  }
  async function replaceBackup(next) {
    const old = backup;
    await storage.workspaceState.update(slot, next?.id);
    backup = next;
    if (old && old.id !== next?.id) old.delete();
  }
  function changed() {
    publish();
    clearTimeout(timer);
    if (disposed || !storage || !provider.backupCustomDocument) return;
    if (saved === revision) {
      void queue(() => replaceBackup(undefined)).catch(() => {});
      return;
    }
    const expected = revision;
    timer = setTimeout(() => {
      void queue(async () => {
        if (revision !== expected || saved === revision) return;
        const dir = storage.folder('workspace');
        if (!dir) return;
        const destination = api.Uri.file(require('node:path').join(dir, 'backup-' + crypto.randomUUID()));
        const next = await provider.backupCustomDocument(document, { destination }, lifetime.token);
        if (expected !== revision || disposed || saved === revision) next.delete();
        else await replaceBackup(next);
      }).catch(() => { if (!disposed) host.emit('event', { type: 'showMessage', severity: 'warn', message: 'Custom document backup failed' }); });
    }, 1000);
  }
  const listener = provider.onDidChangeCustomDocument(event => {
    if (event.document !== document || disposed || updating) return;
    const before = revision;
    revision = {};
    redo.length = 0;
    if (event.undo && event.redo) undo.push({ event, before, after: revision });
    else undo.length = 0;
    changed();
  });
  publish();
  return {
    windowId,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      listener.dispose();
      lifetime.cancel();
      lifetime.dispose();
    },
    run({ action, destination }) {
      return queue(async () => {
        if (action === 'undo' || action === 'redo') {
          const back = action === 'undo';
          const from = back ? undo : redo;
          const item = from.at(-1);
          if (!item) return false;
          updating = true;
          try { await item.event[action](); } finally { updating = false; }
          from.pop();
          (back ? redo : undo).push(item);
          revision = back ? item.before : item.after;
          changed();
          return true;
        }
        const token = lifetime.token;
        const start = revision;
        const move = action === 'saveAs' && destination !== document.uri.toString();
        if (action === 'revert') {
          await provider.revertCustomDocument(document, token);
          undo.length = redo.length = 0;
          revision = saved = {};
        } else if (move) {
          const target = api.Uri.parse(destination, true);
          await provider.saveCustomDocumentAs(document, target, token);
          if (disposed || revision !== start) return false;
          await reopen(target.toString());
        } else if (action === 'save' || action === 'saveAs') {
          await provider.saveCustomDocument(document, token);
        } else throw new Error('Invalid custom document action');
        if (disposed) return false;
        if (action !== 'revert') saved = start;
        if (revision === saved) {
          clearTimeout(timer);
          if (storage) await replaceBackup(undefined);
        }
        publish();
        if (move && revision === saved) panel.dispose();
        return true;
      });
    }
  };
}

function installEditors(api, host, track) {
  if (!api.window) return;
  const editors = new Map();
  host._customEditorProviders = editors;
  const serializers = new Map();
  const register = (kind, id, provider, options) => {
    const map = kind === 'serializer' ? serializers : editors;
    if (map.has(id)) throw new Error('Duplicate ' + kind + ': ' + id);
    const owner = host._activationContext.getStore()?.id;
    const pending = new Set();
    const documents = new Map();
    const ops = {
      async customAction(p) {
        const session = documents.get(p.panelId);
        if (!session || session.windowId !== (host._contextStorage.windowId ?? host._activeWindowId)) throw new Error('Custom document unavailable');
        return session.run(p);
      },
      async deserialize({ panelId, title, state, options }) {
        if (!panelId?.startsWith('revived.') || host._webviewPanels?.has(panelId)) throw new Error('Invalid panel handle');
        const panel = host._createWebviewPanel(id, title, 1, options, panelId);
        try { await provider.deserializeWebviewPanel(panel, state); }
        catch (error) { panel.dispose(); throw error; }
      },
      async openCustomEditor({ uri }) {
        const resource = api.Uri.parse(uri);
        const source = new api.CancellationTokenSource();
        pending.add(source);
        let document, panel;
        const release = () => {
          if (panel) {
            documents.get(panel._panelId)?.dispose();
            documents.delete(panel._panelId);
          }
          const current = document;
          document = undefined;
          current?.dispose();
        };
        try {
          const isText = typeof provider.resolveCustomTextEditor === 'function';
          const text = isText ? await api.workspace.openTextDocument(resource) : undefined;
          const editable = !isText && typeof provider.onDidChangeCustomDocument === 'function';
          const storage = editable && owner ? host._contextStorage.storage(owner) : undefined;
          const slot = JSON.stringify(['sidex.customBackup', id, uri]);
          const backupId = storage?.workspaceState.get(slot);
          if (!isText) document = await provider.openCustomDocument(resource, { backupId }, source.token);
          if (source.token.isCancellationRequested) throw new api.CancellationError();
          panel = api.window.createWebviewPanel(id, resource.path.split('/').pop() || id, 1, options?.webviewOptions);
          panel.onDidDispose(() => {
            if (pending.has(source)) source.cancel();
            release();
          });
          if (editable) {
            documents.set(panel._panelId, editableDocument(api, host, provider, document, panel, registration,
              storage, slot, backupId, uri => ops.openCustomEditor({ uri })));
          }
          if (isText) await provider.resolveCustomTextEditor(text, panel, source.token);
          else await provider.resolveCustomEditor(document, panel, source.token);
        } catch (error) {
          panel?.dispose();
          release();
          throw error;
        } finally {
          pending.delete(source);
          source.dispose();
        }
      }
    };
    const registration = track(kind, id, () => ({ owner }), ops, () => {
      map.delete(id);
      for (const source of pending) source.cancel();
      for (const doc of documents.values()) doc.dispose();
      documents.clear();
    });
    map.set(id, provider);
    return { dispose: registration.dispose };
  };
  api.window.registerWebviewPanelSerializer = (id, serializer) => register('serializer', id, serializer);
  api.window.registerCustomEditorProvider = (id, provider, options) => register('customEditor', id, provider, options);
}

// Only user-visible text and opaque button handles cross the window boundary.
// Model access still goes through the same per-request confirmation as api.lm.
function installParticipants(api, host, track, send) {
  const participants = new Map();
  let handle = 0;
  api.chat ??= {};
  api.chat.createChatParticipant = (id, handler) => {
    if (participants.has(id)) throw new Error('Duplicate chat participant: ' + id);
    const owner = host._activationContext?.getStore()?.id;
    const feedback = new api.EventEmitter();
    const sessions = new Map();
    const close = key => {
      const state = sessions.get(key);
      sessions.delete(key);
      state?.active?.cancel();
    };
    const participant = {
      id, requestHandler: handler, onDidReceiveFeedback: feedback.event,
      dispose() { reg.dispose(); }
    };
    const ops = {
      forgetWindow(windowId) {
        for (const [key, state] of sessions) if (state.windowId === windowId) close(key);
      },
      async request(p) {
        const windowId = host._contextStorage?.windowId ?? host._activeWindowId;
        const key = JSON.stringify([windowId, p.session]);
        if (p.op === 'chatClose') return close(key);
        const state = sessions.get(key) ?? { windowId, history: [], buttons: new Map() };
        if (state.active) throw new Error('Chat request in progress');
        if (p.op === 'chatFeedback') {
          if (!state.result) throw new Error('No chat result');
          const kind = p.helpful ? api.ChatResultFeedbackKind.Helpful : api.ChatResultFeedbackKind.Unhelpful;
          feedback.fire({ result: state.result, kind });
          return;
        }
        if (p.op === 'chatAction') {
          const command = state.buttons.get(p.handle);
          if (!command) throw new Error('Chat action expired');
          await api.commands.executeCommand(command.command, ...(command.arguments ?? []));
          return;
        }
        if (!p.prompt?.trim() || !p.model) throw new Error('A prompt and selected model are required');
        const source = new api.CancellationTokenSource();
        const token = source.token;
        const cancelled = new Promise((_, reject) => token.onCancellationRequested(() => reject(new Error('Cancelled'))));
        state.active = source;
        state.buttons.clear();
        sessions.set(key, state);
        const parts = [];
        let open = true;
        function push(part) {
          if (!open || token.isCancellationRequested) throw new Error('Chat response stream closed');
          if (part instanceof api.ChatResponseProgressPart) {
            send({ kind: 'chatProgress', windowId, session: p.session, message: part.value });
          } else parts.push(part);
        }
        const stream = {
          push,
          markdown: value => push(new api.ChatResponseMarkdownPart(value)),
          anchor: (value, title) => push(new api.ChatResponseAnchorPart(value, title)),
          reference: (value, icon) => push(new api.ChatResponseReferencePart(value, icon)),
          filetree: (value, base) => push(new api.ChatResponseFileTreePart(value, base)),
          button: command => push(new api.ChatResponseCommandButtonPart(command)),
          progress: value => push(new api.ChatResponseProgressPart(value))
        };
        try {
          const [model] = await Promise.race([api.lm.selectChatModels({ id: p.model }), cancelled]);
          if (!model) throw api.LanguageModelError.NotFound(p.model);
          const request = { model, prompt: p.prompt, command: p.command, references: [], toolReferences: [], toolInvocationToken: {} };
          const context = { history: state.history.slice() };
          const result = (await Promise.race([participant.requestHandler(request, context, stream, token), cancelled])) ?? {};
          open = false;
          if (token.isCancellationRequested) throw new Error('Cancelled');
          const followups = await Promise.race([
            participant.followupProvider?.provideFollowups(result, context, token), cancelled
          ]);
          if (token.isCancellationRequested) throw new Error('Cancelled');
          const visible = result.errorDetails?.responseIsFiltered ? [] : parts;
          state.result = result;
          state.history.push(
            new api.ChatRequestTurn(p.prompt, p.command, [], id, []),
            new api.ChatResponseTurn(visible.filter(part => !(part instanceof api.ChatResponseReferencePart)), result, id, p.command)
          );
          const actions = [];
          const tree = items => items.map(item => item.name + (item.children ? '/\n' + tree(item.children) : '')).join('\n');
          const text = visible.map(part => {
            if (part instanceof api.ChatResponseCommandButtonPart) {
              state.buttons.set(++handle, part.value);
              actions.push({ handle, title: part.value.title });
              return '';
            }
            if (part instanceof api.ChatResponseMarkdownPart) return part.value.value;
            if (part instanceof api.ChatResponseFileTreePart) return '\n' + tree(part.value) + '\n';
            const uri = part.value.uri ?? part.value;
            return '\n' + (part.title ? part.title + ' ' : '') + uri.toString() + '\n';
          }).join('');
          return {
            text: text + (result.errorDetails ? '\n' + result.errorDetails.message : ''), actions,
            followups: (followups ?? []).filter(f => !f.participant || f.participant === id)
              .map(({ prompt, label, command }) => ({ prompt, label, command }))
          };
        } finally {
          state.active = undefined;
          open = false;
          source.dispose();
        }
      }
    };
    const reg = track('participant', id, () => ({ owner }), ops, () => {
      participants.delete(id);
      for (const key of sessions.keys()) close(key);
      feedback.dispose();
    });
    participants.set(id, ops);
    return participant;
  };
  return { forgetWindow(windowId) { for (const ops of participants.values()) ops.forgetWindow(windowId); } };
}

function installKernels(api, host, track) {
  const running = new Map();
  const selected = new Map();
  const controllers = new Set();
  const jobs = new Map();
  function cancelCells(ctrl, uri) {
    for (const [cell, op] of running) {
      if (op.ctrl !== ctrl || cell.notebook.uri.toString() !== uri) continue;
      op.source.cancel();
      op.end(false);
    }
  }
  api.notebooks.createNotebookController = (id, notebookType, label, handler) => {
    const identity = JSON.stringify([host._activationContext?.getStore()?.id, id]);
    if (controllers.has(identity)) throw new Error('Duplicate notebook controller: ' + id);
    controllers.add(identity);
    const preferred = new Set();
    const changed = new api.EventEmitter();
    const ops = {
      preferred: uri => preferred.has(uri),
      async run(params) {
        const { uri } = params;
        if (jobs.has(uri)) throw new Error('Notebook already executing');
        let rejectJob;
        const interrupted = new Promise((_, reject) => {
          rejectJob = reject;
        });
        const job = { ctrl, cancel: () => rejectJob(new Error('Notebook execution interrupted')) };
        jobs.set(uri, job);
        const timeout = setTimeout(job.cancel, 295000);
        try {
          return await Promise.race([ops.execute(params, job), interrupted]);
        } catch (error) {
          cancelCells(ctrl, uri);
          throw error;
        } finally {
          clearTimeout(timeout);
          jobs.delete(uri);
        }
      },
      async execute({ uri, cells, index, metadata }, job) {
        const doc = await host._openWorkbenchNotebook(uri, notebookType, { cells, metadata });
        if (jobs.get(uri) !== job) throw new Error('Execution interrupted');
        if (!ctrl.executeHandler) throw new Error('Kernel has no execution handler');
        if (selected.get(uri)?.doc !== doc || selected.get(uri)?.ctrl !== ctrl) {
          const old = selected.get(uri);
          if (old) old.changed.fire({ notebook: old.doc, selected: false });
          selected.set(uri, { doc, ctrl, changed });
          changed.fire({ notebook: doc, selected: true });
        }
        const cell = doc.cellAt(index);
        if (cell.kind !== 2 || cell.index !== index) throw new Error('Invalid code cell');
        await ctrl.executeHandler([cell], doc, ctrl);
        const active = running.get(cell);
        if (active) await active.done;
        return {
          order: cell.executionSummary?.executionOrder,
          success: cell.executionSummary?.success,
          outputs: cell.outputs.map(output =>
            output.items.map(item => ({
              mime: item.mime,
              value: Buffer.from(item.data).toString(item.mime.startsWith('image/') ? 'base64' : 'utf8')
            }))
          )
        };
      },
      async interrupt(uri) {
        if (jobs.get(uri)?.ctrl === ctrl) jobs.get(uri).cancel();
        cancelCells(ctrl, uri);
        if (selected.get(uri)?.ctrl === ctrl) await ctrl.interruptHandler?.(selected.get(uri).doc);
      },
      close(uri) {
        preferred.delete(uri);
        if (selected.get(uri)?.ctrl !== ctrl) return;
        if (jobs.get(uri)?.ctrl === ctrl) jobs.get(uri).cancel();
        cancelCells(ctrl, uri);
        const { doc } = selected.get(uri);
        selected.delete(uri);
        changed.fire({ notebook: doc, selected: false });
        host._closeWorkbenchNotebook?.(doc.uri.toString());
      }
    };
    const reg = track(
      'kernel',
      id,
      () => ({ label: ctrl.label, notebookType }),
      ops,
      () => {
        controllers.delete(identity);
        preferred.clear();
        for (const op of running.values())
          if (op.ctrl === ctrl) {
            op.source.cancel();
            op.end(false);
          }
        for (const job of jobs.values()) if (job.ctrl === ctrl) job.cancel();
        for (const uri of selected.keys()) ops.close(uri);
        changed.dispose();
      }
    );
    const ctrl = {
      id,
      notebookType,
      label,
      executeHandler: handler,
      supportsExecutionOrder: false,
      onDidChangeSelectedNotebooks: changed.event,
      dispose: reg.dispose,
      updateNotebookAffinity(notebook, affinity) {
        if (notebook.notebookType !== notebookType) return;
        const uri = notebook.uri.toString();
        if (affinity === api.NotebookControllerAffinity.Preferred) preferred.add(uri);
        else preferred.delete(uri);
        reg.change();
      },
      createNotebookCellExecution(cell) {
        if (running.has(cell)) throw new Error('Cell already executing');
        const source = new api.CancellationTokenSource();
        let complete;
        const done = new Promise(resolve => {
          complete = resolve;
        });
        const update = (target, outputs) => {
          if (running.get(cell)?.source !== source) throw new Error('Cell execution has ended');
          target.outputs = outputs;
          host._notebookOutputsChanged?.(target);
        };
        const list = value => (Array.isArray(value) ? value : [value]);
        const replaceItems = (items, output) => {
          if (running.get(cell)?.source !== source) throw new Error('Cell execution has ended');
          if (!cell.outputs.includes(output)) throw new Error('Output no longer exists');
          output.items = items;
          update(cell, [...cell.outputs]);
        };
        const execution = {
          cell,
          token: source.token,
          start(startTime) {
            cell.executionSummary = { timing: { startTime } };
            host._notebookExecutionChanged?.(cell);
          },
          end(success, endTime) {
            if (running.get(cell)?.source !== source) return;
            cell.executionSummary = {
              success,
              executionOrder: execution.executionOrder,
              timing: { ...cell.executionSummary?.timing, endTime }
            };
            host._notebookExecutionChanged?.(cell);
            running.delete(cell);
            source.dispose();
            complete();
          },
          async clearOutput(target = cell) {
            update(target, []);
          },
          async replaceOutput(output, target = cell) {
            update(target, [...list(output)]);
          },
          async appendOutput(output, target = cell) {
            update(target, [...target.outputs, ...list(output)]);
          },
          async replaceOutputItems(items, output) {
            replaceItems([...list(items)], output);
          },
          async appendOutputItems(items, output) {
            replaceItems([...output.items, ...list(items)], output);
          }
        };
        running.set(cell, { ctrl, source, end: execution.end, done });
        return execution;
      }
    };
    return ctrl;
  };
  const statuses = new Map();
  let nextHandle = 0;
  api.notebooks.registerNotebookCellStatusBarItemProvider = (type, provider) => {
    const reg = track('cellStatus', type, () => ({ notebookType: type }), provider, () => {
      subscription?.dispose();
      for (const { commands } of statuses.values()) {
        for (const [handle, entry] of commands) if (entry.key === reg.key) commands.delete(handle);
      }
    });
    const subscription = provider.onDidChangeCellStatusBarItems?.(reg.change);
    return { dispose: reg.dispose };
  };
  function release(uri) {
    const state = statuses.get(uri);
    if (!state) return;
    state.source.cancel();
    state.source.dispose();
    statuses.delete(uri);
  }
  return {
    async status({ uri, cells, metadata, indices }, providers) {
      if (jobs.has(uri)) return [];
      const type = 'jupyter-notebook';
      const matches = [...providers].filter(([, entry]) => entry.kind === 'cellStatus' && entry.snapshot().notebookType === type);
      release(uri);
      if (!matches.length) return [];
      const source = new api.CancellationTokenSource();
      const commands = new Map();
      statuses.set(uri, { source, commands });
      const doc = await host._openWorkbenchNotebook(uri, type, { cells, metadata });
      const visible = indices.filter(index => Number.isInteger(index) && index >= 0 && index < doc.cellCount);
      const results = await Promise.allSettled(matches.flatMap(([key, entry]) => visible.map(async index => {
        if (source.token.isCancellationRequested) return [];
        const cell = doc.cellAt(index);
        const items = await asOwner(host, entry.owner, () => entry.object.provideCellStatusBarItems(cell, source.token));
        if (!items || source.token.isCancellationRequested || !providers.has(key)) return [];
        return [items].flat().map(({ text, alignment, priority, tooltip, command, accessibilityInformation }) => {
          const handle = command ? ++nextHandle : undefined;
          if (command) commands.set(handle, { key, command });
          return { index, text, alignment, priority, handle, tooltip: tooltip?.value ?? tooltip, ariaLabel: accessibilityInformation?.label };
        });
      })));
      return results.flatMap(value => value.status === 'fulfilled' ? value.value : []);
    },
    async openStatus({ uri, handle }, providers) {
      const item = statuses.get(uri)?.commands.get(handle);
      const provider = providers.get(item?.key);
      if (!provider) throw new Error('Cell status action is unavailable');
      const cmd = item.command;
      await asOwner(host, provider.owner, () => typeof cmd === 'string'
        ? api.commands.executeCommand(cmd)
        : api.commands.executeCommand(cmd.command, ...(cmd.arguments ?? [])));
    },
    closeStatus(uri) {
      release(uri);
      if (!selected.has(uri) && !jobs.has(uri)) host._closeWorkbenchNotebook?.(uri);
    },
    async list(providers, uri) {
      const event = 'onNotebook:jupyter-notebook';
      const owners = host._activationOwners().events.get(event) ?? [];
      await Promise.allSettled([...owners].map(id => host._activateExtension(id)));
      return [...providers.values()]
        .filter(p => p.kind === 'kernel')
        .map(p => p.object.preferred(uri) ? { ...p.snapshot(), preferred: true } : p.snapshot())
        .filter(p => p.notebookType === 'jupyter-notebook')
        .sort((a, b) => Number(!!b.preferred) - Number(!!a.preferred));
    }
  };
}

// Commands and MCP credentials must stay in the worker. The workbench only
// receives labels and opaque, short-lived handles for items it can select.
function installDiscovery(api, host, track, providers) {
  const ids = new Set();
  let sequence = 0;
  function register(kind, id, label, schemes, provider, changed) {
    const identity = kind + ':' + id;
    if (ids.has(identity)) throw new Error('Duplicate provider: ' + identity);
    const handles = new Map();
    const source = new api.CancellationTokenSource();
    const { token } = source;
    function remember(value) {
      if (handles.size >= 4096) handles.delete(handles.keys().next().value);
      const handle = ++sequence;
      handles.set(handle, value);
      return handle;
    }
    function lookup(handle) {
      const value = handles.get(handle);
      if (!value) throw new Error('This item has changed. Refresh the list.');
      return value;
    }
    const summarize = server => ({
      label: server.label,
      transport: server.uri ? 'HTTP' : 'stdio',
      version: server.version
    });
    const ops = {
      async timeline(p) {
        const options = { cursor: p.cursor, limit: 100, triggerKind: api.TimelineTriggerKind.Invoke };
        let page;
        if (schemes) {
          const uri = api.Uri.parse(p.uri);
          if (!schemes.includes('*') && !schemes.includes(uri.scheme)) throw new Error('Unsupported timeline scheme');
          page = await provider.provideTimeline(uri, options, token);
        } else page = await provider.provideWorkspaceTimeline(options, token);
        return {
          cursor: page?.cursor ?? page?.paging?.cursor,
          items: (page?.items ?? []).map(item => ({
            label: item.label, resourceUri: item.resourceUri?.toString(), timestamp: item.timestamp,
            description: item.description, handle: item.command && remember(item.command)
          }))
        };
      },
      async timelineOpen(p) {
        const cmd = lookup(p.handle);
        await api.commands.executeCommand(cmd.command, ...(cmd.arguments ?? []));
      },
      async mcp() {
        const servers = await provider.provideMcpServerDefinitions(token);
        return (servers ?? []).map(server => ({ ...summarize(server), handle: remember(server) }));
      },
      async mcpResolve(p) {
        const server = lookup(p.handle);
        const result = provider.resolveMcpServerDefinition ? await provider.resolveMcpServerDefinition(server, token) : server;
        if (!result) throw new Error('Server definition unavailable');
        return summarize(result);
      }
    };
    const reg = track(kind, id, () => ({ label, schemes }), ops, () => {
      ids.delete(identity);
      subscription?.dispose();
      source.cancel();
      source.dispose();
      handles.clear();
    });
    ids.add(identity);
    const subscription = changed?.(() => {
      handles.clear();
      reg.change();
    });
    return { dispose: reg.dispose };
  }

  api.workspace ??= {};
  api.workspace.registerTimelineProvider = (id, label, scheme, provider) => {
    if (scheme === undefined && label && typeof label === 'object') {
      return register('timeline', label.id, label.label, [id].flat(), label, label.onDidChange);
    }
    return register('timeline', id, label, [scheme].flat(), provider, provider.onDidChangeTimeline);
  };
  api.workspace.registerWorkspaceTimelineProvider = (id, label, provider) =>
    register('timeline', id, label, undefined, provider, provider.onDidChangeWorkspaceTimeline);
  api.lm.registerMcpServerDefinitionProvider = (id, provider) =>
    register('mcp', id, id, undefined, provider, provider.onDidChangeMcpServerDefinitions);

  return async kind => {
    if (kind !== 'timeline' && kind !== 'mcp') throw new Error('Invalid discovery request');
    await activateContributions(host, kind === 'timeline' ? 'onView:timeline' : 'onMcpCollection:');
    return [...providers.values()].filter(p => p.kind === kind).map(p => p.snapshot());
  };
}

async function activateContributions(host, prefix, exact = false) {
  const ids = new Set();
  for (const [event, owners] of host._activationOwners?.().events ?? []) {
    if (exact ? event === prefix : event.startsWith(prefix)) {
      for (const id of owners) if (id !== host._activationContext?.getStore()?.id) ids.add(id);
    }
  }
  await Promise.allSettled([...ids].map(id => host._activateExtension(id)));
}

function asOwner(host, owner, run) {
  return owner && host._activationContext?.run ? host._activationContext.run({ id: owner }, run) : run();
}

// Produce replayable independent text and full-part streams from a provider's
// single progress callback. Retain parts only for the lifetime of the response.
function chatResponse(api, invoke, token) {
  const parts = [];
  let signal = Promise.withResolvers();
  let done = false;
  let error;
  function notify() {
    signal.resolve();
    signal = Promise.withResolvers();
  }
  function finish(reason) {
    if (done) return;
    error = reason;
    done = true;
    cancel?.dispose();
    notify();
  }
  const cancel = token.onCancellationRequested(() => finish(new api.CancellationError()));
  Promise.resolve().then(() => invoke({ report(part) {
    if (done) return;
    parts.push(part);
    notify();
  } })).then(() => finish(), finish);
  async function* read(text) {
    let cursor = 0;
    while (true) {
      while (cursor < parts.length) {
        const part = parts[cursor++];
        if (!text) yield part;
        else if (part instanceof api.LanguageModelTextPart) yield part.value;
      }
      if (error) throw error;
      if (done) return;
      await signal.promise;
    }
  }
  return { text: read(true), stream: read(false) };
}

function installLanguageModels(api, host, owner, modelRequest, changed) {
  const identities = new WeakMap();
  const tools = new Map();
  const providers = new Map();
  const noCancel = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  function check(token) {
    if (token.isCancellationRequested) throw new api.CancellationError();
  }
  function register(map, id, provider) {
    if (map.has(id)) throw new Error('Already registered: ' + id);
    const entry = { provider, owner: owner(), dispose() {
      if (map.get(id) !== entry) return;
      map.delete(id);
      subscription?.dispose();
      if (map === providers) changed.fire();
    } };
    const subscription = provider.onDidChangeLanguageModelChatInformation?.(() => changed.fire());
    map.set(id, entry);
    if (map === providers) changed.fire();
    return { dispose: entry.dispose };
  }

  async function consent(entry, id, detail, token) {
    check(token);
    const allowed = await modelRequest({ kind: 'toolRequest', caller: owner(), provider: entry.owner, name: id, detail }, token);
    if (allowed !== true) throw api.LanguageModelError.NoPermissions('Not authorized: ' + id);
    check(token);
  }
  Object.defineProperty(api.lm, 'tools', { get() {
    const result = new Map();
    for (const ext of host._extensions?.values() ?? []) {
      const contributed = ext.manifest.contributes?.languageModelTools;
      if (!Array.isArray(contributed)) continue;
      for (const tool of contributed) result.set(tool.name, {
        name: tool.name, description: tool.modelDescription || tool.description || '', inputSchema: tool.inputSchema, tags: tool.tags ?? []
      });
    }
    for (const name of tools.keys()) if (!result.has(name)) result.set(name, { name, description: '', tags: [], inputSchema: undefined });
    return structuredClone([...result.values()]);
  } });
  api.lm.registerTool = (name, tool) => register(tools, name, tool);
  api.lm.invokeTool = async (name, options, token = noCancel) => {
    check(token);
    if (!tools.has(name)) await activateContributions(host, 'onLanguageModelTool:' + name, true);
    const entry = tools.get(name);
    if (!entry) throw api.LanguageModelError.NotFound(name);
    if (!owner() || entry.owner !== owner()) await consent(entry, name, '允许将本次工具输入发送给目标扩展？', token);
    if (tools.get(name) !== entry) throw api.LanguageModelError.NotFound(name);
    const info = await asOwner(host, entry.owner, () => entry.provider.prepareInvocation?.({ input: options.input }, token));
    const messages = info?.confirmationMessages;
    if (messages) await consent(entry, name, messages.title + '\n' + (messages.message?.value ?? messages.message), token);
    check(token);
    if (tools.get(name) !== entry) throw api.LanguageModelError.NotFound(name);
    return asOwner(host, entry.owner, () => entry.provider.invoke(options, token));
  };
  api.lm.registerLanguageModelChatProvider = (vendor, provider) => register(providers, vendor, provider);
  api.lm.registerChatModelProvider = api.lm.registerLanguageModelChatProvider;
  function wrap(vendor, entry, info) {
    const { id, name, family, version, maxInputTokens, capabilities } = info;
    async function authorize(token) {
      if (providers.get(vendor) !== entry) throw api.LanguageModelError.NotFound(id);
      if (!owner() || owner() !== entry.owner) await consent(entry, name, '允许向此扩展提供的模型发送输入？', token);
      check(token);
      if (providers.get(vendor) !== entry) throw api.LanguageModelError.NotFound(id);
    }
    const model = {
      id, name, vendor, family, version, maxInputTokens, capabilities,
      async countTokens(text, token = noCancel) {
        await authorize(token);
        return asOwner(host, entry.owner, () => entry.provider.provideTokenCount(info, text, token));
      },
      async sendRequest(messages, options = {}, token = noCancel) {
        await authorize(token);
        const opts = { ...options, toolMode: options.toolMode ?? api.LanguageModelChatToolMode.Auto };
        return chatResponse(api, progress => asOwner(host, entry.owner,
          () => entry.provider.provideLanguageModelChatResponse(info, messages, opts, progress, token)), token);
      }
    };
    identities.set(model, entry);
    return model;
  }
  return {
    hasAccess(extensionId, model) {
      // SideX asks for one-shot consent, so cross-extension access is never persisted.
      const entry = identities.get(model);
      return entry && entry === providers.get(model.vendor) && entry.owner === extensionId ? true : undefined;
    },
    async select(vendor) {
      await activateContributions(host, 'onLanguageModelChatProvider:' + (vendor ?? ''), vendor !== undefined);
      const entries = [...providers].filter(([name]) => !vendor || vendor === name);
      const lists = await Promise.allSettled(entries.map(async ([name, entry]) => {
        const info = await asOwner(host, entry.owner, () =>
          entry.provider.provideLanguageModelChatInformation({ silent: true }, noCancel));
        return providers.get(name) === entry ? (info ?? []).map(model => wrap(name, entry, model)) : [];
      }));
      // A broken extension must not make the user's other models unavailable.
      return lists.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    },
    disposeOwner(id) {
      for (const item of [...tools.values(), ...providers.values()]) if (item.owner === id) item.dispose();
    }
  };
}
