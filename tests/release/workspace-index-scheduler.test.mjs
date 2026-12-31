import { expect, test } from 'bun:test';

function pending() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const flush = () => new Promise(done => setImmediate(done));

async function fixture(overrides = {}) {
  const { WorkspaceIndexScheduler } = await import("../../src/vs/workbench/contrib/sidexChat/browser/workspaceIndexScheduler.ts");
  const calls = [];
  const idle = new Set();
  const scheduler = new WorkspaceIndexScheduler({
    whenReady: Promise.resolve(),
    idle: callback => {
      idle.add(callback);
      return { dispose: () => idle.delete(callback) };
    },
    readAutoIndex: async () => null,
    context: async root => { calls.push('context ' + root); },
    watch: root => calls.push('watch ' + root),
    build: async root => { calls.push('build ' + root); },
    refresh: async root => { calls.push('refresh ' + root); },
    ...overrides,
  });
  const tick = async () => {
    await flush();
    for (const fn of [...idle]) {
      idle.delete(fn);
      fn();
    }
    await flush();
  };
  return { scheduler, calls, tick, idle };
}

test('auto-index waits for editor restoration then yields between the two native scans', async () => {
  const ready = pending();
  const context = pending();
  const { scheduler, calls, tick, idle } = await fixture({
    whenReady: ready.promise,
    context: async root => { calls.push('context ' + root); await context.promise; },
  });
  try {
    scheduler.activate('/app');
    await tick();
    expect(calls).toEqual([]);
    ready.resolve();
    await flush();
    expect(calls).toEqual([]);
    await tick();
    expect(calls).toEqual(['context /app']);
    const explicit = scheduler.ensureContext();
    scheduler.activate('/app');
    await tick();
    expect(calls).toEqual(['context /app']);
    context.resolve();
    expect(await explicit).toBe(true);
    await flush();
    expect(idle.size).toBe(1);
    expect(calls).not.toContain('build /app');
    await tick();
    await scheduler.refresh();
    expect(calls).toEqual(['context /app', 'watch /app', 'build /app', 'refresh /app']);
  } finally { scheduler.dispose(); }
});

test('disabled auto-index skips startup and periodic work but still supports on-demand context', async () => {
  for (const off of [false, 'false']) {
    const { scheduler, calls, tick } = await fixture({ readAutoIndex: async () => off });
    try {
      scheduler.activate('/off');
      await tick();
      await tick();
      await scheduler.refresh();
      expect(calls).toEqual([]);
      expect(await scheduler.ensureContext()).toBe(true);
      expect(await scheduler.ensureContext()).toBe(true);
      expect(calls).toEqual(['context /off']);
    } finally { scheduler.dispose(); }
  }
});

test('switch while native work runs drops stale watch, build and context and starts only latest root', async () => {
  const old = pending();
  const { scheduler, calls, tick } = await fixture({
    context: async root => { calls.push('context ' + root); if (root === '/old') await old.promise; },
  });
  try {
    scheduler.activate('/old');
    await tick();
    const result = scheduler.ensureContext();
    scheduler.activate('/intermediate');
    scheduler.activate('/new');
    await tick();
    expect(calls).toEqual(['context /old']);
    old.resolve();
    expect(await result).toBe(false);
    await tick();
    await tick();
    expect(calls).toEqual(['context /old', 'context /new', 'watch /new', 'build /new']);
  } finally { scheduler.dispose(); }
});

test('empty, closed and disposed workspaces cancel queued work even while the preference is pending', async () => {
  const pref = pending();
  const { scheduler, calls, tick, idle } = await fixture({ readAutoIndex: () => pref.promise });
  for (const path of [null, '.', '/', '']) {
    scheduler.activate(path);
    expect(await scheduler.ensureContext()).toBe(false);
  }
  scheduler.activate('/closed');
  await flush();
  expect(idle.size).toBe(1);
  scheduler.activate(null);
  expect(idle.size).toBe(0);
  scheduler.activate('/disposed');
  await tick();
  scheduler.dispose();
  pref.resolve(true);
  await tick();
  expect(await scheduler.ensureContext()).toBe(false);
  expect(calls).toEqual([]);
});

