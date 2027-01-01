import { expect, test } from 'bun:test';
import { TeamRuntime } from '../../src/vs/workbench/contrib/sidexChat/browser/teamRuntime.ts';

const steps = [
  { id: 'a', title: 'Build', goal: 'Implement a', paths: ['a.ts'] },
  { id: 'b', title: 'Test', goal: 'Check a', paths: ['b.ts'], dependsOn: ['a'] },
];
const plan = { output: JSON.stringify({ tasks: steps }) };
const review = { output: '{"passed":true,"summary":"verified"}' };
const disk = data => JSON.parse(JSON.stringify(data));

function fixture(options = {}, respond) {
  const requests = [];
  const saves = [];
  const runtime = new TeamRuntime({
    model: 'main',
    workerModel: 'code',
    reviewerModel: 'audit',
    ...options,
    onChange() {
      if (runtime.checkpoint) saves.push(disk(runtime.checkpoint()));
    },
    async run(request) {
      requests.push(request);
      const answer = await respond?.(request);
      if (answer) return answer;
      if (request.task.role === 'planner') return plan;
      if (request.task.role === 'reviewer') return review;
      return { output: request.task.id + ' output' };
    },
  });
  return { runtime, requests, saves, ids: () => requests.map(r => r.task.id) };
}

async function checkpointAt(id, options = {}, respond) {
  const original = fixture(options, req => {
    const answer = respond?.(req);
    return req.task.id === id ? new Promise(() => {}) : answer;
  });
  const run = original.runtime.start('original goal');
  await Bun.sleep(0);
  try {
    expect(original.ids().at(-1)).toBe(id);
    return disk(original.runtime.checkpoint());
  } finally {
    original.runtime.cancel();
    await run;
  }
}

test('restart at each scheduler boundary skips completed stages and preserves the handoff', async () => {
  const order = ['planner', 'a', 'b', 'reviewer', 'summary'];
  for (const [index, id] of order.entries()) {
    const saved = await checkpointAt(id);
    const resumed = fixture();
    const result = resumed.runtime.resume(saved);
    expect(resumed.saves[0].snapshot.tasks.find(t => t.id === id).attempt).toBe(2);
    const duplicate = resumed.runtime.resume(saved);
    saved.snapshot.tasks[0].goal = 'changed';
    const final = await result;
    expect(await duplicate).toEqual(final);
    expect(resumed.ids()).toEqual(order.slice(index));
    expect(final.status).toBe('completed');
    expect(final.tasks[0].goal).toBe('original goal');
    expect(final.tasks.slice(0, index).every(t => t.attempt === 1)).toBe(true);
    if (id === 'b') {
      expect(resumed.requests[0].prompt).toContain('a output');
      expect(resumed.requests[0].prompt).toContain('interrupted');
    }
    expect(resumed.requests.at(-1).prompt).toContain('verified');
    const finished = fixture();
    expect(await finished.runtime.resume(disk(resumed.runtime.checkpoint()))).toEqual(disk(final));
    expect(finished.ids()).toEqual([]);
  }
});

test('mid-follow-up interruption preserves the prior result and only unacknowledged updates', async () => {
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const original = fixture({}, req => {
    if (req.task.id === 'a') return [first.promise, second.promise][req.task.attempt - 1] ?? new Promise(() => {});
  });
  const run = original.runtime.start('follow up');
  await Bun.sleep(0);
  original.runtime.supplement('a', 'already addressed');
  first.resolve({ output: 'initial work' });
  await Bun.sleep(0);
  original.runtime.supplement('a', 'pending instruction');
  second.resolve({ output: 'verified previous changes' });
  await Bun.sleep(0);
  original.runtime.supplement('main', 'summary note');
  try {
    const resumed = fixture();
    await resumed.runtime.resume(disk(original.runtime.checkpoint()));
    expect(resumed.ids()).toEqual(['a', 'b', 'reviewer', 'summary']);
    expect(resumed.requests[0].prompt).toContain('verified previous changes');
    expect(resumed.requests[0].prompt).toContain('pending instruction');
    expect(resumed.requests[0].prompt).not.toContain('already addressed');
    expect(resumed.requests.at(-1).prompt).toContain('summary note');
  } finally {
    original.runtime.cancel();
    await run;
  }
});

