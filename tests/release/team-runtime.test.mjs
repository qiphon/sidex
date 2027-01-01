import { expect, test } from 'bun:test';
import { TeamRuntime } from '../../src/vs/workbench/contrib/sidexChat/browser/teamRuntime.ts';

const a = { id: 'a', title: 'Analyze', goal: 'Check incremental sync', paths: ['src/a.ts'] };
const b = { id: 'b', title: 'Benchmark', goal: 'Measure latency', paths: ['src/b.ts'] };
const c = { id: 'c', title: 'Combine', goal: 'Compare results', paths: ['src/report.ts'], dependsOn: ['b', 'a'] };
const plan = tasks => ({ output: '\x60\x60\x60json\n' + JSON.stringify({ tasks }) + '\n\x60\x60\x60' });

function fixture({ tasks = [a, b], respond, ...options } = {}) {
  const requests = [];
  const changes = [];
  const runtime = new TeamRuntime({
    model: 'main',
    workerModel: 'code',
    reviewerModel: 'audit',
    onChange: state => changes.push(state),
    run: async request => {
      requests.push(request);
      const { id } = request.task;
      const answer = await respond?.(request);
      if (answer) return answer;
      if (id === 'planner') return plan(tasks);
      if (id === 'reviewer') return { output: '{"passed":true,"summary":"checked"}' };
      return { output: id + ' result' };
    },
    ...options
  });
  const task = id => runtime.snapshot.tasks.find(t => t.id === id);
  const calls = id => requests.filter(r => r.task.id === id);
  return { runtime, task, requests, changes, calls };
}

test('independent workers overlap, prerequisites precede review and one main summary', async () => {
  const release = Promise.withResolvers();
  const { runtime, task, changes, calls, requests } = fixture({
    tasks: [c, a, b], // deliberately not topologically sorted
    respond: ({ task }) => task.id === 'a' ? release.promise : undefined
  });
  const turn = runtime.start('优化首次打开');
  await Bun.sleep(0);
  expect(task('a').status).toBe('running');
  expect(task('b').status).toBe('completed');
  expect(task('c').status).toBe('waiting');
  expect(calls('reviewer')).toHaveLength(0);
  release.resolve({ output: 'a result' });
  const result = await turn;
  expect(calls('c')[0].prompt).toContain('a result');
  expect(calls('c')[0].prompt).toContain('b result');
  expect(calls('b')[0].prompt).not.toContain('a result');
  expect(requests.map(r => r.task.model)).toEqual(['main', 'code', 'code', 'code', 'audit', 'main']);
  expect(requests.map(r => r.readOnly)).toEqual([true, false, false, false, true, true]);
  expect(calls('reviewer')[0].prompt).toContain('c result');
  expect(calls('summary')[0].prompt).toContain('checked');
  expect(calls('planner')[0].prompt).toContain('优化首次打开');
  expect(result.status).toBe('completed');
  expect(result.summary).toBe('summary result');
  expect(result.usage.costUSD).toBeUndefined();
  expect(changes.some(s => s.tasks.filter(t => t.status === 'running').length === 2)).toBe(true);
  // Observer and caller snapshots cannot mutate the scheduler or submit a second run.
  changes.at(-1).tasks[0].model = 'changed';
  result.tasks[1].dependsOn.push('x');
  expect(task('planner').model).toBe('main');
  expect(task('c').dependsOn).not.toContain('x');
  await runtime.start('duplicate');
  expect(calls('planner')).toHaveLength(1);
});

test('limit concurrency, serialize intersecting write scopes and retain read-only authority', async () => {
  for (const options of [{ concurrency: 1 }, { tasks: [a, { ...b, paths: ['src/A.ts'] }] }, { readOnly: true }]) {
    const gate = Promise.withResolvers();
    const { runtime, requests, task } = fixture({
      ...options,
      respond: req => req.task.id === 'a' ? gate.promise : undefined
    });
    const turn = runtime.start('check');
    await Bun.sleep(0);
    expect(task('b').status).toBe(options.readOnly ? 'completed' : 'queued');
    gate.resolve({ output: 'ok' });
    expect((await turn).status).toBe('completed');
    if (options.readOnly) expect(requests.every(r => r.readOnly)).toBe(true);
  }
});

