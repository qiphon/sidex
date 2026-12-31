import { afterEach, beforeEach, expect, jest, test } from 'bun:test';

let startup, target, calls, observe;
const tick = ms => jest.advanceTimersByTime(ms);
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

beforeEach(async () => {
  const { WorkspaceStartup, observeStartupDelays } = await import('../../src/vs/platform/files/browser/workspaceStartup.ts');
  jest.useFakeTimers();
  target = new EventTarget();
  startup = new WorkspaceStartup(target);
  observe = observeStartupDelays;
  calls = [];
});
afterEach(() => {
  startup?.dispose();
  jest.useRealTimers();
});

test('automatic Git yields to restoration, the first frame and bursts of editing', () => {
  startup.schedule('git', () => calls.push('git'));
  tick(1000);
  expect(calls).toEqual([]);
  startup.restored();
  for (const event of ['keydown', 'pointerdown', 'wheel', 'input']) {
    tick(400);
    target.dispatchEvent(new Event(event));
  }
  tick(400);
  expect(calls).toEqual([]);
  tick(300);
  expect(calls).toEqual(['git']);
});

test('a stuck watch or constant input cannot starve Git, cancelled work never runs', () => {
  startup.track(new Promise(() => {}));
  startup.schedule('git', () => calls.push('cancelled')).dispose();
  startup.schedule('git', () => calls.push('git'));
  for (let i = 0; i < 10; i++) {
    target.dispatchEvent(new Event('keydown'));
    tick(500);
  }
  expect(calls).toEqual(['git']);
  startup.schedule('index', () => calls.push('orphan'));
  startup.dispose();
  tick(20000);
  expect(calls).toEqual(['git']);
});

test('all active recursive registrations defer Git, even if one fails, then index follows Git', async () => {
  startup.restored();
  const first = Promise.withResolvers(), second = Promise.withResolvers(), git = Promise.withResolvers();
  const watch = startup.track(first.promise);
  const failed = startup.track(second.promise);
  startup.schedule('index', () => calls.push('index'));
  startup.schedule('git', () => { calls.push('git'); return git.promise; });
  tick(800);
  first.resolve(123);
  expect(await watch).toBe(123);
  tick(600);
  expect(calls).toEqual([]);
  second.reject(new Error('missing'));
  await expect(failed).rejects.toThrow('missing');
  tick(1000);
  expect(calls).toEqual(['git']);
  git.resolve();
  await flush();
  tick(1000);
  expect(calls).toEqual(['git', 'index']);
});

test('indexing has a deadline even when a foreground registration is stuck', () => {
  startup.restored();
  startup.track(new Promise(() => {}));
  startup.schedule('index', () => calls.push('index'));
  tick(4000);
  expect(calls).toEqual([]);
  tick(9000);
  expect(calls).toEqual(['index']);
});

test('startup delay samples contain only milliseconds and skip hidden intervals and teardown', () => {
  let extra = 0;
  const probe = observe(target, ms => calls.push(ms), () => performance.now() + extra);
  tick(500);
  extra += 180;
  tick(500);
  expect(calls).toEqual([180]);
  target.hidden = true;
  target.dispatchEvent(new Event('visibilitychange'));
  extra += 300;
  tick(500);
  target.hidden = false;
  target.dispatchEvent(new Event('visibilitychange'));
  tick(500);
  probe.dispose();
  extra += 500;
  tick(500);
  expect(calls).toEqual([180]);
});

test('delay sampling stops after startup and ignores ordinary scheduling jitter', () => {
  let extra = 0;
  const probe = observe(target, ms => calls.push(ms), () => performance.now() + extra);
  extra += 70;
  tick(16000);
  extra += 400;
  tick(1000);
  probe.dispose();
  expect(calls).toEqual([]);
});

test('recursive watches start immediately and both native entry points coordinate with automatic scans', async () => {
  const files = await Bun.file('src/vs/platform/files/browser/tauriFileSystemProvider.ts').text();
  const extensions = await Bun.file('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts').text();
  const web = await Bun.file('src/vs/workbench/browser/web.main.ts').text();
  const chat = await Bun.file('src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts').text();
  for (const text of [files, extensions]) {
    expect(text).toMatch(/invoke<number>\('watch_start'[\s\S]{1,550}workspaceStartup\.track\(/);
  }
  expect(web).toMatch(/workbench\.whenRestored[\s\S]{1,250}workspaceStartup\.restored\(/);
  expect(web).toContain('observeStartupDelays(');
  expect(chat).toContain("workspaceStartup.schedule('index'");
});

test('a visible stall that straddles the final startup tick is still reported once', () => {
  let extra = 0;
  const probe = observe(target, ms => calls.push(ms), () => performance.now() + extra);
  tick(14000);
  extra = 4000;
  tick(200);
  extra += 500;
  tick(500);
  probe.dispose();
  expect(calls).toEqual([4000]);
});

test('a manually started scan runs immediately and only holds back automatic work', async () => {
  const result = Promise.withResolvers();
  startup.restored();
  startup.schedule('index', () => calls.push('index'));
  const actual = startup.track(result.promise);
  tick(1000);
  expect(calls).toEqual([]);
  result.resolve('main');
  expect(await actual).toBe('main');
  tick(1000);
  expect(calls).toEqual(['index']);
});