test('a second interruption retains parallel work and does not rerun cancelled or failed branches', async () => {
  const tasks = [...steps, { ...steps[0], id: 'c', paths: [] }, { ...steps[0], id: 'd', paths: [] }];
  const interrupted = fixture({ concurrency: 3 }, req => {
    if (req.task.id === 'planner') return { output: JSON.stringify({ tasks }) };
    if (req.task.id === 'c') throw new Error('worker failed');
    if (req.task.id !== 'a') return new Promise(() => {});
  });
  const run = interrupted.runtime.start('parallel');
  await Bun.sleep(0);
  interrupted.runtime.cancel('d');
  await Bun.sleep(0);
  try {
    const resumed = fixture();
    const again = resumed.runtime.resume(disk(interrupted.runtime.checkpoint()));
    const second = resumed.runtime.checkpoint();
    await again;
    const fresh = fixture();
    const final = await fresh.runtime.resume(disk(second));
    expect(fresh.ids()).toEqual(['b', 'summary']);
    expect(final.status).toBe('partial');
    expect(final.tasks.find(t => t.id === 'd').status).toBe('cancelled');
    expect(final.tasks.find(t => t.id === 'c').error).toBe('worker failed');
    expect(final.tasks.find(t => t.id === 'b').attempt).toBe(3);
  } finally {
    interrupted.runtime.cancel();
    await run;
  }
  const stopped = fixture();
  expect((await stopped.runtime.resume(disk(interrupted.runtime.checkpoint()))).status).toBe('cancelled');
  expect(stopped.ids()).toEqual([]);
});

test('usage deltas persist even mid-attempt and a restart cannot reset the budget', async () => {
  const counted = req => req.reportUsage({ inputTokens: 4, costUSD: 1 });
  const original = fixture({ budgetUSD: 4 }, req => {
    counted(req);
    if (req.task.id === 'b') return new Promise(() => {});
  });
  const turn = original.runtime.start('count');
  await Bun.sleep(0);
  try {
    const saved = original.saves.at(-1);
    expect(saved.spentUSD).toBe(3);
    expect(saved.snapshot.usage.inputTokens).toBe(12);
    expect(original.runtime.checkpoint().spentUSD).toBe(3);
    const resumed = fixture({ budgetUSD: 4 }, counted);
    const final = await resumed.runtime.resume(saved);
    expect(resumed.ids()).toEqual(['b']);
    expect(final.retryable).toBe(false);
    expect(final.usage.costUSD).toBe(4);
    expect(final.tasks.find(t => t.id === 'b').usage.costUSD).toBe(2);
  } finally {
    original.runtime.cancel();
    await turn;
  }
});

test('corrupt plans, inconsistent models, invalid accounting and permission upgrades fail synchronously', async () => {
  const checkpoint = await checkpointAt('b', { readOnly: true });
  for (const edit of [
    cp => (cp.snapshot.tasks[2].dependsOn = ['b']),
    cp => (cp.snapshot.tasks[2].model = 'other'),
    cp => (cp.snapshot.tasks[2].paths = ['../etc']),
    cp => (cp.snapshot.tasks[2].role = 'planner'),
    cp => (cp.snapshot.tasks[1].output = ''),
    cp => (cp.snapshot.tasks[2].status = 'unknown'),
    cp => (cp.snapshot.tasks[2].attempt = -1),
    cp => (cp.snapshot.tasks[4].supplements = [{}]),
    cp => (cp.snapshot.status = 'completed'),
    cp => (cp.spentUSD = -10),
    cp => (cp.settledCalls = -1),
    cp => (cp.budgetUSD = 25),
  ]) {
    const altered = disk(checkpoint);
    edit(altered);
    const f = fixture({ readOnly: true });
    expect(() => f.runtime.resume(altered)).toThrow();
    expect(f.ids()).toEqual([]);
  }
  const elevated = fixture();
  expect(() => elevated.runtime.resume(checkpoint)).toThrow();
  const restricted = fixture({ readOnly: true });
  await restricted.runtime.resume(await checkpointAt('b'));
  expect(restricted.requests.every(req => req.readOnly)).toBe(true);
});

test('a damaged status cannot cause a completed parallel worker to run again', async () => {
  const tasks = steps.map(({ dependsOn, ...task }) => task);
  const saved = await checkpointAt('b', {}, req =>
    req.task.id === 'planner' ? { output: JSON.stringify({ tasks }) } : undefined
  );
  const prior = saved.snapshot.tasks.find(t => t.id === 'a');
  expect(prior.status).toBe('completed');
  prior.status = 'queued';
  const resumed = fixture();
  expect(() => resumed.runtime.resume(saved)).toThrow();
  expect(resumed.ids()).toEqual([]);
});

test('a priced budget cannot proceed past an interrupted call with unknown pricing', async () => {
  const options = { budgetUSD: 2 };
  const saved = await checkpointAt('b', options, req =>
    req.reportUsage(req.task.id === 'b' ? { inputTokens: 10 } : { inputTokens: 10, costUSD: 0.1 })
  );
  const resumed = fixture(options);
  const result = await resumed.runtime.resume(saved);
  expect(resumed.ids()).toEqual([]);
  expect(result.retryable).toBe(false);
  expect(result.error).toContain('cost');
});
