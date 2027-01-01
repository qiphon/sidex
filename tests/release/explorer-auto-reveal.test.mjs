import { expect, test } from 'bun:test';
import { transform } from 'esbuild';
import { readFileSync } from 'node:fs';
import { Disposable, MutableDisposable } from '../../src/vs/base/common/lifecycle.ts';
import { Emitter } from '../../src/vs/base/common/event.ts';

// Drive the real Explorer listeners and selection logic with deterministic frame and idle queues.
const source = readFileSync('src/vs/workbench/contrib/files/browser/views/explorerView.ts', 'utf8');
const fields = source.slice(source.indexOf('private _autoReveal:'), source.indexOf('private decorationsProvider:'));
const listeners = source.slice(source.indexOf('this.onConfigurationUpdated(undefined);'), source.indexOf('// Support for paste'));
const select = source.slice(source.indexOf('private async selectActiveFile('), source.indexOf('private createTree('));
const { code } = await transform(`class Explorer extends Disposable { ${fields} connect() { ${listeners} } ${select} }`, { loader: 'ts' });

function harness(restored = false) {
  const frames = new Set(), idle = new Set();
  const enqueue = queue => (_, run) => { queue.add(run); return { dispose: () => queue.delete(run) }; };
  const drain = queue => { for (const run of [...queue]) { queue.delete(run); run(); } };
  const errors = [];
  const Explorer = new Function('Disposable', 'MutableDisposable', 'DOM', 'EditorResourceAccessor', 'SideBySideEditor', 'onUnexpectedError',
    code + '; return Explorer;')(Disposable, MutableDisposable, {
    getWindow() {}, scheduleAtNextAnimationFrame: enqueue(frames), runWhenWindowIdle: enqueue(idle)
  }, { getCanonicalUri: editor => editor?.resource }, {}, error => errors.push(error));
  const changed = new Emitter(), visibility = new Emitter();
  const calls = [];
  const pending = Promise.withResolvers();
  const view = Object.assign(new Explorer(), {
    layoutService: { isRestored: () => restored },
    editorService: { onDidActiveEditorChange: changed.event },
    configurationService: { onDidChangeConfiguration: () => Disposable.None },
    uriIdentityService: { extUri: { isEqual: (a, b) => a?.path === b?.path } },
    explorerService: { select(uri, reveal) { calls.push([uri.path, reveal]); return pending.promise; } },
    tree: { getFocus: () => [], getSelection: () => [] },
    onDidChangeBodyVisibility: visibility.event, isBodyVisible: () => true, hasFocus: () => false,
    async setTreeInput() {}, updateAnyCollapsedContext() {}, onConfigurationUpdated() {}, _autoReveal: true
  });
  view.connect();
  return {
    view, calls, visibility, pending, frames, idle, errors,
    activate(path) { view.editorService.activeEditor = { resource: { path } }; changed.fire(); },
    frame() { drain(frames); }, flush() { drain(frames); drain(idle); }
  };
}

test('Explorer waits for paint, merges startup notifications and resolves only the latest active path', async () => {
  const h = harness();
  h.visibility.fire(true);
  h.activate('old');
  await Promise.resolve();
  h.activate('app/src/main/MainActivity.kt');
  expect(h.calls).toEqual([]);
  expect(h.frames.size).toBe(1);
  h.frame();
  expect(h.calls).toEqual([]);
  expect(h.idle.size).toBe(1);
  h.flush();
  h.activate('app/src/main/MainActivity.kt');
  expect(h.calls).toEqual([['app/src/main/MainActivity.kt', true]]);
  h.pending.resolve();
  await Promise.resolve();
  h.activate('next');
  expect(h.calls.at(-1)).toEqual(['next', true]);
  h.view.dispose();
});

test('an explicit Explorer interaction, hidden view, disabled auto-reveal or disposal prevents a stale selection', async () => {
  for (const action of ['focus', 'hide', 'disable', 'dispose']) {
    const h = harness();
    h.visibility.fire(true);
    await Promise.resolve();
    h.activate('old');
    h.frame();
    expect(h.idle.size).toBe(1);
    if (action === 'focus') h.view.hasFocus = () => true;
    if (action === 'hide') h.visibility.fire(false);
    if (action === 'disable') h.view._autoReveal = false;
    if (action === 'dispose') h.view.dispose();
    h.flush();
    expect(h.calls).toEqual([]);
    h.view.dispose();
  }
});

test('a slow initial tree never overwrites manual focus or the current preference when it completes', async () => {
  for (const focused of [true, false]) {
    const h = harness(), ready = Promise.withResolvers();
    h.view.setTreeInput = () => ready.promise;
    h.visibility.fire(true);
    h.activate('initial');
    h.flush();
    expect(h.calls).toEqual([]);
    h.view.hasFocus = () => focused;
    h.view._autoReveal = 'focusNoScroll';
    h.activate('current');
    ready.resolve();
    await Promise.resolve();
    expect(h.calls).toEqual([]);
    h.flush();
    expect(h.calls).toEqual(focused ? [] : [['current', 'focusNoScroll']]);
    h.view.dispose();
  }
});

test('a cancelled or failed initial tree permits future selections', async () => {
  for (const failed of [false, true]) {
    const h = harness(), ready = Promise.withResolvers();
    h.view.setTreeInput = () => ready.promise;
    h.visibility.fire(true);
    h.activate('old');
    if (failed) ready.reject(new Error('tree failed'));
    else { h.visibility.fire(false); ready.resolve(); }
    await Promise.resolve();
    h.flush();
    expect(h.calls).toEqual([]);
    expect(h.errors.length).toBe(failed ? 1 : 0);
    h.view.setTreeInput = async () => {};
    h.view.editorService.activeEditor = undefined;
    h.visibility.fire(true);
    await Promise.resolve();
    h.activate('next');
    expect(h.calls).toEqual([['next', true]]);
    h.view.dispose();
  }
});

test('an Explorer opened after restore reveals immediately and respects focusNoScroll', () => {
  const h = harness(true);
  h.view._autoReveal = 'focusNoScroll';
  h.activate('chrome/app/chrome_main.cc');
  expect(h.calls).toEqual([['chrome/app/chrome_main.cc', 'focusNoScroll']]);
  h.view.dispose();
});

test('starting with no editor does not defer the first file opened later by the user', async () => {
  const h = harness();
  h.visibility.fire(true);
  await Promise.resolve();
  h.view.layoutService.isRestored = () => true;
  h.flush();
  expect(h.calls).toEqual([]);
  h.activate('first-user-file');
  expect(h.calls).toEqual([['first-user-file', true]]);
  h.view.dispose();
});

test('startup reads the current reveal preference when a restored editor follows tree readiness', async () => {
  const h = harness();
  h.visibility.fire(true);
  await Promise.resolve();
  h.view._autoReveal = 'focusNoScroll';
  h.activate('notes.md');
  h.flush();
  expect(h.calls).toEqual([['notes.md', 'focusNoScroll']]);
  h.view.dispose();
});
