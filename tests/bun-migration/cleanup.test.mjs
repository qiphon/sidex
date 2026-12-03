import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import { fixture, stopChild } from './helpers.mjs';

test('child cleanup waits for process close before returning', async () => {
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  let closed = false;
  child.kill = () => {
    setImmediate(() => {
      child.signalCode = 'SIGTERM';
      child.emit('exit', null, 'SIGTERM');
      setImmediate(() => { closed = true; child.emit('close', null, 'SIGTERM'); });
    });
    return true;
  };
  await stopChild(child);
  assert.equal(closed, true);
});

test('fixture can be removed after its real child exits', async () => {
  const f = fixture('sidex-cleanup-');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: f.root, stdio: 'ignore' });
  try {
    await once(child, 'spawn');
    await stopChild(child);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    f.dispose();
    assert.equal(fs.existsSync(f.root), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'close'); }
    f.dispose();
  }
});