test('invalid, unsupported, cyclic, unsafe and oversized plans never execute tools', async () => {
  const plans = [
    [], [a], [a, a], [a, { ...b, id: 'planner' }], [a, { ...b, dependsOn: ['missing'] }],
    [{ ...a, dependsOn: ['b'] }, { ...b, dependsOn: ['a'] }],
    [a, { ...b, paths: 'src' }], [a, { ...b, goal: '' }],
    ...['../x', 'a/../b', '/etc/example', 'C:/Example', '..\\x', '*'].map(path => [a, { ...b, paths: [path] }]),
    Array.from({ length: 30 }, (_, i) => ({ ...a, id: 'w' + i }))
  ];
  for (const tasks of plans) {
    const { runtime, requests } = fixture({ tasks });
    const result = await runtime.start('check');
    expect(result.status).toBe('failed');
    expect(result.error).toBeTruthy();
    expect(requests).toHaveLength(1);
  }
  const { runtime, requests } = fixture({ model: '' });
  expect((await runtime.start('check')).status).toBe('failed');
  expect(requests).toHaveLength(0);
});

test('stop one task, block descendants, retry only that branch and ignore superseded events', async () => {
  const gate = Promise.withResolvers();
  const { runtime, task, calls } = fixture({
    tasks: [a, b, c],
    respond: ({ task }) => task.id === 'a' && task.attempt === 1 ? gate.promise : undefined
  });
  const turn = runtime.start('run');
  await Bun.sleep(0);
  runtime.cancel('a');
  expect((await turn).status).toBe('partial');
  expect(task('a').status).toBe('cancelled');
  expect(task('c').status).toBe('blocked');
  expect(task('reviewer').status).toBe('blocked');
  expect(task('b').status).toBe('completed');
  expect(calls('a')[0].signal.aborted).toBe(true);
  expect(calls('b')[0].signal.aborted).toBe(false);
  expect(calls('summary')[0].prompt).toContain('cancelled');
  const retry = runtime.retry('a');
  await runtime.retry('a');
  expect((await retry).status).toBe('completed');
  calls('a')[0].reportUsage({ costUSD: 100 });
  gate.resolve({ output: 'old output' });
  await Bun.sleep(0);
  expect(task('a').output).toBe('a result');
  expect(task('a').usage.costUSD).toBeUndefined();
  expect(calls('b')).toHaveLength(1);
  expect(calls('a')).toHaveLength(2);
  expect(calls('c')).toHaveLength(1);
  expect(calls('summary')).toHaveLength(2);
});

test('targeted follow-ups wait for the current call, are delivered once and reach their own task', async () => {
  const release = Promise.withResolvers();
  const { runtime, task, calls } = fixture({
    tasks: [a, b, c],
    respond: req => req.task.id === 'a' && req.task.attempt === 1 ? release.promise : undefined
  });
  const turn = runtime.start('run');
  expect(runtime.supplement('main', 'final detail')).toBe(true);
  await Bun.sleep(0);
  expect(runtime.supplement('missing', 'no')).toBe(false);
  expect(runtime.supplement('b', 'completed')).toBe(false);
  expect(runtime.supplement('a', 'focus on fixtures')).toBe(true);
  expect(runtime.supplement('reviewer', 'verify evidence')).toBe(true);
  expect(task('a').supplements[0].delivered).toBe(false);
  release.resolve({ output: 'already edited' });
  await turn;
  expect(calls('a')).toHaveLength(2);
  expect(calls('a')[1].prompt).toContain('already edited');
  expect(calls('a')[1].prompt).toContain('focus on fixtures');
  expect(calls('b')[0].prompt).not.toContain('focus on fixtures');
  expect(calls('reviewer')[0].prompt).toContain('verify evidence');
  expect(calls('summary')[0].prompt).toContain('final detail');
  expect(task('a').supplements[0].delivered).toBe(true);
});

test('cancel all terminates unresponsive active work without starting queued work or a summary', async () => {
  const { runtime, requests } = fixture({
    tasks: [a, b, c],
    respond: ({ task }) => task.role === 'worker' ? new Promise(() => {}) : undefined
  });
  const turn = runtime.start('go');
  await Bun.sleep(0);
  runtime.cancel();
  expect((await turn).status).toBe('cancelled');
  expect(requests.map(r => r.task.id)).toEqual(['planner', 'a', 'b']);
  expect(requests.slice(1).every(r => r.signal.aborted)).toBe(true);
  expect(runtime.snapshot.tasks.every(t => ['completed', 'cancelled'].includes(t.status))).toBe(true);
});

