import test from 'node:test';
import assert from 'node:assert/strict';
import { ProviderRequestQueue } from '../../src/vs/workbench/contrib/extensions/browser/providerRequestQueue.ts';

test('provider refresh coalesces concurrent activation events without losing a later refresh', async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let calls = 0;
  let concurrent = 0;
  let maxConcurrent = 0;
  const queue = new ProviderRequestQueue();
  const work = async () => {
    calls++;
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    if (calls === 1) await held;
    concurrent--;
  };
  const first = queue.run(work);
  const rest = Array.from({length:20},()=>queue.run(work));
  release();
  await Promise.all([first,...rest]);
  assert.equal(calls,2);
  assert.equal(maxConcurrent,1);
});

test('a failed capability request does not prevent subsequent refresh', async () => {
  const queue = new ProviderRequestQueue();
  await assert.rejects(queue.run(async()=>{throw new Error('timeout')}),/timeout/);
  let called = false;
  await queue.run(async()=>{called=true});
  assert.ok(called);
});
