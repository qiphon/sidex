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
function install(api, host) {
  host._terminalEnvironments = environmentCollections(api, host);
  const terminals = new Map();
  const opened = new api.EventEmitter();
  const closed = new api.EventEmitter();
  const focused = new api.EventEmitter();
  const state = new api.EventEmitter();
  const integration = new api.EventEmitter();
  const started = new api.EventEmitter();
  const ended = new api.EventEmitter();
  const written = new api.EventEmitter();
  let active;
  const focus = terminal => {
    if (active === terminal) return;
    active = terminal;
    focused.fire(terminal);
  };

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

  function create(opts, terminalId, windowId) {
    const emit = (type, fields = {}) => host.emit('event', { type, terminalId, windowId, ...fields });
    const pid = Promise.withResolvers();
    const pty = opts.pty;
    const subscriptions = [];
    const queued = [];
    let execution;
    let ptyClosed = false;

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
      if (!terminals.delete(terminalId)) return;
      end(undefined);
      for (const pending of queued) pending.finish();
      for (const d of subscriptions) d.dispose();
      if (pty && !ptyClosed) { ptyClosed = true; pty.close(); }
      pid.resolve(undefined);
      terminal.exitStatus = {code, reason};
      if (active === terminal) focus(undefined);
      closed.fire(terminal);
    }

    function enable(cwd) {
      const previous = terminal.shellIntegration;
      if (previous && (!cwd || previous.cwd?.fsPath === cwd)) return;
      const shellIntegration = previous ?? {
        executeCommand(command, args) {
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
      sendText(text, addNewLine = true) { emit('terminalSendText', {text, addNewLine}); },
      show(preserveFocus) {
        if (!terminals.has(terminalId)) return;
        focus(terminal);
        emit('terminalShow', {preserveFocus});
      },
      hide() { emit('terminalHide'); },
      dispose() {
        if (!terminals.has(terminalId)) return;
        close(undefined, api.TerminalExitReason.Extension);
        emit('terminalDispose');
      },
    };

    function accept(msg) {
      switch (msg.action) {
        case 'created':
          if (msg.pid !== undefined || pty) pid.resolve(msg.pid);
          if (msg.name) terminal.name = msg.name;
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
            terminal.state = {isInteractedWith:true};
            state.fire(terminal);
          }
          break;
        case 'active':
          focus(terminal);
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
      subscriptions.push(pty.onDidWrite(data => emit('terminalPtyData', {data})));
      if (pty.onDidClose) subscriptions.push(pty.onDidClose(code => {
        ptyClosed = true;
        emit('terminalPtyExit', {code});
      }));
    }
    terminals.set(terminalId, {terminal, accept, windowId});
    opened.fire(terminal);
    return terminal;
  }

  Object.defineProperties(api.window, {
    activeTerminal: {get: () => active},
    terminals: {get: () => Array.from(terminals.values(), entry => entry.terminal)}
  });
  Object.assign(api.window, {
    createTerminal(nameOrOptions, shellPath, shellArgs) {
      const opts = nameOrOptions && typeof nameOrOptions === 'object' ? nameOrOptions : {name:nameOrOptions, shellPath, shellArgs};
      const terminalId = 'sidex-term-' + ++host._reqId;
      const windowId = host._contextStorage.windowId;
      const terminal = create(opts, terminalId, windowId);
      host.emit('event', {
        type:'createTerminal', terminalId, windowId, customPty: !!opts.pty, name:opts.name ?? '',
        shellPath:opts.shellPath, shellArgs:opts.shellArgs, cwd:opts.cwd?.fsPath ?? opts.cwd,
        env:opts.env, strictEnv:opts.strictEnv, hideFromUser:opts.hideFromUser,
        isTransient:opts.isTransient, location:opts.location, message:opts.message,
      });
      return terminal;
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

  return msg => {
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
}

module.exports = { install };
