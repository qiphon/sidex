import { expect, test } from 'bun:test';
import { transform } from 'esbuild';
import { readFileSync } from 'node:fs';
import { Emitter } from '../../src/vs/base/common/event.ts';
import { Disposable } from '../../src/vs/base/common/lifecycle.ts';
import { IWorkspaceContextService, WorkbenchState } from '../../src/vs/platform/workspace/common/workspace.ts';
import { IProgressService, ProgressLocation } from '../../src/vs/platform/progress/common/progress.ts';

// Exercise the contribution without loading the Explorer tree or browser CSS.
const source = readFileSync('src/vs/workbench/contrib/files/browser/explorerViewlet.ts', 'utf8');
const { code } = await transform(source.slice(source.indexOf('class ExplorerViewletViewsContribution '),
  source.indexOf('private createOpenEditorsViewDescriptor(')) + '}', {
  loader: 'ts', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } }
});

function start(state, folders, existing = []) {
  const ready = Promise.withResolvers();
  if (state !== WorkbenchState.WORKSPACE) ready.resolve();
  const changed = new Emitter(), rootsChanged = new Emitter();
  const workspace = {
    getWorkbenchState: () => state, getWorkspace: () => ({ folders }),
    getCompleteWorkspace: async () => {
      await ready.promise; // getCompleteWorkspace awaits its barrier even for an initialized folder
      return workspace.getWorkspace();
    },
    onDidChangeWorkbenchState: changed.event, onDidChangeWorkspaceFolders: rootsChanged.event
  };
  const descriptors = new Set(existing);
  const registry = {
    getViews: () => [...descriptors],
    registerViews: views => views.forEach(view => descriptors.add(view)),
    deregisterViews: views => views.forEach(view => descriptors.delete(view))
  };
  const Contribution = new Function('Disposable', 'IWorkspaceContextService', 'IProgressService',
    'WorkbenchState', 'ProgressLocation', 'viewsRegistry', 'VIEW_CONTAINER', 'mark',
    code + '; return ExplorerViewletViewsContribution;')(
    Disposable, IWorkspaceContextService, IProgressService, WorkbenchState, ProgressLocation, registry, {}, () => {});
  for (const id of ['OpenEditors', 'Explorer', 'Empty']) {
    Contribution.prototype[`create${id}ViewDescriptor`] = () => ({ id });
  }
  let progress;
  const contribution = new Contribution(workspace, { withProgress: (_, task) => progress = task() });
  return {
    ids: () => [...descriptors].map(view => view.id),
    descriptors,
    async complete() { ready.resolve(); await progress; },
    changeState(next) { state = next; changed.fire(next); },
    changeRoots(next) { folders = next; rootsChanged.fire(); },
    dispose() { contribution.dispose(); changed.dispose(); rootsChanged.dispose(); }
  };
}

test('single-folder startup publishes Explorer before sidebar restoration can fall back to Search', async () => {
  const view = start(WorkbenchState.FOLDER, ['chromium']);
  try {
    await Promise.resolve(); // first sidebar restore turn
    expect(view.ids()).toEqual(['OpenEditors', 'Explorer']);
    await view.complete();
    view.changeState(WorkbenchState.EMPTY);
    expect(view.ids()).toEqual(['OpenEditors', 'Empty']);
    view.changeState(WorkbenchState.FOLDER);
    expect(view.ids()).toEqual(['OpenEditors', 'Explorer']);
  } finally { view.dispose(); }
});

test('startup leaves pre-registered views and their visibility preferences alone', async () => {
  const existing = [{ id: 'OpenEditors', hideByDefault: true }, { id: 'extension' }, { id: 'Explorer' }];
  const view = start(WorkbenchState.FOLDER, ['android'], existing);
  try {
    await view.complete();
    expect([...view.descriptors]).toEqual(existing);
    expect(view.descriptors.has(existing[0])).toBe(true);
  } finally { view.dispose(); }
});

test('an empty window publishes the welcome view before the sidebar is restored', async () => {
  const view = start(WorkbenchState.EMPTY, []);
  try {
    await Promise.resolve();
    expect(view.ids()).toEqual(['OpenEditors', 'Empty']);
  } finally { view.dispose(); }
});

test('workspace files still wait for complete roots and switch views when folders change', async () => {
  const view = start(WorkbenchState.WORKSPACE, []);
  try {
    await Promise.resolve();
    expect(view.ids()).toEqual([]);
    view.changeRoots(['android']);
    await view.complete();
    expect(view.ids()).toEqual(['OpenEditors', 'Explorer']);
    view.changeRoots([]);
    expect(view.ids()).toEqual(['OpenEditors', 'Empty']);
  } finally { view.dispose(); }
});
