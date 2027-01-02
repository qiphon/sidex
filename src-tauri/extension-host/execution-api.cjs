'use strict';

// The worker is shared by desktop windows. Registrations are global, executions and
// outstanding RPCs belong to a single window. Reconnects replay metadata only.
function install(api, host) {
  const providers = new Map();
  const operations = new Map();
  const emit = (action, payload = {}) => host.emit('event', { type: 'extensionExecution', action, ...payload });
  const currentWindow = () => host._contextStorage.windowId;
  const request = async (action, payload, windowId = currentWindow()) => {
    const reply = await host._requestWorkbench('extensionExecution', { action, windowId, ...payload }, 120000);
    if (reply?.error) throw new Error(reply.error);
    return reply;
  };
  const next = () => ++host._reqId;
  function register(action, provider, properties, owner = host._activationContext.getStore()?.id) {
    const handle = next();
    const describe = () => ({ action, handle, owner, ...properties() });
    const dispose = new api.Disposable(() => {
      providers.delete(handle);
      if (['testController', 'terminalLinks', 'terminalProfile', 'fileDecorations', 'uriHandler'].includes(action)) provider.close();
      if (action === 'taskProvider') releaseTasks(handle);
      for (const op of operations.values()) if (op.handle === handle) op.source.cancel();
      emit('unregister', { handle });
    });
    dispose.handle = handle;
    providers.set(handle, { provider, describe, action, owner, dispose });
    emit(action, describe());
    return dispose;
  }
  const snapshot = () => [...providers.values()].map(entry => entry.describe());
  const folder = uri => uri && api.workspace.getWorkspaceFolder(api.Uri.from(uri));
  const { releaseTasks, forgetTasks, ...taskHandlers } = installTasks(api, host, { register, next, request, currentWindow, emit, folder });
  const { forgetDebug, ...debugHandlers } = installDebug(api, host, { register, request, currentWindow, emit, folder, providers });
  const testHandlers = require('./test-controller.cjs').install(api, { register, emit, next, currentWindow, request });
  const { registerTerminalProfiles, ...terminalHandlers } = require('./terminal-api.cjs').install(api, host, { register, next });
  const decorationHandlers = installDecorations(api, register, emit);

  async function handle(msg) {
    const { action, handle, operationId } = msg;
    if (action === 'snapshot') return snapshot();
    const key = msg.windowId + ':' + operationId;
    if (action === 'cancel') {
      operations.get(key)?.source.cancel();
      return;
    }
    if (action === 'activate') {
      const ids = new Set();
      for (const [id, { manifest }] of host._extensions) {
        if (!manifest.main) continue;
        const events = manifest.activationEvents;
        if (
          (msg.feature === 'tasks' &&
            (manifest.contributes?.taskDefinitions ||
              events.some(e => e.startsWith('onTaskType:') || e === 'onCommand:workbench.action.tasks.runTask'))) ||
          (msg.feature === 'debug' && (manifest.contributes?.debuggers || events.some(e => e.startsWith('onDebug')))) ||
          (msg.feature === 'tests' && events.some(e => e === 'onView:workbench.view.testing' || e === 'onTesting'))
        )
          ids.add(id);
      }
      await Promise.allSettled([...ids].map(id => host._activateExtension(id)));
      return;
    }
    const entry = providers.get(handle);
    if (handle !== undefined && !entry) throw new Error('Extension provider is no longer registered');
    const source = new api.CancellationTokenSource();
    if (operationId) operations.set(key, { handle, source });
    try {
      const handlers = { ...taskHandlers, ...debugHandlers, ...testHandlers, ...terminalHandlers, ...decorationHandlers };
      if (!Object.hasOwn(handlers, action)) throw new Error('Unknown extension execution request');
      return await handlers[action](msg, entry?.provider, source.token, entry?.owner);
    } finally {
      if (operationId) operations.delete(key);
      source.dispose();
    }
  }
  function disposeOwner(owner) {
    for (const p of providers.values()) if (p.owner === owner) p.dispose.dispose();
  }
  function forgetWindow(windowId) {
    for (const [key, op] of operations) if (key.startsWith(windowId + ':')) op.source.cancel();
    forgetTasks(windowId);
    forgetDebug(windowId);
    host._forgetTerminals?.(windowId);
    testHandlers.cancelTests({ windowId });
    testHandlers.disposeTestRun({ windowId });
  }
  return {
    snapshot, handle, disposeOwner, forgetWindow, registerTerminalProfiles,
    registerUriHandler: (owner, displayName, slot) => register('uriHandler', slot, () => ({ displayName }), owner)
  };
}

