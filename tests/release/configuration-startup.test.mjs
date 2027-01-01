import { expect, test } from 'bun:test';
import { Configuration, ConfigurationModelParser } from '../../src/vs/platform/configuration/common/configurationModels.ts';
import { ResourceMap } from '../../src/vs/base/common/map.ts';
import { URI } from '../../src/vs/base/common/uri.ts';

const folder = URI.file('/workspace');
const resource = URI.joinPath(folder, 'app.ts');
const workspace = { getFolder: () => ({ uri: folder }) };

function model(settings = {}) {
  const parser = new ConfigurationModelParser('', console);
  parser.parseRaw(settings);
  return parser.configurationModel;
}

function configuration(root, child, memory = model()) {
  const folders = new ResourceMap();
  folders.set(folder, child);
  return new Configuration(model({ 'editor.fontSize': 12 }), model(), model(), model(), model(),
    root, folders, memory, new ResourceMap(), console);
}

test('empty folders and a single-folder workspace reuse the consolidated settings tree', () => {
  const root = model({ 'editor.fontSize': 14, '[typescript]': { 'editor.fontSize': 16 } });
  for (const child of [model(), root]) {
    const config = configuration(root, child);
    const editor = config.getValue('editor', {}, workspace);
    expect(config.getValue('editor', { resource }, workspace)).toBe(editor);
    expect(config.getValue('editor.fontSize', { resource, overrideIdentifier: 'typescript' }, workspace)).toBe(16);
    config.updateFolderConfiguration(folder, model({ 'editor.fontSize': 18 }));
    expect(config.getValue('editor.fontSize', { resource }, workspace)).toBe(18);
    expect(config.getValue('editor.fontSize', {}, workspace)).toBe(14);
  }
});

test('folder and resource overrides retain priority over in-memory workspace settings', () => {
  const root = model({ 'editor.fontSize': 14 });
  const config = configuration(root, root, model({ 'editor.fontSize': 17 }));
  expect(config.getValue('editor.fontSize', {}, workspace)).toBe(17);
  expect(config.getValue('editor.fontSize', { resource }, workspace)).toBe(14);
  config.updateValue('editor.fontSize', 20, { resource });
  expect(config.getValue('editor.fontSize', { resource }, workspace)).toBe(20);
});

test('global memory changes invalidate folder snapshots without disturbing folder or file overrides', () => {
  const root = model({ 'editor.fontSize': 14 });
  const other = URI.joinPath(folder, 'lib.ts');
  for (const child of [root, model({ 'editor.fontSize': 16 })]) {
    const config = configuration(root, child);
    const folderSize = child.getValue('editor.fontSize');
    config.updateValue('editor.tabSize', 8, { resource: other });
    function verify(expected) {
      expect(config.getValue('editor.tabSize', { resource }, workspace)).toBe(expected);
      expect(config.getValue('editor.tabSize', { resource: other }, workspace)).toBe(8);
      expect(config.getValue('editor.fontSize', { resource }, workspace)).toBe(folderSize);
    }
    verify(undefined);
    config.updateValue('editor.tabSize', 4);
    verify(4);
    config.updateValue('editor.tabSize', 2);
    verify(2);
    config.updateValue('editor.tabSize', undefined);
    verify(undefined);
    config.updateValue('editor.fontSize', 17);
    expect(config.getValue('editor.fontSize', {}, workspace)).toBe(17);
    verify(undefined);
    config.updateValue('editor.fontSize', undefined);
    verify(undefined);
  }
});
