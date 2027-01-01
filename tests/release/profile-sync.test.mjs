import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
const api = () => import('../../src/vs/workbench/contrib/userDataProfile/browser/portableSettings.ts');
const font = 'editor.fontSize',
  mode = 'editor.wordWrap';
test('two devices add settings independently, propagate deletions and preserve local edits', async () => {
  const { mergePortableSettings: merge } = await api();
  expect(merge({}, { [font]: 14 }, { [mode]: 'on' })).toEqual({ merged: { [font]: 14, [mode]: 'on' }, conflicts: [] });
  expect(merge({ [font]: 12, [mode]: 'on' }, { [font]: 18, [mode]: 'on' }, { [font]: 12 })).toEqual({
    merged: { [font]: 18 },
    conflicts: []
  });
  expect(merge({ [font]: 12 }, {}, { [font]: 18 }).conflicts).toEqual([font]);
  expect(merge({}, { [font]: 14 }, { [font]: 18 }).conflicts).toEqual([font]);
  expect(merge({ [font]: 12 }, { [font]: 14 }, { [font]: 14 }).conflicts).toEqual([]);
});
test('sync refuses damaged files, arbitrary settings, credentials and commands', async () => {
  const { readPortable } = await api();
  for (const value of [
    null,
    [],
    { version: 2, settings: {} },
    { version: 1, settings: { token: 'secret' } },
    { version: 1, settings: { 'terminal.integrated.defaultProfile.osx': 'bad' } },
    { version: 1, settings: { [font]: {} } }
  ]) {
    expect(() => readPortable(JSON.stringify(value))).toThrow();
  }
  expect(readPortable(JSON.stringify({ version: 1, settings: { [font]: 14 } }))).toEqual({ [font]: 14 });
});
test('profile entry points, sync and workbench language contributions are reachable', () => {
  const root = 'src/vs/workbench/';
  const entry = readFileSync(root + 'workbench.common.main.ts', 'utf8');
  for (const id of ['userDataProfile', 'callHierarchy', 'typeHierarchy', 'outline', 'languageDetection']) {
    expect(entry).toContain('/' + id + '/browser/' + id + '.contribution.js');
  }
  const code = readFileSync(root + 'contrib/userDataProfile/browser/userDataProfile.contribution.ts', 'utf8');
  for (const id of [
    'workbench.profiles.actions.createProfile',
    'workbench.profiles.actions.switchProfile',
    'workbench.userDataSync.actions.syncNow'
  ]) {
    expect(code).toContain(id);
  }
});
test('every new extension host module is present in desktop builds', () => {
  const resources = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')).bundle.resources;
  const build = readFileSync('src-tauri/build.rs', 'utf8');
  for (const file of [
    'language-providers.cjs',
    'configuration-api.cjs',
    'context-storage.cjs',
    'transfer-providers.cjs',
    'workbench-providers.cjs',
    'execution-api.cjs',
    'test-controller.cjs',
    'terminal-api.cjs'
  ]) {
    expect(resources).toContain('extension-host/' + file);
    expect(build).toContain('"' + file + '"');
  }
});
