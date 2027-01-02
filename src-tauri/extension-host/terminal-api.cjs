'use strict';

// Keep mutators in the workbench's existing environment service so process
// creation, shell integration, persistence and uninstall follow its policy.
function environmentCollections(api, host) {
  const windows = new Map();
  const windowId = () => host._contextStorage.windowId;
  function initialize(params) {
    const id = windowId();
    const key = JSON.stringify([params.workspaceId, params.profileId]);
    if (windows.get(id)?.key === key) return;
    const collections = new Map();
    for (const [owner, entries, descriptions] of params.environmentVariableCollections ?? []) {
      collections.set(owner, { map: new Map(entries), descriptions: new Map(descriptions), persistent: true });
    }
    windows.set(id, { key, collections });
  }

  function create(owner) {
    function state() {
      if (!windows.has(windowId())) initialize({});
      const { collections } = windows.get(windowId());
      if (!collections.has(owner)) collections.set(owner, { map: new Map(), descriptions: new Map(), persistent: true });
      return collections.get(owner);
    }
    function publish() {
      const { map, descriptions, persistent } = state();
      host.emit('event', {
        type: 'terminalEnvironment', windowId: windowId(), extensionIdentifier: owner,
        persistent, collection: [...map], description: [...descriptions]
      });
    }
    const scoped = new Map();
    function getScoped(scope) {
      const folder = scope?.workspaceFolder;
      const scopeKey = folder?.uri.toString() ?? '';
      if (scoped.has(scopeKey)) return scoped.get(scopeKey);
      const key = variable => scopeKey ? variable + ':::' + scopeKey : variable;
      const wireScope = folder && { workspaceFolder: { uri: folder.uri, name: folder.name, index: folder.index } };
      const belongs = ([name, value]) => key(value.variable) === name;
      const publicValue = entry => entry && { type: entry.type, value: entry.value, options: { ...entry.options } };
      function mutate(type, variable, value, options = { applyAtProcessCreation: true }) {
        if (typeof variable !== 'string' || !variable || /[=\0]/.test(variable) || typeof value !== 'string' || value.includes('\0')) {
          throw new TypeError('Invalid terminal environment variable');
        }
        const applyAtProcessCreation = !!options.applyAtProcessCreation;
        const applyAtShellIntegration = !!options.applyAtShellIntegration;
        if (!applyAtProcessCreation && !applyAtShellIntegration) {
          throw new Error('Environment variable changes must apply at process creation or shell integration');
        }
        const { map } = state();
        const old = map.get(key(variable));
        if (old?.type === type && old.value === value && old.options?.applyAtProcessCreation === applyAtProcessCreation &&
            old.options?.applyAtShellIntegration === applyAtShellIntegration && old.scope?.workspaceFolder?.index === folder?.index) return;
        map.set(key(variable), { type, variable, value, scope: wireScope, options: { applyAtProcessCreation, applyAtShellIntegration } });
        publish();
      }
      const collection = {
        getScoped,
        get persistent() { return state().persistent; },
        set persistent(value) {
          if (state().persistent === value) return;
          state().persistent = value;
          publish();
        },
        get description() { return state().descriptions.get(scopeKey)?.description; },
        set description(value) {
          const description = typeof value === 'string' ? value : value?.value.split('\n\n')[0];
          if (description === this.description) return;
          if (description === undefined) state().descriptions.delete(scopeKey);
          else state().descriptions.set(scopeKey, { description, scope: wireScope });
          publish();
        },
        replace: (...args) => mutate(api.EnvironmentVariableMutatorType.Replace, ...args),
        append: (...args) => mutate(api.EnvironmentVariableMutatorType.Append, ...args),
        prepend: (...args) => mutate(api.EnvironmentVariableMutatorType.Prepend, ...args),
        get: variable => publicValue(state().map.get(key(variable))),
        delete(variable) { if (state().map.delete(key(variable))) publish(); },
        clear() {
          const { map, descriptions } = state();
          if (scopeKey) {
            for (const entry of map) if (belongs(entry)) map.delete(entry[0]);
            descriptions.delete(scopeKey);
          } else {
            map.clear();
            descriptions.clear();
          }
          publish();
        },
        [Symbol.iterator]() {
          return [...state().map].filter(belongs).map(([, entry]) => [entry.variable, publicValue(entry)])[Symbol.iterator]();
        },
        forEach(callback, receiver) {
          for (const [variable, mutator] of this) callback.call(receiver, variable, mutator, this);
        }
      };
      scoped.set(scopeKey, collection);
      return collection;
    }
    return getScoped();
  }
  return { initialize, create, forget: id => windows.delete(id) };
}

