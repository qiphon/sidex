'use strict';

// Shell and process tasks use the workbench terminal, so output, cancellation
// and the real exit code stay attached to the same terminal instance.
function createTasks(host, Emitter, request) {
  const providers = new Map();
  const executions = new Map();
  const start = new Emitter(), end = new Emitter();
  const processStart = new Emitter(), processEnd = new Emitter();
  const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  host._taskProviders = providers;

  function finish(id, code) {
    const record = executions.get(id);
    if (!record) return;
    executions.delete(id);
    const { execution, pid, subscriptions } = record;
    for (const sub of subscriptions) sub.dispose();
    if (pid !== undefined) processEnd.fire({ execution, exitCode: code });
    end.fire({ execution });
  }

  host.on('taskExit', ({ executionId, exitCode }) => {
    const pending = executions.get(executionId);
    if (pending && !pending.started) pending.exit = { exitCode };
    else finish(executionId, exitCode);
  });

  // The workbench owns shell/process terminals. Custom PTYs live entirely in
  // this process and need closing here, even when creation is still pending.
  host.on('inbound', ({ type, params }) => {
    if ((type !== 'workspaceTrustChanged' && type !== 'initialize') || params?.isTrusted === true) return;
    for (const record of executions.values()) {
      if (!record.custom) continue;
      try { record.execution.terminate(); }
      catch (error) { console.error('[tasks] custom terminal close failed', error); }
    }
  });

  return {
    registerTaskProvider(type, provider) {
      const owner = host._currentActivatingExtension;
      providers.set(type, provider);
      host.emit('event', { type: 'registerTaskProvider', taskType: type });
      const registration = { dispose() {
        owner?.registrations.delete(registration);
        if (providers.get(type) === provider) {
          providers.delete(type);
          host.emit('event', { type: 'unregisterTaskProvider', taskType: type });
        }
      } };
      owner?.registrations.add(registration);
      return registration;
    },
    async fetchTasks(filter) {
      const tasks = [];
      for (const [type, provider] of providers) {
        if (!filter?.type || filter.type === type) tasks.push(...(await provider.provideTasks(token) || []));
      }
      return tasks;
    },
    async executeTask(task) {
      if (!host._isTrusted) throw new Error('Tasks require a trusted workspace');
      if (!task.execution) {
        const provider = providers.get(task.definition?.type);
        task = await provider?.resolveTask?.(task, token) ?? task;
        if (!host._isTrusted) throw new Error('Tasks require a trusted workspace');
      }
      const spec = task.execution;
      if (!spec) throw new Error('Task has no execution');
      const executionId = 'sidex-task-' + ++host._reqId;
      const execution = {
        task,
        terminate() {
          if (!executions.has(executionId) || record.cancelled) return;
          record.cancelled = true;
          if (record.pty) {
            try { record.pty.close(); } finally { finish(executionId); }
          } else if (record.custom) {
            executions.delete(executionId);
          } else host.emit('event', { type: 'terminateTask', executionId });
        },
      };
      const record = { execution, subscriptions: [], started: false, custom: !!spec.callback, cancelled: false };
      executions.set(executionId, record);
      try {
        if (spec.callback) {
          const pty = record.pty = await spec.callback(task.definition);
          if (record.cancelled || !host._isTrusted) {
            pty.close();
            throw new Error('Custom task cancelled before launch');
          }
          record.subscriptions.push(pty.onDidWrite(data => host.emit('event', {
            type: 'taskOutput', name: task.name, reveal: task.presentationOptions?.reveal, data,
          })));
          if (pty.onDidClose) record.subscriptions.push(pty.onDidClose(code => finish(executionId, code)));
          record.started = true;
          start.fire({ execution });
          if (executions.has(executionId)) pty.open(undefined);
        } else {
          const cwd = spec.options?.cwd || task.scope?.uri?.fsPath || host._workspaceFolders?.[0];
          // A cold workbench may still be resolving the terminal profile.
          // Leave the PTY startup timeout to the workbench, with a longer
          // outer deadline in case the connection disappears.
          const pid = await request('executeTask', {
            executionId, name: task.name, execution: spec, cwd,
            reveal: task.presentationOptions?.reveal, focus: task.presentationOptions?.focus,
          }, 120000);
          record.pid = pid ?? undefined;
          record.started = true;
          start.fire({ execution });
          if (record.pid !== undefined) processStart.fire({ execution, processId: record.pid });
          if (record.exit) finish(executionId, record.exit.exitCode);
        }
        return execution;
      } catch (error) {
        if (record.started) finish(executionId);
        else {
          if (!record.custom) execution.terminate();
          executions.delete(executionId);
        }
        throw error;
      }
    },
    get taskExecutions() { return [...executions.values()].map(e => e.execution); },
    onDidStartTask: start.event,
    onDidEndTask: end.event,
    onDidStartTaskProcess: processStart.event,
    onDidEndTaskProcess: processEnd.event,
  };
}

module.exports = { createTasks };
