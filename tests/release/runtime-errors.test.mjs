import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { RuntimeErrors, installErrorListeners, operations, reasons } from '../../src/runtime-errors.ts';

test('error reports discard secrets, ignore cancellation and survive a failing transport', async () => {
  const sent = [];
  const errors = new RuntimeErrors(data => { sent.push(data); throw Error('offline'); });
  const secret = 'https://user:password@host/path?token=secret';
  errors.record('file.write', new Error('Operation not permitted: ' + secret));
  errors.record('terminal.spawn', { code: 'ENOENT', message: secret });
  errors.record('update.actions', 'HTTP 429 ' + secret);
  errors.record('update.apply', 'invalid signature: ' + secret);
  errors.record('file.read', new DOMException('stopped', 'AbortError'));
  errors.record('window.error', new Error('Canceled'));
  errors.record(secret, secret);
  expect(sent).toEqual([
    { operation: 'file.write', reason: 'permission' },
    { operation: 'terminal.spawn', reason: 'not-found' },
    { operation: 'update.actions', reason: 'rate-limit' },
    { operation: 'update.apply', reason: 'signature' },
  ]);
  expect(JSON.stringify(errors.search(''))).not.toContain('secret');
  expect(errors.search('权限')[0].operation).toBe('file.write');
  expect(errors.search('ACTIONS')[0].reason).toBe('rate-limit');
  const broken = new RuntimeErrors(async () => { throw Error('unavailable'); });
  broken.record('window.error', { get message() { throw Error('unreadable'); } });
  expect(broken.search('')[0].reason).toBe('unknown');
  await Bun.sleep(0);
});

test('repeated errors coalesce by operation and reason for 10s with bounded newest-first history', () => {
  let time = 0;
  const sent = [];
  const errors = new RuntimeErrors(data => sent.push(data), () => time);
  errors.record('file.write', 'ENOSPC');
  errors.record('file.read', 'ETIMEDOUT');
  time = 9999;
  errors.record('file.write', 'ENOSPC');
  expect(sent.length).toBe(2);
  expect(errors.search('')[0]).toMatchObject({ count: 2, time, reason: 'disk-full' });
  time = 10000;
  errors.record('file.write', 'ENOSPC');
  expect(sent.length).toBe(3);
  for (let n = 0; n < 110; n++) {
    time += 10000;
    errors.record('extension.connect', 'ECONNREFUSED');
  }
  expect(errors.search('')).toHaveLength(100);
  expect(errors.search('file')).toHaveLength(0);
  expect(errors.search('network')[0].time).toBe(time);
});

test('unhandled errors and rejections are observed without suppressing application events', () => {
  const target = new EventTarget();
  const log = new RuntimeErrors(() => {});
  installErrorListeners(target, log);
  const event = Object.assign(new Event('error', { cancelable: true }), { error: new TypeError('private') });
  expect(target.dispatchEvent(event)).toBe(true);
  target.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'timed out' }));
  expect(log.search('').map(x => [x.operation, x.reason])).toEqual([
    ['window.rejection', 'timeout'], ['window.error', 'type-error']
  ]);
});

test('native log target validates the same operation and reason vocabulary as the UI', () => {
  const source = readFileSync('src-tauri/src/commands/logging.rs', 'utf8');
  const handler = source.slice(source.indexOf('pub fn runtime_error_report'), source.indexOf('const DEFAULT_MAX_LOG_SIZE'));
  for (const key of [...Object.keys(operations), ...Object.keys(reasons)]) expect(handler).toContain('"' + key + '"');
  expect(handler).toContain('target: "sidex_navigation"');
  expect(readFileSync('src-tauri/src/lib.rs', 'utf8')).toContain('commands::runtime_error_report');
});

test('recent errors can be queried locally even if the AI self-check is unavailable', async () => {
  const { transpileModule, ModuleKind, ScriptTarget } = await import('typescript');
  const module = await import('../../src/runtime-errors.ts');
  const source = readFileSync('src/vs/workbench/contrib/sidexChat/browser/settings/sections/selfCheckSection.ts', 'utf8');
  const { outputText } = transpileModule(source, { compilerOptions: { target: ScriptTarget.ES2022, module: ModuleKind.CommonJS } });
  const runtimeErrors = new RuntimeErrors(() => {});
  const elements = [];
  const document = { createElement(tag) {
    const element = { tag, value: '', style: {}, setAttribute() {}, append() {}, appendChild() {}, replaceChildren() {} };
    elements.push(element);
    return element;
  } };
  const exports = {};
  const load = id => id.endsWith('runtime-errors.js') ? { ...module, runtimeErrors } : { getSelfCheck: () => undefined };
  new Function('exports', 'require', 'document', outputText)(exports, load, document);
  new exports.SelfCheckSection(null).render(document.createElement('div'));
  runtimeErrors.record('terminal.spawn', 'ENOENT private');
  runtimeErrors.record('file.write', 'EACCES private');
  const search = elements.find(el => el.type === 'search');
  search.value = '权限';
  search.oninput();
  const shown = elements.find(el => el.tag === 'pre');
  expect(shown.textContent).toContain('file.write');
  expect(shown.textContent).not.toContain('private');
  expect(shown.textContent).not.toContain('terminal.spawn');
  search.value = '';
  search.oninput();
  expect(shown.textContent).toContain('terminal.spawn');
});

test('HTTP codes in file names and Linux I/O errors do not masquerade as authorization failures', () => {
  const errors = new RuntimeErrors(() => {});
  errors.record('file.write', '/home/403/file: Input/output error (os error 5)');
  errors.record('window.error', { name: 'CancellationError', message: 'user stopped' });
  errors.record('update.release', { status: 401 });
  expect(errors.search('').map(e => e.reason)).toEqual(['unauthorized', 'unknown']);
});
