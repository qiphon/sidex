'use strict';

// Debug launches pass a reference to a live run, never the run's callbacks.
const runReferences = new WeakMap();

function range(r) {
  return r
    ? {
        startLineNumber: r.start.line + 1,
        startColumn: r.start.character + 1,
        endLineNumber: r.end.line + 1,
        endColumn: r.end.character + 1
      }
    : null;
}
function location(loc) {
  if (loc) return { uri: loc.uri, range: range(loc.range) };
}
function message(m) {
  return {
    type: 0,
    message: m.message ?? String(m),
    expected: m.expectedOutput,
    actual: m.actualOutput,
    location: location(m.location),
    contextValue: m.contextValue,
    stackTrace: m.stackTrace?.map(frame => ({
      label: frame.label,
      uri: frame.uri,
      position: frame.position && { lineNumber: frame.position.line + 1, column: frame.position.character + 1 }
    }))
  };
}

function coverageCount(count) {
  if (!count) return undefined;
  const { covered, total } = count;
  if (covered < 0 || total < 0 || covered > total) throw new Error('Invalid test coverage count');
  return { covered, total };
}
function coverageLocation(value) {
  return value && ('line' in value ? { lineNumber: value.line + 1, column: value.character + 1 } : range(value));
}
function coverageDetail(detail) {
  if (detail.executed < 0) throw new Error('Invalid test coverage count');
  const common = { count: detail.executed, location: coverageLocation(detail.location) };
  if (!('branches' in detail)) return { ...common, type: 0, name: detail.name };
  const branches = detail.branches?.length ? detail.branches.map(b => ({
    count: b.executed, location: coverageLocation(b.location), label: b.label
  })) : undefined;
  return { ...common, type: 1, branches };
}