test('an off switch between idle slices prevents search builds and an off switch after build prevents refresh', async () => {
  let enabled = true;
  const { scheduler, calls, tick } = await fixture({ readAutoIndex: async () => enabled });
  try {
    scheduler.activate('/a');
    await tick();
    enabled = false;
    await tick();
    expect(calls).toEqual(['context /a']);
    enabled = true;
    scheduler.activate('/b');
    await tick();
    await tick();
    enabled = false;
    await scheduler.refresh();
    expect(calls).toEqual(['context /a', 'context /b', 'watch /b', 'build /b']);
  } finally { scheduler.dispose(); }
});

test('one failed context scan does not block the other index or a future explicit retry', async () => {
  let attempts = 0;
  const { scheduler, calls, tick } = await fixture({
    context: async () => { if (++attempts === 1) throw Error('fixture failure'); },
  });
  try {
    scheduler.activate('/a');
    await tick();
    await tick();
    expect(calls).toEqual(['build /a']);
    expect(await scheduler.ensureContext()).toBe(true);
    expect(attempts).toBe(2);
  } finally { scheduler.dispose(); }
});

test('the chat service schedules after editor restoration and uses on-demand context for explicit searches', async () => {
  const source = await Bun.file('src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts').text();
  expect(source).toContain('new WorkspaceIndexScheduler(');
  expect(source).toContain('editorGroupsService.whenRestored');
  expect(source).toContain('LifecyclePhase.Eventually');
  expect(source).toContain('runWhenGlobalIdle');
  expect(source).toMatch(/codebaseMatch\)[\s\S]{0,100}await this\._indexing\.ensureContext\(\)/);
  expect(source).toContain('this._indexing.scheduleRefresh()');
  expect(source).not.toContain('this._triggerWorkspaceIndexing()');
});

test('saving the auto-index setting re-evaluates the same root without a restart or duplicate full build', async () => {
  let enabled = false;
  const { scheduler, calls, tick } = await fixture({ readAutoIndex: async () => enabled });
  try {
    scheduler.activate('/app');
    await tick();
    enabled = true;
    scheduler.activate('/app', true);
    await tick();
    await tick();
    expect(calls).toEqual(['context /app', 'watch /app', 'build /app']);
    enabled = false;
    scheduler.activate('/app', true);
    await tick();
    enabled = true;
    scheduler.activate('/app', true);
    await tick();
    await tick();
    expect(calls.filter(c => c === 'build /app')).toHaveLength(1);
    expect(calls.at(-1)).toBe('refresh /app');
  } finally { scheduler.dispose(); }
});

test('the indexing toggle reads legacy preferences and saves a boolean before notifying chat', async () => {
  const ts = (await import('typescript')).default;
  const src = await Bun.file('src/vs/workbench/contrib/sidexChat/browser/settings/sections/indexingSection.ts').text();
  const method = src.slice(src.indexOf('private _addToggleRow('), src.lastIndexOf('}'));
  const code = ts.transpileModule('class Panel {' + method + '}', {compilerOptions:{target: ts.ScriptTarget.ES2022}}).outputText;
  const calls = [];
  const api = { INSTANCE: { refreshAutoIndex: () => calls.push('refresh') } };
  let toggle;
  const document = {createElement() {
    const el = { appendChild() {}, addEventListener(key, fn) { this[key] = fn; toggle = this; } };
    const classes = new Set();
    el.classList = { add: cls => classes.add(cls), remove: cls => classes.delete(cls),
      contains: cls => classes.has(cls), toggle: cls => classes.has(cls) ? classes.delete(cls) : classes.add(cls) };
    Object.defineProperty(el,'className',{set: name => name.split(' ').forEach(cls => classes.add(cls))});
    return el;
  }};
  const Panel = new Function('SidexChatService', 'document', code + '; return Panel;')(api, document);
  for (const value of ['false', false, 'true', true]) {
    const panel = new Panel();
    const save = pending();
    panel._invoke = async (cmd, args) => {
      if (cmd === 'settings_get') return value;
      calls.push(args.value);
      await save.promise;
    };
    panel._addToggleRow(document.createElement(), '', '', 'sidex.indexing.autoIndex', true);
    await flush();
    expect(toggle.classList.contains('on')).toBe(String(value) === 'true');
    toggle.click();
    expect(calls.splice(0)).toEqual([String(value) === 'false']);
    save.resolve();
    await flush();
    expect(calls.splice(0)).toEqual(['refresh']);
  }
});
