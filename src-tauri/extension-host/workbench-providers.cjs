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
    watch(sc, 'acceptInputCommand', reg.change);
    for (const k of ['placeholder', 'enabled', 'visible']) watch(inputBox, k, reg.change);
    sc.dispose = reg.dispose;
    return sc;
  };

  api.comments.createCommentController = (id, label) => {
    const threads = new Set();
    const reg = track(
      'comments',
      id,
      () => ({
        label,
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
      threads,
      () => threads.clear()
    );
    return {
      id,
      label,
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
    };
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
    const list = (await auth.get(id)?.provider.getSessions(undefined)) || [];
    return [...new Map(list.map(s => [s.account.id, s.account])).values()];
  };
  api.authentication.getSession = async (id, scopes, opts = {}) => {
    await activateAuth(id);
    const entry = auth.get(id);
    if (!entry) return;
    const { provider } = entry;
    const caller = owner();
    if (!caller || entry.owner !== caller) {
      if (opts.silent || !(await modelRequest({ kind: 'authRequest', caller, provider: id, scopes }))) return;
      if (auth.get(id) !== entry) return;
    }
    const list = await provider.getSessions(scopes, opts);
    const found = list.find(s => !opts.account || opts.account.id === s.account.id);
    if (found && !opts.forceNewSession) return found;
    if (opts.createIfNone || opts.forceNewSession) return provider.createSession(scopes, opts);
  };

  const kernels = installKernels(api, host, track);
  function modelRequest(payload, token) {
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
        send({ kind: 'modelCancel', id, windowId: host._activeWindowId });
        finish(null, 'Cancelled');
      });
      pending.set(id, finish);
      send({ kind: 'modelRequest', id, windowId: host._activeWindowId, ...payload });
    });
  }
  let models = [];
  const modelsChanged = new api.EventEmitter();
  api.lm.onDidChangeChatModels = modelsChanged.event;
  Object.defineProperty(api.lm, 'languageModels', { get: () => models });
  api.lm.selectChatModels = async (selector = {}) => {
    const caller = owner();
    const list = await modelRequest({ caller });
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
    if (old !== models.map(m => m.id).join()) modelsChanged.fire();
    return models.filter(model =>
      ['id', 'vendor', 'family', 'version'].every(k => selector[k] === undefined || selector[k] === model[k])
    );
  };
  return {
    snapshot: () => [...providers.values()].map(p => p.snapshot()),
    disposeOwner(id) {
      for (const p of providers.values()) if (p.owner === id) p.dispose();
    },
    async handle(p) {
      if (p.op === 'modelResponse') {
        pending.get(p.id)?.(p.value, p.error);
        return;
      }
      if (p.op === 'kernels') return kernels.list(providers);
      const entry = providers.get(p.key);
      if (!entry) throw new Error('Provider disconnected');
      const expected = {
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
      switch (p.op) {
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

function installKernels(api, host, track) {
  const running = new Map();
  const selected = new Map();
  const jobs = new Map();
  function cancelCells(ctrl, uri) {
    for (const [cell, op] of running) {
      if (op.ctrl !== ctrl || cell.notebook.uri.toString() !== uri) continue;
      op.source.cancel();
      op.end(false);
    }
  }
  api.notebooks.createNotebookController = (id, notebookType, label, handler) => {
    const changed = new api.EventEmitter();
    const ops = {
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
          if (!cell.outputs.includes(output)) throw new Error('Output no longer exists');
          output.items = items;
          update(cell, [...cell.outputs]);
        };
        const execution = {
          cell,
          token: source.token,
          start(startTime) {
            cell.executionSummary = { timing: { startTime } };
          },
          end(success, endTime) {
            if (running.get(cell)?.source !== source) return;
            cell.executionSummary = {
              success,
              executionOrder: execution.executionOrder,
              timing: { ...cell.executionSummary?.timing, endTime }
            };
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
            replaceItems(items, [...items], output);
          },
          async appendOutputItems(items, output) {
            replaceItems([...output.items, ...items], output);
          }
        };
        running.set(cell, { ctrl, source, end: execution.end, done });
        return execution;
      }
    };
    return ctrl;
  };
  return {
    async list(providers) {
      const event = 'onNotebook:jupyter-notebook';
      const owners = host._activationOwners().events.get(event) ?? [];
      await Promise.allSettled([...owners].map(id => host._activateExtension(id)));
      return [...providers.values()]
        .map(p => p.snapshot())
        .filter(p => p.kind === 'kernel' && p.notebookType === 'jupyter-notebook');
    }
  };
}
