import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { SelfCheck, TOKENIZATION_KEY } from '../../src/self-check.ts';

function fixture({ ai = false, value = 0, unavailable = false, aiFailure = false, server = {running: true, port: 1234, error: 'private path'}, writeFailure = false } = {}) {
  const calls = [], writes = [];
  let current = value;
  const check = new SelfCheck({
    invoke: async (command, args) => {
      calls.push([command, args]);
      if (command === 'server_endpoint') return server;
      if (command === 'extension_platform_status') {
        if (unavailable) throw Error('secret');
        return {running: true, totalCrashes: 2, sessionId: 'secret'};
      }
      if (command === 'self_check_ai_enabled') return ai;
      if (command === 'self_check_startup_status') return { observed: 10, failed: ['highlight-palette', 'secret path'], starting: ['extension-client'] };
      if (command === 'self_check_ai_summary') {
        if (aiFailure) throw Error('private-api-key');
        return 'Review configuration; no command execution.';
      }
      throw Error('unexpected command');
    },
    read: () => current,
    write: async (v) => { if (writeFailure) throw Error('private path'); current = v; writes.push(v); },
  });
  return {check, calls, writes, change: v => { current = v; }};
}

test('startup is single-flight and scans once; local diagnostics exclude raw sensitive fields', async () => {
  const {check, calls} = fixture({unavailable: true});
  const results = await Promise.all([check.start(), check.start(), check.start()]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(calls.filter(([c]) => c === 'server_endpoint').length, 1);
  assert.equal(results[0].checks.find(c => c.id === 'extension-host').status, 'unknown');
  assert.equal(results[0].ai.state, 'disabled');
  assert.ok(!JSON.stringify(results).includes('secret'));
  assert.ok(!JSON.stringify(results).includes('private path'));
  assert.match(results[0].checks.find(c => c.id === 'startup-services').message, /highlight-palette/);
  await check.run();
  assert.equal(calls.filter(([c]) => c === 'server_endpoint').length, 2);
});

test('AI errors retain local diagnostics; a manual scan before startup prevents duplicate requests', async () => {
  const {check, calls} = fixture({ ai: true, aiFailure: true, value: 5000 });
  const first = await check.run();
  assert.equal(first.ai.state, 'unavailable');
  assert.equal(first.fix, undefined);
  assert.ok(!JSON.stringify(first).includes('private-api-key'));
  await check.start();
  assert.equal(calls.filter(([c]) => c === 'self_check_ai_summary').length, 1);
});

test('AI receives only fixed diagnostic ids and status, and only when enabled', async () => {
  const {check, calls} = fixture({ai: true});
  const report = await check.start();
  assert.equal(report.ai.state, 'ready');
  const args = calls.find(([c]) => c === 'self_check_ai_summary')[1];
  assert.deepEqual(args.observations, report.checks.map(({id,status})=>({id,status})));
  assert.equal(report.checks.find(c => c.id === 'extension-host').status, 'warning');
  assert.equal(report.fix.key, TOKENIZATION_KEY);
});

test('configuration repairs require confirmation and reject stale values', async () => {
  const {check, writes, change} = fixture();
  await check.start();
  assert.equal(await check.applyFix(false), false);
  assert.deepEqual(writes, []);
  change(1000);
  assert.equal(await check.applyFix(true), false);
  assert.deepEqual(writes, []);
  change(0);
  await check.run();
  assert.equal(await check.applyFix(true), true);
  assert.deepEqual(writes, [5000]);
  assert.equal(await check.applyFix(true), false);
});

test('down and malformed server responses are not reported as healthy', async () => {
  for (const [server, expected] of [[{running:false, port:0},'error'], [{running:true, port:0},'unknown'], [null,'unknown']]) {
    const {check} = fixture({server});
    const report = await check.start();
    assert.equal(report.checks.find(c => c.id === 'ai-server').status, expected);
  }
});

test('failed configuration write preserves the issue and allows manual retry', async () => {
  const {check, writes} = fixture({writeFailure: true});
  await check.start();
  assert.equal(await check.applyFix(true), false);
  assert.equal(check.report.checks.find(c => c.id === 'editor-tokenization').status, 'error');
  assert.ok(check.report.fix);
  assert.deepEqual(writes, []);
  assert.ok(!JSON.stringify(check.report).includes('private path'));
});

test('exportable JSON never includes the malformed original user setting', async () => {
  const {check} = fixture({value: { credential: 'private-secret' }});
  const json = JSON.stringify(await check.start());
  assert.ok(!json.includes('private-secret'));
  assert.equal(JSON.parse(json).fix.value, 5000);
});