function installDecorations(api, register, emit) {
  api.window.registerFileDecorationProvider = provider => {
    let listener;
    const entry = { provider, close() { listener?.dispose(); } };
    const registration = register('fileDecorations', entry, () => ({}));
    try {
      listener = provider.onDidChangeFileDecorations?.(changed => {
        const resources = Array.isArray(changed) ? changed : changed && [changed];
        // A full invalidation is cheaper than shipping a large repository over IPC.
        emit('fileDecorationsChanged', { handle: registration.handle, resources: resources?.length > 250 ? undefined : resources });
      });
      return registration;
    } catch (error) {
      registration.dispose();
      throw error;
    }
  };
  let segmenter;
  function validBadge(badge) {
    if (badge === undefined) return true;
    if (typeof badge !== 'string') return false;
    if (badge.length <= 2) return true;
    segmenter ??= new Intl.Segmenter();
    let characters = 0;
    for (const _ of segmenter.segment(badge)) if (++characters > 2) return false;
    return true;
  }
  return {
    async provideDecorations({ requests }, { provider }, token) {
      const result = Object.create(null);
      // One throwing provider call must not reject the rest of this UI batch.
      await Promise.allSettled(requests.map(async ({ id, uri }) => {
        const data = await provider.provideFileDecoration(api.Uri.from(uri), token);
        if (token.isCancellationRequested || !data) return;
        const { badge, tooltip, color, propagate } = data;
        if ((!badge && !tooltip && !color) || !validBadge(badge)) return;
        if (tooltip !== undefined && typeof tooltip !== 'string') return;
        if (color !== undefined && typeof color?.id !== 'string') return;
        result[id] = [!!propagate, tooltip, badge, color && { id: color.id }];
      }));
      return result;
    }
  };
}