// The workbench owns local shells. An extension PTY stays entirely in this worker;
// only its dimensions, input and output cross the desktop bridge.
function install(api, host, { register, next }) {
  host._terminalEnvironments = environmentCollections(api, host);
  const terminals = new Map();
  const profiles = new Map();

  // Publish declared profiles without activating every terminal extension at
  // startup. Both the manifest and the eventual callback use the same handle.
  function profileSlot(owner, profileId) {
    const key = JSON.stringify([owner, profileId]);
    if (profiles.has(key)) return profiles.get(key);
    const slot = { owner, profileId, close() { profiles.delete(key); } };
    profiles.set(key, slot);
    slot.registration = register('terminalProfile', slot, () => ({ profileId }), owner);
    return slot;
  }
  const opened = new api.EventEmitter();
  const closed = new api.EventEmitter();
  const focused = new api.EventEmitter();
  const state = new api.EventEmitter();
  const integration = new api.EventEmitter();
  const started = new api.EventEmitter();
  const ended = new api.EventEmitter();
  const written = new api.EventEmitter();
  const active = new Map();
  const focus = (windowId, terminal) => {
    if (active.get(windowId) === terminal) return;
    if (terminal) active.set(windowId, terminal);
    else active.delete(windowId);
    focused.fire(terminal);
  };

  function listenForProperties(pty, subscriptions, emit, terminal) {
    if (pty.onDidOverrideDimensions) subscriptions.push(pty.onDidOverrideDimensions(size => {
      emit('terminalPtyProperty', { property: 'overrideDimensions', value: size && { cols: size.columns, rows: size.rows } });
    }));
    if (pty.onDidChangeName) subscriptions.push(pty.onDidChangeName(title => {
      if (terminal) terminal.name = title;
      emit('terminalPtyProperty', { property: 'title', value: title });
    }));
  }

  // Workbench process start and task resolution travel over separate RPCs.
  // Either can arrive first. Never run the default shell while waiting for a PTY.
  const taskPtys = new Map();
  function taskProcess(windowId, terminalId) {
    const prior = taskPtys.get(terminalId);
    if (prior) return prior;
    const emit = (type, fields) => host.emit('event', { type, terminalId, windowId, ...fields });
    const subscriptions = [];
    let size, pty, failure, started = false;
    function finish(code, shutdown = false) {
      if (taskPtys.get(terminalId) !== process) return;
      taskPtys.delete(terminalId);
      for (const sub of subscriptions) sub.dispose();
      if (!shutdown) emit('terminalPtyExit', { code });
      if (shutdown || failure) pty?.close();
    }
    function start() {
      if (!size || started || (!pty && !failure)) return;
      started = true;
      try {
        if (failure) throw failure;
        subscriptions.push(pty.onDidWrite(data => emit('terminalPtyData', { data })));
        if (pty.onDidClose) subscriptions.push(pty.onDidClose(code => finish(code)));
        listenForProperties(pty, subscriptions, emit);
        pty.open(size);
      } catch (error) {
        failure = error;
        emit('terminalPtyData', { data: String(error) + '\r\n' });
        finish(1);
      }
    }
    const process = {
      windowId,
      async attach(factory) {
        try {
          const value = await factory();
          if (taskPtys.get(terminalId) !== process) {
            value?.close();
            return;
          }
          if (!value) throw new Error('CustomExecution did not return a pseudoterminal');
          pty = value;
        } catch (error) {
          failure = error || new Error('CustomExecution failed');
        }
        start();
      },
      accept(msg) {
        if (msg.action === 'closed') return finish(undefined, true);
        if (msg.action === 'input') return started && pty?.handleInput?.(msg.data);
        if (msg.action === 'open' || msg.action === 'resize') {
          size = { columns: msg.columns, rows: msg.rows };
          if (started) pty?.setDimensions?.(size);
          else if (msg.action === 'open') start();
        }
      }
    };
    taskPtys.set(terminalId, process);
    return process;
  }
  host._attachTaskPty = (windowId, id, factory) => taskProcess(windowId, id).attach(factory);
  host._detachTaskPty = id => taskPtys.get(id)?.accept({ action: 'closed' });
  host._forgetTerminals = windowId => {
    for (const process of taskPtys.values()) {
      if (process.windowId === windowId) process.accept({ action: 'closed' });
    }
    for (const entry of terminals.values()) {
      if (entry.windowId === windowId) entry.accept({ action: 'closed', reason: api.TerminalExitReason.Shutdown });
    }
  };

  function create(opts, terminalId, windowId) {
    const emit = (type, fields = {}) => host.emit('event', { type, terminalId, windowId, ...fields });
    const pid = Promise.withResolvers();
    const pty = opts.pty;
    const subscriptions = [];
    const queued = [];
    let execution;
    let ptyClosed = false;

    function checkOpen() {
      if (terminals.get(terminalId)?.terminal !== terminal) throw new Error('Terminal has already been disposed');
    }

    function newExecution(command, cwd, isTrusted, confidence) {
      const streams = new Set();
      let finished = false;
      return {
        public: {
          commandLine: { value: command, isTrusted: !!isTrusted, confidence: confidence ?? 0 },
          cwd: cwd ? api.Uri.file(cwd) : undefined,
          read() {
            const stream = new ReadableStream({
              start(controller) {
                if (finished) controller.close();
                else streams.add(controller);
              }
            });
            return stream;
          }
        },
        write(data) {
          for (const stream of streams) {
            try {
              if (stream.desiredSize === null) streams.delete(stream);
              else stream.enqueue(data);
            } catch { streams.delete(stream); }
          }
        },
        finish() {
          finished = true;
          for (const stream of streams) {
            try { stream.close(); } catch { /* reader cancelled */ }
          }
          streams.clear();
        }
      };
    }

    function end(code) {
      if (!execution) return;
      const current = execution;
      execution = undefined;
      current.finish();
      ended.fire({terminal, shellIntegration: terminal.shellIntegration, execution: current.public, exitCode: code});
    }

    function close(code, reason) {
      const entry = terminals.get(terminalId);
      if (entry?.terminal !== terminal) return;
      for (const lookup of entry.links.values()) lookup.cancel();
      if (!terminals.delete(terminalId)) return;
      end(undefined);
      for (const pending of queued) pending.finish();
      for (const d of subscriptions) d.dispose();
      if (pty && !ptyClosed) { ptyClosed = true; pty.close(); }
      pid.resolve(undefined);
      terminal.exitStatus = {code, reason};
      if (active.get(windowId) === terminal) focus(windowId, undefined);
      closed.fire(terminal);
    }

    function enable(cwd) {
      const previous = terminal.shellIntegration;
      if (previous && (!cwd || previous.cwd?.fsPath === cwd)) return;
      const shellIntegration = previous ?? {
        executeCommand(command, args) {
          checkOpen();
          // Quote each argument for a POSIX shell. The single-string overload is a shell command.
          const line = args ? [command, ...args].map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(' ') : command;
          const pending = newExecution(line, shellIntegration.cwd?.fsPath, true, 2);
          queued.push(pending);
          emit('terminalRunCommand', {command: line});
          return pending.public;
        }
      };
      if (cwd) shellIntegration.cwd = api.Uri.file(cwd);
      terminal.shellIntegration = shellIntegration;
      integration.fire({terminal, shellIntegration});
    }

    const terminal = {
      name: opts.name ?? '',
      processId: pid.promise,
      creationOptions: opts,
      exitStatus: undefined,
      state: {isInteractedWith: false},
      shellIntegration: undefined,
      sendText(text, addNewLine = true) {
        checkOpen();
        emit('terminalSendText', {text, addNewLine});
      },
      show(preserveFocus) {
        checkOpen();
        focus(windowId, terminal);
        emit('terminalShow', {preserveFocus});
      },
      hide() {
        checkOpen();
        emit('terminalHide');
      },
      dispose() {
        if (!terminals.has(terminalId)) return;
        close(undefined, api.TerminalExitReason.Extension);
        emit('terminalDispose');
      },
    };

    function updateShell(shell) {
      if (terminal.state.shell === shell) return;
      terminal.state = { ...terminal.state, shell };
      state.fire(terminal);
    }

    function accept(msg) {
      switch (msg.action) {
        case 'created':
          if (msg.pid !== undefined || pty) pid.resolve(msg.pid);
          if (msg.name) terminal.name = msg.name;
          if (msg.shell !== undefined) updateShell(msg.shell);
          break;
        case 'shell':
          updateShell(msg.shell);
          break;
        case 'open':
          pty?.open({columns:msg.columns, rows:msg.rows});
          break;
        case 'input':
          pty?.handleInput?.(msg.data);
          break;
        case 'resize':
          pty?.setDimensions?.({columns:msg.columns, rows:msg.rows});
          break;
        case 'interaction':
          if (!terminal.state.isInteractedWith) {
            terminal.state = { ...terminal.state, isInteractedWith: true };
            state.fire(terminal);
          }
          break;
        case 'active':
          focus(windowId, terminal);
          break;
        case 'integration':
          enable(msg.cwd);
          break;
        case 'start':
          end(undefined);
          enable(msg.cwd);
          execution = queued.shift() ?? newExecution(msg.command, msg.cwd, msg.isTrusted, msg.confidence);
          started.fire({terminal, shellIntegration: terminal.shellIntegration, execution: execution.public});
          break;
        case 'data':
          execution?.write(msg.data);
          written.fire({terminal, data:msg.data});
          break;
        case 'end':
          end(msg.code);
          break;
        case 'closed':
          close(msg.code, msg.reason ?? api.TerminalExitReason.Process);
          break;
      }
    }

    if (pty) {
      listenForProperties(pty, subscriptions, emit, terminal);
      subscriptions.push(pty.onDidWrite(data => emit('terminalPtyData', {data})));
      if (pty.onDidClose) subscriptions.push(pty.onDidClose(code => {
        ptyClosed = true;
        for (const d of subscriptions.splice(0)) d.dispose();
        emit('terminalPtyExit', {code});
      }));
    }
    terminals.set(terminalId, { terminal, accept, windowId, links: new Map() });
    opened.fire(terminal);
    return terminal;
  }

  Object.defineProperties(api.window, {
    activeTerminal: {get: () => active.get(host._contextStorage.windowId)},
    terminals: {get: () => [...terminals.values()].filter(entry => entry.windowId === host._contextStorage.windowId).map(entry => entry.terminal)}
  });
  function launch(opts, windowId, awaitCreation = false) {
    let location = opts.location;
    if (location?.parentTerminal) {
      const parent = [...terminals].find(([, entry]) => entry.terminal === location.parentTerminal && entry.windowId === windowId);
      location = parent ? { parentTerminal: parent[0] } : undefined;
    } else if (location?.viewColumn !== undefined) {
      // Workbench editor groups are zero-based; Active and Beside stay negative.
      const column = location.viewColumn;
      location = { viewColumn: column > 0 ? column - 1 : column, preserveFocus: location.preserveFocus };
    }
    const terminalId = 'sidex-term-' + next();
    const terminal = create(opts, terminalId, windowId);
    const payload = {
      terminalId, windowId, customPty: !!opts.pty, name: opts.name ?? '',
      shellPath: opts.shellPath, shellArgs: opts.shellArgs, cwd: opts.cwd?.fsPath ?? opts.cwd,
      env: opts.env, strictEnv: opts.strictEnv, hideFromUser: opts.hideFromUser,
      isTransient: opts.isTransient, location, message: opts.message,
      iconPath: opts.iconPath, color: opts.color?.id, shellIntegrationNonce: opts.shellIntegrationNonce,
    };
    if (!awaitCreation) {
      host.emit('event', { type: 'createTerminal', ...payload });
      return terminal;
    }
    return host._requestWorkbench('createTerminal', payload, 30000).then(reply => {
      if (reply?.error) throw new Error(reply.error);
    }).catch(error => {
      terminal.dispose();
      throw error;
    });
  }
  Object.assign(api.window, {
    createTerminal(nameOrOptions, shellPath, shellArgs) {
      const opts = nameOrOptions && typeof nameOrOptions === 'object' ? nameOrOptions : { name: nameOrOptions, shellPath, shellArgs };
      return launch(opts, host._contextStorage.windowId);
    },
    registerTerminalProfileProvider(id, provider) {
      const slot = profileSlot(host._activationContext.getStore()?.id, id);
      if (slot.provider) throw new Error('Terminal profile provider already registered: ' + id);
      slot.provider = provider;
      return slot.registration;
    },
    registerTerminalLinkProvider(provider) {
      const entry = {
        provider,
        close() {
          for (const { links } of terminals.values()) {
            links.get(entry)?.cancel();
            links.delete(entry);
          }
        }
      };
      return register('terminalLinks', entry, () => ({}));
    },
    onDidOpenTerminal: opened.event,
    onDidCloseTerminal: closed.event,
    onDidChangeActiveTerminal: focused.event,
    onDidChangeTerminalState: state.event,
    onDidWriteTerminalData: written.event,
    onDidChangeTerminalShellIntegration: integration.event,
    onDidStartTerminalShellExecution: started.event,
    onDidEndTerminalShellExecution: ended.event,
  });

  host._acceptTerminalEvent = msg => {
    if (msg.terminalId?.startsWith('task-')) {
      if (!msg.terminalId.startsWith('task-' + msg.windowId + '-')) return;
      const process = msg.action === 'open' ? taskProcess(msg.windowId, msg.terminalId) : taskPtys.get(msg.terminalId);
      if (process?.windowId === msg.windowId) process?.accept(msg);
      return;
    }
    if (msg.action === 'created' && !terminals.has(msg.terminalId)) {
      create({name:msg.name}, msg.terminalId, msg.windowId);
    }
    const entry = terminals.get(msg.terminalId);
    if (!entry || (entry.windowId && msg.windowId !== entry.windowId)) return;
    entry.accept(msg);
  };

  return {
    registerTerminalProfiles(owner, manifest) {
      const declared = manifest.main && manifest.contributes?.terminal?.profiles;
      const ids = new Set(Array.isArray(declared) ? declared.map(p => p?.id).filter(id => typeof id === 'string' && id) : []);
      for (const slot of profiles.values()) {
        if (slot.owner === owner && !ids.has(slot.profileId)) slot.registration.dispose();
      }
      for (const id of ids) profileSlot(owner, id);
    },
    async createTerminalProfile({ windowId, options = {} }, slot, token) {
      if (!slot.provider && slot.owner) await host._activateExtension(slot.owner);
      if (token.isCancellationRequested) return;
      const result = await slot.provider?.provideTerminalProfile(token);
      if (token.isCancellationRequested) return;
      const opts = result?.options ?? result;
      if (!opts) throw new Error('No terminal profile options provided for ' + slot.profileId);
      const cwd = typeof options.cwd === 'object' && options.cwd ? api.Uri.from(options.cwd) : options.cwd;
      await launch({ ...opts, cwd: opts.cwd ?? cwd, location: options.location ?? opts.location }, windowId, true);
    },
    async provideTerminalLinks({ terminalId, windowId, line }, entry, token) {
      const target = terminals.get(terminalId);
      if (!target || target.windowId !== windowId) return [];
      // Link objects may contain arbitrary extension state. Keep them local
      // and only expose handles for the most recent request on each terminal.
      target.links.get(entry)?.cancel();
      const source = new api.CancellationTokenSource();
      const cancelled = Promise.withResolvers();
      const lookup = { items: new Map(), cancel() { source.cancel(); cancelled.resolve([]); } };
      target.links.set(entry, lookup);
      const listener = token.onCancellationRequested(lookup.cancel);
      try {
        const context = { line, terminal: target.terminal };
        const links = await Promise.race([entry.provider.provideTerminalLinks(context, source.token), cancelled.promise]);
        if (source.token.isCancellationRequested || !Array.isArray(links)) return [];
        const result = [];
        for (const link of links) {
          const { startIndex, length, tooltip } = link;
          if (!Number.isInteger(startIndex) || !Number.isInteger(length) || startIndex < 0 || length <= 0 || startIndex + length > line.length) continue;
          const id = next();
          lookup.items.set(id, link);
          result.push({ id, startIndex, length, label: tooltip });
        }
        return result;
      } finally {
        listener.dispose();
        source.dispose();
      }
    },
    async activateTerminalLink({ terminalId, windowId, linkId }, entry) {
      const target = terminals.get(terminalId);
      if (target?.windowId !== windowId) return;
      const link = target?.links.get(entry)?.items.get(linkId);
      if (link) await entry.provider.handleTerminalLink(link);
    }
  };
}

module.exports = { install };
