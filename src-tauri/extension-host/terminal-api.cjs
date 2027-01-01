'use strict';

// The workbench owns local shells. An extension PTY stays entirely in this worker;
// only its dimensions, input and output cross the desktop bridge.
function install(api, host) {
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
      const windowId = host._activeWindowId;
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
    if (msg.action === 'created' && !terminals.has(msg.terminalId)) {
      create({name:msg.name}, msg.terminalId, msg.windowId);
    }
    const entry = terminals.get(msg.terminalId);
    if (!entry || (entry.windowId && msg.windowId !== entry.windowId)) return;
    entry.accept(msg);
  };
}

module.exports = { install };