function installTasks(api, host, { register, next, request, currentWindow, emit, folder }) {
  const callbacks = new Map();
  const activePtys = new Map();
  const matchStart = new api.EventEmitter(), matchEnd = new api.EventEmitter();
  const executions = new Map();
  // A short-lived task can start and finish before the workbench returns its
  // resolved id. Keep completed executions only while a reply is outstanding.
  const pending = new Map();
  const start = new api.EventEmitter(),
    end = new api.EventEmitter();
  const processStart = new api.EventEmitter(),
    processEnd = new api.EventEmitter();
  const serialize = (task, extensionId = 'sidex.extension', handle, id) => {
    const scope = task.scope?.uri ?? task.scope;
    let execution = task.execution;
    let customId;
    if (execution instanceof api.CustomExecution) {
      // Repeated provider discovery must replace the callback for the same task.
      // Only an opaque identifier crosses the workbench boundary.
      const windowId = currentWindow();
      const key = JSON.stringify([windowId, handle, scope, task.definition, task.name]);
      customId = id ?? 'sidex-custom-' + require('node:crypto').createHash('sha256').update(key).digest('hex');
      callbacks.set(customId, { handle, execution, windowId });
      execution = { customExecution: 'customExecution' };
    }
    const group = task.group;
    return {
      _id: customId,
      name: task.name,
      definition: task.definition,
      execution,
      source: { label: task.source, extensionId, scope },
      group: group && { _id: group.id, isDefault: group.isDefault },
      detail: task.detail,
      presentationOptions: task.presentationOptions,
      runOptions: task.runOptions,
      isBackground: task.isBackground,
      hasDefinedMatchers: task.problemMatchers !== undefined,
      problemMatchers: typeof task.problemMatchers === 'string' ? [task.problemMatchers] : (task.problemMatchers ?? [])
    };
  };
  function revive(dto) {
    const e = dto.execution;
    const execution = e?.customExecution === 'customExecution'
      ? callbacks.get(dto._id)?.execution
      : e?.process
      ? new api.ProcessExecution(e.process, e.args ?? [], e.options)
      : e?.commandLine
        ? new api.ShellExecution(e.commandLine, e.options)
        : e?.command
          ? new api.ShellExecution(e.command, e.args ?? [], e.options)
          : undefined;
    const scope = dto.source.scope;
    const task = new api.Task(
      dto.definition,
      typeof scope === 'object' ? folder(scope) : scope,
      dto.name,
      dto.source.label,
      execution,
      dto.problemMatchers
    );
    if (dto.group) {
      const { _id, isDefault } = dto.group;
      const group = api.TaskGroup.from(_id);
      // Preserve an absent flag. Explicit defaults belong to this task, never
      // to the shared Build/Test group, and workbench glob strings are private.
      task.group = isDefault === undefined && group ? group : new api.TaskGroup(_id, group?.label);
      if (typeof isDefault === 'boolean') task.group.isDefault = isDefault;
    }
    return Object.assign(task, {
      isBackground: !!dto.isBackground,
      detail: dto.detail,
      presentationOptions: dto.presentationOptions ?? {},
      runOptions: dto.runOptions ?? {}
    });
  }
  function begin(id, task, windowId) {
    const key = windowId + ':' + id;
    const existing = executions.get(key);
    if (existing) return existing;
    const execution = {
      task,
      terminate() {
        if (executions.has(key)) emit('terminateTask', { id, windowId });
      }
    };
    executions.set(key, execution);
    start.fire({ execution });
    return execution;
  }
  Object.assign(api.tasks, {
    registerTaskProvider: (taskType, provider) => register('taskProvider', provider, () => ({ taskType })),
    async fetchTasks(filter) {
      return (await request('fetchTasks', { filter })).map(revive);
    },
    async executeTask(task) {
      const id = 'sidex-task-' + next();
      const windowId = currentWindow();
      const batch = pending.get(windowId) ?? { count: 0, ended: new Map() };
      pending.set(windowId, batch);
      batch.count++;
      try {
        const dto = serialize(task, host._activationContext.getStore()?.id, undefined, id);
        const reply = await request('executeTask', { id, task: dto }, windowId);
        if (pending.get(windowId) !== batch) throw new Error('Task window was closed');
        const resolved = reply?.id ?? id;
        return batch.ended.get(resolved) ?? begin(resolved, task, windowId);
      } catch (error) {
        callbacks.delete(id);
        throw error;
      } finally {
        if (--batch.count === 0 && pending.get(windowId) === batch) pending.delete(windowId);
      }
    },
    onDidStartTask: start.event,
    onDidEndTask: end.event,
    onDidStartTaskProcess: processStart.event,
    onDidEndTaskProcess: processEnd.event,
    onDidStartTaskProblemMatchers: matchStart.event,
    onDidEndTaskProblemMatchers: matchEnd.event
  });
  Object.defineProperty(api.tasks, 'taskExecutions', { get: () => [...executions.values()] });
  return {
    releaseTasks(handle) {
      for (const [id, entry] of callbacks) if (entry.handle === handle) callbacks.delete(id);
    },
    forgetTasks(windowId) {
      pending.delete(windowId);
      for (const [id, entry] of callbacks) if (entry.windowId === windowId) callbacks.delete(id);
      for (const key of executions.keys()) {
        if (!key.startsWith(windowId + ':')) continue;
        if (activePtys.has(key)) host._detachTaskPty(activePtys.get(key));
        activePtys.delete(key);
        executions.delete(key);
      }
    },
    async provideTasks(msg, provider, token, owner) {
      const tasks = await provider.provideTasks(token);
      return token.isCancellationRequested ? [] : (tasks ?? []).map(t => serialize(t, owner, msg.handle));
    },
    async resolveTask(msg, provider, token, owner) {
      const task = await provider.resolveTask?.(revive(msg.task), token);
      if (task && !token.isCancellationRequested) return serialize(task, owner, msg.handle);
    },
    taskEvent({ windowId, execution: dto, id = dto?.id, kind, task, processId, exitCode, terminalId, resolvedDefinition, hasErrors }) {
      const key = windowId + ':' + id;
      if (kind === 'start' && task) {
        const execution = begin(id, revive(task), windowId);
        if (task.execution?.customExecution === 'customExecution' && !activePtys.has(key)) {
          const terminal = 'task-' + windowId + '-' + terminalId;
          activePtys.set(key, terminal);
          return host._attachTaskPty(windowId, terminal, () => execution.task.execution.callback(resolvedDefinition ?? task.definition));
        }
        return;
      }
      const execution = executions.get(key);
      if (!execution) return;
      if (kind === 'processStarted') processStart.fire({ execution, processId });
      if (kind === 'processEnded') processEnd.fire({ execution, exitCode });
      if (kind === 'matchStart') matchStart.fire({ execution });
      if (kind === 'matchEnd') matchEnd.fire({ execution, hasErrors });
      if (kind === 'end') {
        pending.get(windowId)?.ended.set(id, execution);
        executions.delete(key);
        if (activePtys.has(key)) {
          host._detachTaskPty(activePtys.get(key));
          activePtys.delete(key);
        }
        if (callbacks.get(id)?.handle === undefined) callbacks.delete(id);
        end.fire({ execution });
      }
    }
  };
}

