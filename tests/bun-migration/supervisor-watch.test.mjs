import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('supervisor heartbeat detects a stopped parent even when its PID probe reports alive', () => {
  const { createSupervisorWatch } = require('../../src-tauri/extension-host/supervisor-watch.cjs');
  let now = 0;
  const watch = createSupervisorWatch({ now: () => now, timeout: 3000 });
  watch.heartbeat();
  now = 2000;
  assert.equal(watch.expired(), false);
  watch.heartbeat();
  now = 4999;
  assert.equal(watch.expired(), false);
  now = 5000;
  assert.equal(watch.expired(), true);
});

test('supervisor heartbeat allows startup grace but never waits forever', () => {
  const { createSupervisorWatch } = require('../../src-tauri/extension-host/supervisor-watch.cjs');
  let now = 0;
  const watch = createSupervisorWatch({ now: () => now, startupGrace: 10000 });
  now = 9999;
  assert.equal(watch.expired(), false);
  now = 10000;
  assert.equal(watch.expired(), true);
});