test('timeout, transport failures, negative reviews and malformed responses cannot report success', async () => {
  const { runtime, task, calls } = fixture({
    timeoutMs: 40,
    respond({ task }) {
      if (task.id === 'b') throw new Error('Disconnected');
      if (task.id === 'a') return new Promise(() => {});
    }
  });
  expect((await runtime.start('go')).status).toBe('failed');
  expect(task('a').status).toBe('failed');
  expect(calls('a')[0].signal.aborted).toBe(true);
  expect(task('b').error).toContain('Disconnected');
  for (const output of ['{"passed":false,"summary":"tests failed"}', 'not JSON', '']) {
    const review = fixture({ respond: req => req.task.role === 'reviewer' ? { output } : undefined });
    expect((await review.runtime.start('go')).status).toBe('partial');
    expect(review.task('reviewer').status).toBe('failed');
  }
});

test('actual usage includes planner, workers, review and summary, while a budget stops further calls', async () => {
  function counted(options) {
    return fixture({ respond: req => req.reportUsage({ inputTokens: 10, outputTokens: 3, costUSD: 0.1 }), ...options });
  }
  const { runtime, task } = counted({ budgetUSD: 1 });
  const result = await runtime.start('test');
  expect(result.status).toBe('completed');
  expect(result.usage).toEqual({ inputTokens: 50, outputTokens: 15, costUSD: 0.5 });
  expect(task('a').usage.costUSD).toBe(0.1);
  const capped = counted({ budgetUSD: 0.1 });
  expect((await capped.runtime.start('test')).status).toBe('failed');
  expect(capped.requests).toHaveLength(1);
  expect(capped.runtime.snapshot.retryable).toBe(false);
  const unknown = fixture({ budgetUSD: 1 });
  expect((await unknown.runtime.start('test')).status).toBe('failed');
  expect(unknown.requests).toHaveLength(1);
});

test('failed planning can be retried without replaying a successful plan or reassigning model authority', async () => {
  const { runtime, calls } = fixture({
    tasks: [{ ...a, model: 'forbidden', role: 'planner' }, b],
    respond: req => req.task.id === 'planner' && req.task.attempt === 1 ? { output: 'invalid' } : undefined
  });
  expect((await runtime.start('test')).status).toBe('failed');
  expect((await runtime.retry('planner')).status).toBe('completed');
  expect(calls('a')[0].task.model).toBe('code');
  expect(calls('a')[0].task.role).toBe('worker');
});

test('tasks without a declared scope stay read-only, missing prices remain unknown in totals', async () => {
  const { runtime, calls } = fixture({
    tasks: [a, { ...b, paths: [] }],
    respond(req) {
      req.reportUsage({ inputTokens: 2, costUSD: req.task.id === 'b' ? undefined : 0.1 });
    }
  });
  const result = await runtime.start('review');
  expect(calls('b')[0].readOnly).toBe(true);
  expect(result.usage.inputTokens).toBe(10);
  expect(result.usage.costUSD).toBeUndefined();
});

test('cancelling and immediately retrying during another task cannot lose the retry to the old attempt', async () => {
  const release = Promise.withResolvers();
  const { runtime, calls } = fixture({
    respond: req => req.task.id === 'a' && req.task.attempt === 1 ? new Promise(() => {}) :
      req.task.id === 'b' ? release.promise : undefined
  });
  const turn = runtime.start('run');
  await Bun.sleep(0);
  runtime.cancel('a');
  const retry = runtime.retry('a');
  await Bun.sleep(0);
  release.resolve({ output: 'other worker done' });
  await turn;
  expect((await retry).status).toBe('completed');
  expect(calls('a')).toHaveLength(2);
  expect(calls('b')).toHaveLength(1);
});

test('sequential additions do not resubmit an already delivered instruction', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const { runtime, calls } = fixture({
    respond: req => req.task.id === 'a' ? [first.promise, second.promise][req.task.attempt - 1] : undefined
  });
  const turn = runtime.start('run');
  await Bun.sleep(0);
  runtime.supplement('a', 'first action');
  first.resolve({ output: 'ready' });
  await Bun.sleep(0);
  runtime.supplement('a', 'second action');
  second.resolve({ output: 'edited once' });
  await turn;
  expect(calls('a')[2].prompt).toContain('second action');
  expect(calls('a')[2].prompt).not.toContain('first action');
});

test('final usage at the exact cap need not discard the verified summary', async () => {
  const { runtime } = fixture({
    budgetUSD: 5,
    respond: req => req.reportUsage({ costUSD: 1 })
  });
  expect((await runtime.start('verify')).status).toBe('completed');
});