function installDebug(api, host, { register, request, currentWindow, emit, folder, providers }) {
  const sessions = new Map(),
    adapters = new Map(),
    breakpoints = [];
  const sessionWindows = new WeakMap();
  const started = new api.EventEmitter(),
    ended = new api.EventEmitter(),
    active = new api.EventEmitter();
  const custom = new api.EventEmitter(),
    bp = new api.EventEmitter();
  let focused;
  function session(dto, windowId) {
    if (!dto) return;
    if (typeof dto === 'string') return sessions.get(dto);
    let value = sessions.get(dto.id);
    if (!value) {
      value = {
        id: dto.id,
        customRequest: (command, args) => request('debugRequest', { id: dto.id, command, args }, windowId),
        getDebugProtocolBreakpoint: b => request('debugBreakpoint', { id: dto.id, breakpointId: b.id }, windowId)
      };
      sessions.set(dto.id, value);
      sessionWindows.set(value, windowId);
    }
    if (dto.folderUri) value.workspaceFolder = folder(dto.folderUri);
    if (dto.parent) value.parentSession = sessions.get(dto.parent);
    return Object.assign(value, dto);
  }
  function focus(value) {
    if (focused !== value) {
      if (api.debug.activeStackItem && api.debug.activeStackItem.session !== value) host.emit('debugFocus', {});
      focused = value;
      active.fire(value);
    }
  }
  function endSession(value) {
    if (!value || !sessions.delete(value.id)) return;
    if (focused === value) focus(undefined);
    ended.fire(value);
  }
  host.on('debugFocus', msg => {
    if (msg?.session) focus(session(msg.session, currentWindow()));
  });
  const consoleWrite = value => emit('debugConsole', { value, windowId: currentWindow() });
  Object.assign(api.debug, {
    registerDebugAdapterDescriptorFactory: (debugType, factory) =>
      register('debugFactory', factory, () => ({ debugType })),
    registerDebugAdapterTrackerFactory: (debugType, factory) =>
      register('debugTracker', factory, () => ({ debugType })),
    registerDebugConfigurationProvider: (debugType, provider, trigger = 1) =>
      register('debugConfig', provider, () => ({
        debugType,
        trigger,
        provide: !!provider.provideDebugConfigurations,
        resolve: !!provider.resolveDebugConfiguration,
        substituted: !!provider.resolveDebugConfigurationWithSubstitutedVariables
      })),
    onDidStartDebugSession: started.event,
    onDidTerminateDebugSession: ended.event,
    onDidChangeActiveDebugSession: active.event,
    onDidReceiveDebugSessionCustomEvent: custom.event,
    onDidChangeBreakpoints: bp.event,
    activeDebugConsole: { append: consoleWrite, appendLine: v => consoleWrite(v + '\n') },
    asDebugSourceUri(source, session) {
      if (typeof source.sourceReference === 'number' && source.sourceReference > 0) {
        const prefix = session ? 'session=' + encodeURIComponent(session.id) + '&' : '';
        return api.Uri.parse('debug:' + encodeURIComponent(source.path || '') + '?' + prefix + 'ref=' + source.sourceReference);
      }
      if (source.path) return api.Uri.file(source.path);
      throw new Error('Cannot create a debug URI without a path or sourceReference');
    },
    addBreakpoints(items) {
      const known = new Set(breakpoints.map(item => item.id));
      const added = items.filter(item => {
        if (known.has(item.id)) return false;
        known.add(item.id);
        return true;
      });
      if (!added.length) return;
      breakpoints.push(...added);
      bp.fire({ added, removed: [], changed: [] });
      emit('debugBreakpoints', { add: added, windowId: currentWindow() });
    },
    removeBreakpoints(items) {
      const removed = [];
      for (const item of items) {
        const idx = breakpoints.findIndex(existing => existing.id === item.id);
        if (idx >= 0) removed.push(...breakpoints.splice(idx, 1));
      }
      if (!removed.length) return;
      bp.fire({ added: [], removed, changed: [] });
      emit('debugBreakpoints', { remove: removed, windowId: currentWindow() });
    }
  });
  Object.defineProperties(api.debug, {
    activeDebugSession: { get: () => focused },
    breakpoints: { get: () => [...breakpoints] }
  });
  function close(key) {
    const entry = adapters.get(key);
    if (!entry) return;
    adapters.delete(key);
    entry.notify('onWillStopSession');
    entry.subscription?.dispose();
    entry.inline?.dispose();
    entry.socket?.destroy();
  }
  return {
    forgetDebug(windowId) {
      for (const [key, entry] of adapters) if (entry.windowId === windowId) close(key);
      for (const value of sessions.values()) if (sessionWindows.get(value) === windowId) endSession(value);
    },
    async debugConfig(msg, provider, token) {
      const target = folder(msg.folder);
      if (msg.method === 'provide') return provider.provideDebugConfigurations(target, token);
      if (msg.method === 'resolve') return provider.resolveDebugConfiguration(target, msg.config, token);
      return provider.resolveDebugConfigurationWithSubstitutedVariables(target, msg.config, token);
    },
    breakpointDelta(msg) {
      const added = [],
        changed = [],
        removed = [];
      for (const id of msg.removed ?? []) {
        const index = breakpoints.findIndex(item => item.id === id);
        if (index >= 0) removed.push(...breakpoints.splice(index, 1));
      }
      for (const dto of [...(msg.added ?? []), ...(msg.changed ?? [])]) {
        if (dto.type !== 'source' && dto.type !== 'function') continue;
        const existing = breakpoints.find(b => b.id === dto.id);
        const args = [dto.enabled, dto.condition, dto.hitCondition, dto.logMessage];
        const breakpoint =
          dto.type === 'source'
            ? new api.SourceBreakpoint(
                new api.Location(
                  api.Uri.from(dto.uri),
                  new api.Range(dto.line, dto.character, dto.line, dto.character)
                ),
                ...args
              )
            : new api.FunctionBreakpoint(dto.functionName, ...args);
        breakpoint.id = dto.id;
        if (!existing) {
          breakpoints.push(breakpoint);
          added.push(breakpoint);
        } else if (msg.changed?.includes(dto)) {
          changed.push(Object.assign(existing, breakpoint));
        }
      }
      if (added.length || changed.length || removed.length) bp.fire({ added, changed, removed });
    },
    debugSession(msg) {
      const s = session(msg.session, msg.windowId);
      switch (msg.kind) {
        case 'start':
          host._checkActivationEvents('onDebug');
          if (s) host._checkActivationEvents('onDebugResolve:' + s.type);
          started.fire(s);
          break;
        case 'focus':
          focus(s);
          break;
        case 'end':
          endSession(s);
          break;
        case 'custom':
          custom.fire({ session: s, event: msg.event.event, body: msg.event.body });
          break;
        case 'name':
          s.name = msg.name;
          break;
      }
    },
    async debugDescriptor(msg, factory) {
      const s = session(msg.session, msg.windowId);
      const desc = await factory.createDebugAdapterDescriptor(s, undefined);
      if (!desc) throw new Error('Debug adapter factory returned no descriptor for ' + s.type);
      if (!msg.adapterId) return desc;
      const key = msg.windowId + ':' + msg.adapterId;
      const trackers = [];
      for (const entry of providers.values()) {
        if (entry.action !== 'debugTracker' || !['*', s.type].includes(entry.describe().debugType)) continue;
        try {
          const tracker = await entry.provider.createDebugAdapterTracker(s);
          if (tracker) trackers.push(tracker);
        } catch {}
      }
      const notify = (method, ...args) => {
        for (const t of trackers) {
          try {
            t[method]?.(...args);
          } catch {}
        }
      };
      const entry = { notify, windowId: msg.windowId };
      adapters.set(key, entry);
      const send = (kind, payload) =>
        emit('debugAdapter', { windowId: msg.windowId, adapterId: msg.adapterId, kind, ...payload });
      const output = message => {
        notify('onDidSendMessage', message);
        send('output', { message });
      };
      notify('onWillStartSession');
      try {
        if (desc.implementation) {
          entry.inline = desc.implementation;
          entry.subscription = entry.inline.onDidSendMessage(output);
          return { kind: 'inline' };
        }
        if (desc.port || desc.path) {
          // DebugAdapterServer is a TCP stream, not a WebSocket.
          const socket = (entry.socket = require('net').createConnection(
            desc.path || { port: desc.port, host: desc.host || '127.0.0.1' }
          ));
          let buffer = Buffer.alloc(0);
          socket.on('error', err => {
            notify('onError', err);
            send('error', { error: err.message });
          });
          socket.on('close', () => {
            if (adapters.has(key)) {
              send('exit', { code: 0 });
              close(key);
            }
          });
          socket.on('data', chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            try {
              while (buffer.length) {
                const header = buffer.indexOf('\r\n\r\n');
                if (header < 0) {
                  if (buffer.length > 8192) throw new Error('Invalid DAP header');
                  break;
                }
                const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.toString('ascii', 0, header))?.[1]);
                if (!Number.isSafeInteger(length) || length > 67108864) throw new Error('Invalid DAP length');
                if (buffer.length < header + 4 + length) break;
                output(JSON.parse(buffer.toString('utf8', header + 4, header + 4 + length)));
                buffer = buffer.subarray(header + 4 + length);
              }
            } catch (err) {
              socket.destroy(err);
            }
          });
          await require('events').once(socket, 'connect');
          return { kind: 'socket' };
        }
        if (!desc.command) throw new Error('Unsupported debug adapter descriptor');
        return { kind: 'executable', command: desc.command, args: desc.args, options: desc.options };
      } catch (err) {
        close(key);
        throw err;
      }
    },
    debugAdapter({ windowId, adapterId, kind, message, code }) {
      const key = windowId + ':' + adapterId;
      const entry = adapters.get(key);
      if (!entry) return;
      if (kind === 'input') {
        entry.notify('onWillReceiveMessage', message);
        if (entry.inline) {
          try {
            entry.inline.handleMessage(message);
          } catch (error) {
            entry.notify('onError', error);
            throw error;
          }
        }
        if (entry.socket) {
          const data = Buffer.from(JSON.stringify(message));
          entry.socket.write(Buffer.concat([Buffer.from('Content-Length: ' + data.length + '\r\n\r\n'), data]));
        }
      }
      if (kind === 'output') entry.notify('onDidSendMessage', message);
      if (kind === 'exit') entry.notify('onExit', code);
      if (kind === 'stop') close(key);
    }
  };
}

module.exports = { install };