function install(api, { register, emit, next, currentWindow, request }) {
  const sessions = new Set();
  // Completed runs still answer coverage requests until their results are removed.
  const retained = new Map();
  const requests = new WeakMap();
  const profiles = new WeakMap();
  const paths = new WeakMap();
  const controllers = new Map();
  const results = new api.EventEmitter();

  function createTestController(id, label) {
    if (!id || id.includes('\0') || controllers.has(id)) throw new Error('Invalid or duplicate test controller ' + id);
    const runProfiles = new Map();
    const items = new Map();
    // A root item has no public parent but still belongs to a collection.
    // Remember ownership independently so moving it cannot publish two paths.
    const containers = new WeakMap();
    let disposed = false,
      queued = false;
    let rootResolved = false;
    const expanded = new WeakSet();
    function changed() {
      if (queued || disposed) return;
      queued = true;
      queueMicrotask(flush);
    }
    function flush() {
      if (!queued || disposed) return;
      queued = false;
      emit('testController', { handle: registration.handle, ...describe() });
    }
    function collection(parent) {
      const values = new Map();
      function validate(item) {
        if (!containers.has(item)) throw new Error('Test item must belong to this controller');
        for (let p = parent; p; p = p.parent) if (p === item) throw new Error('Cyclic test tree');
      }
      function detach(item) {
        containers.set(item, undefined);
        item.parent = undefined;
      }
      return {
        get size() {
          return values.size;
        },
        [Symbol.iterator]: () => values.entries(),
        get: key => values.get(key),
        forEach(fn, thisArg) {
          values.forEach(item => fn.call(thisArg, item, this));
        },
        add(item) {
          validate(item);
          if (values.get(item.id) === item) return;
          const old = values.get(item.id);
          if (old) detach(old);
          containers.get(item)?.delete(item.id);
          containers.set(item, this);
          values.set(item.id, item);
          item.parent = parent;
          changed();
        },
        replace(list) {
          const ids = new Set(list.map(i => i.id));
          if (ids.size !== list.length) throw new Error('Duplicate test ids');
          for (const item of list) validate(item);
          for (const old of values.values()) detach(old);
          values.clear();
          for (const item of list) this.add(item);
          changed();
        },
        delete(key) {
          const item = values.get(key);
          if (item) {
            values.delete(key);
            detach(item);
            changed();
          }
        }
      };
    }
    function createItem(key, name, uri) {
      if (!key || key.includes('\0')) throw new Error('Invalid test id');
      const item = { id: key, uri, parent: undefined };
      containers.set(item, undefined);
      item.children = collection(item);
      for (const [k, initial] of Object.entries({
        label: name,
        range: undefined,
        canResolveChildren: false,
        busy: false,
        tags: [],
        description: undefined,
        error: undefined,
        sortText: undefined
      })) {
        let value = initial;
        Object.defineProperty(item, k, {
          enumerable: true,
          get: () => value,
          set: v => {
            if (value !== v) {
              value = v;
              changed();
            }
          }
        });
      }
      return item;
    }
    function describe() {
      const tree = [];
      items.clear();
      function visit(collection, prefix) {
        for (const [key, item] of collection) {
          const path = prefix + '\0' + key;
          paths.set(item, path);
          items.set(path, item);
          tree.push({
            id: path,
            label: item.label,
            uri: item.uri,
            range: range(item.range),
            busy: item.busy,
            tags: item.tags.map(t => id + '\0' + t.id),
            description: item.description ?? null,
            error: item.error ?? null,
            sortText: item.sortText ?? null,
            expand: item.canResolveChildren ? (expanded.has(item) ? 3 : 1) : 0
          });
          visit(item.children, path);
        }
      }
      visit(controller.items, id);
      return {
        id,
        label: controller.label,
        canRefresh: !!controller.refreshHandler,
        expand: controller.resolveHandler && !rootResolved ? 1 : 3,
        items: tree,
        profiles: [...runProfiles].map(([profileId, p]) => ({
          controllerId: id,
          profileId,
          label: p.label,
          group: 1 << p.kind,
          isDefault: p.isDefault,
          tag: p.tag ? id + '\0' + p.tag.id : null,
          hasConfigurationHandler: !!p.configureHandler,
          supportsContinuousRun: p.supportsContinuousRun
        }))
      };
    }
    function createRunProfile(name, kind, runHandler, isDefault = false, tag, supportsContinuousRun = false) {
      const profileId = next();
      const changedDefault = new api.EventEmitter();
      const profile = new Proxy(
        {
          label: name,
          kind,
          runHandler,
          isDefault,
          tag,
          supportsContinuousRun,
          onDidChangeDefault: changedDefault.event,
          dispose() {
            runProfiles.delete(profileId);
            changedDefault.dispose();
            changed();
          }
        },
        {
          set(target, key, value) {
            if (target[key] !== value) {
              target[key] = value;
              changed();
              if (key === 'isDefault') changedDefault.fire(value);
            }
            return true;
          }
        }
      );
      profiles.set(profile, { profileId, controllerId: id });
      runProfiles.set(profileId, profile);
      changed();
      return profile;
    }
    function createTestRun(req, name = controller.label, persist = true) {
      flush();
      const parent = requests.get(req);
      const windowId = parent?.windowId ?? currentWindow();
      const runId = parent?.runId ?? 'sidex-run-' + next();
      const taskId = 'sidex-test-' + next();
      const source = new api.CancellationTokenSource();
      const removed = new api.EventEmitter();
      const reports = new Map();
      const common = { windowId, runId, taskId, id };
      const own = !parent?.runId;
      const profile = profiles.get(req.profile);
      const done = Promise.withResolvers();
      const state = { ...common, source, controllerId: id, done: done.promise };
      sessions.add(state);
      parent?.tasks.add(state);
      emit('testStart', {
        ...common,
        name,
        own,
        persist,
        include: req.include?.map(i => paths.get(i)) ?? [id],
        exclude: req.exclude?.map(i => paths.get(i)) ?? [],
        profile: profile && { group: 1 << req.profile.kind, id: profile.profileId },
        continuous: !!req.continuous,
        preserveFocus: !!req.preserveFocus
      });
      function itemPath(item) {
        const testId = paths.get(item);
        if (!testId || !containers.has(item)) throw new Error('Test item must belong to this controller');
        return testId;
      }
      function report(item, result, duration, messages) {
        if (!sessions.has(state)) return;
        flush();
        emit('testState', {
          ...common,
          testId: itemPath(item),
          state: result,
          duration,
          messages: messages && [].concat(messages).map(message)
        });
      }
      function end() {
        if (!sessions.delete(state)) return;
        emit('testEnd', { ...common, own });
        source.dispose();
        done.resolve();
      }
      state.end = end;
      const run = {
        name,
        token: source.token,
        isPersisted: persist,
        onDidDispose: removed.event,
        end,
        addCoverage(report) {
          if (!sessions.has(state)) return;
          flush();
          const coverageId = [runId, taskId, report.uri.toString()].join('\0');
          const testIds = (report.includesTests ?? []).map(item => {
            const path = paths.get(item);
            if (items.get(path) !== item) throw new Error('Test item must belong to this controller');
            return path;
          });
          const coverage = {
            id: coverageId, uri: report.uri, statement: coverageCount(report.statementCoverage),
            branch: coverageCount(report.branchCoverage), declaration: coverageCount(report.declarationCoverage),
            testIds: testIds.length ? testIds : undefined
          };
          reports.set(coverageId, { report, testIds });
          emit('testCoverage', { ...common, coverage });
        },
        enqueued: item => report(item, 1),
        started: item => report(item, 2),
        passed: (item, d) => report(item, 3, d),
        failed: (item, m, d) => report(item, 4, d, m),
        skipped: item => report(item, 5),
        errored: (item, m, d) => report(item, 6, d, m),
        appendOutput(output, loc, item) {
          if (!sessions.has(state)) return;
          flush();
          emit('testOutput', { ...common, output, location: location(loc), testId: item && itemPath(item) });
        }
      };
      runReferences.set(run, { windowId, runId, taskId });
      retained.set(taskId, {
        ...common,
        async details(coverageId, testId, token) {
          const entry = reports.get(coverageId);
          if (!entry || token.isCancellationRequested) return [];
          const { report, testIds } = entry;
          const item = testId && report.includesTests?.[testIds.indexOf(testId)];
          if (testId && !item) return [];
          const details = item
            ? await req.profile?.loadDetailedCoverageForTest?.(run, report, item, token)
            : await req.profile?.loadDetailedCoverage?.(run, report, token);
          return token.isCancellationRequested || !retained.has(taskId) ? [] : (details ?? []).map(coverageDetail);
        },
        dispose() {
          if (!retained.delete(taskId)) return;
          runReferences.delete(run);
          reports.clear();
          removed.fire();
          removed.dispose();
        }
      });
      return run;
    }
    const controller = new Proxy(
      {
        id,
        label,
        items: collection(),
        refreshHandler: undefined,
        createTestItem: createItem,
        createRunProfile,
        createTestRun,
        invalidateTestResults(list) {
          flush();
          emit('testRetire', { id, ids: list ? [].concat(list).map(i => paths.get(i)) : [id] });
        },
        dispose() {
          registration.dispose();
        }
      },
      {
        set(target, key, value) {
          target[key] = value;
          changed();
          return true;
        }
      }
    );
    const context = {
      controller,
      items,
      runProfiles,
      flush,
      async expand(testId, levels) {
        const item = items.get(testId);
        if (!item && testId !== id) return;
        if (item ? item.canResolveChildren && !expanded.has(item) : !rootResolved) {
          await controller.resolveHandler?.(item);
          if (item) expanded.add(item);
          else rootResolved = true;
          changed();
          flush();
        }
        if (levels === 0) return;
        for (const [, child] of item?.children ?? controller.items) await this.expand(paths.get(child), levels - 1);
      },
      close() {
        disposed = true;
        controllers.delete(id);
        for (const p of runProfiles.values()) p.dispose();
        for (const s of sessions) if (s.controllerId === id) cancelState(s);
        for (const run of retained.values()) if (run.id === id) run.dispose();
      }
    };
    const registration = register('testController', context, describe);
    controllers.set(id, context);
    return controller;
  }
  Object.assign(api.tests, {
    createTestController,
    onDidChangeTestResults: results.event,
    async runTests(req, token) {
      if (token?.isCancellationRequested) return;
      const p = profiles.get(req.profile);
      if (!p) throw new Error('Select a registered test profile');
      controllers.get(p.controllerId).flush();
      return request('requestTests', {
        group: 1 << req.profile.kind,
        targets: [{ ...p, testIds: req.include?.map(i => paths.get(i)) ?? [p.controllerId] }],
        exclude: req.exclude?.map(i => paths.get(i)),
        continuous: req.continuous,
        preserveFocus: req.preserveFocus
      });
    }
  });
  return {
    async refreshTests(_, ctx, token) {
      await ctx.controller.refreshHandler?.(token);
      ctx.flush();
    },
    async expandTest(msg, ctx) {
      await ctx.expand(msg.testId, msg.levels);
    },
    async configureTest(msg, ctx) {
      await ctx.runProfiles.get(msg.profileId)?.configureHandler?.();
    },
    async runTests(msg, ctx, token) {
      ctx.flush();
      const profile = ctx.runProfiles.get(msg.profileId);
      if (!profile) throw new Error('Test profile was removed');
      const include = msg.include.includes(ctx.controller.id)
        ? undefined
        : msg.include.map(i => ctx.items.get(i)).filter(Boolean);
      if (include?.length === 0) return;
      const req = new api.TestRunRequest(
        include,
        (msg.exclude ?? []).map(i => ctx.items.get(i)).filter(Boolean),
        profile,
        !!msg.continuous,
        msg.preserveFocus
      );
      const source = new api.CancellationTokenSource();
      const state = { ...msg, source, controllerId: ctx.controller.id, tasks: new Set() };
      requests.set(req, state);
      sessions.add(state);
      const cancel = token.onCancellationRequested(() => cancelState(state));
      try {
        await profile.runHandler(req, source.token);
        await Promise.all([...state.tasks].map(s => s.done));
      } finally {
        for (const task of state.tasks) task.end();
        requests.delete(req);
        cancel.dispose();
        sessions.delete(state);
        source.dispose();
      }
    },
    cancelTests({ windowId, runId, taskId }) {
      for (const s of sessions)
        if (s.windowId === windowId && (!runId || runId === s.runId) && (!taskId || taskId === s.taskId))
          cancelState(s);
    },
    coverageDetails({ coverageId, testId, windowId }, _, token) {
      const [, taskId] = coverageId.split('\0');
      const run = retained.get(taskId);
      return run && run.windowId === windowId ? run.details(coverageId, testId, token) : [];
    },
    disposeTestRun({ runId, windowId }) {
      for (const run of retained.values()) if (run.windowId === windowId && (!runId || run.runId === runId)) run.dispose();
    },
    defaultTestProfiles({ defaults }) {
      for (const [id, list] of Object.entries(defaults)) {
        const ctx = controllers.get(id);
        if (!ctx) continue;
        for (const [profileId, profile] of ctx.runProfiles) profile.isDefault = list.includes(profileId);
      }
    },
    completedTest() {
      results.fire();
    }
  };
  function cancelState(state) {
    if (!state.source.token.isCancellationRequested) state.source.cancel();
    for (const task of state.tasks ?? []) cancelState(task);
    state.end?.();
  }
}
function debugReference(run, windowId) {
  const value = runReferences.get(run);
  if (value && value.windowId === windowId) return { runId: value.runId, taskId: value.taskId };
}
module.exports = { install, debugReference };
