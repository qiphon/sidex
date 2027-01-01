import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { Delayer, RunOnceScheduler } from '../../src/vs/base/common/async.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { ConfigurationTarget } from '../../src/vs/platform/configuration/common/configuration.ts';

// Exercise the real settings event handler and its scheduling, without loading
// the workbench DOM. Only shorten the two timers for these isolated tests.
const source = readFileSync('src/vs/workbench/contrib/preferences/browser/settingsEditor2.ts', 'utf8');
const slice = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const { code } = transformSync(`
  class SettingsEditor2 {
    static SETTING_UPDATE_FAST_DEBOUNCE = 10;
    static SETTING_UPDATE_SLOW_DEBOUNCE = 25;
    ${slice('private static shouldSettingUpdateFast(', '// (!) Lots of props')}
    constructor() {
      this._register = v => v;
      ${slice('this.viewState = { settingsTarget:', 'this.searchInputDelayer =')}
    }
    ${slice('private onDidChangeSetting(', 'private reportModifiedSetting(')}
  }
`, { loader: 'ts' });
const SettingsEditor = new Function('Delayer', 'RunOnceScheduler', 'URI', 'ConfigurationTarget', 'SettingValueType',
  'parseQuery', 'MODIFIED_SETTING_TAG', code + 'return SettingsEditor2;')(
  Delayer, RunOnceScheduler, URI, ConfigurationTarget, { Boolean: 'boolean', Enum: 'enum' },
  query => ({ languageFilter: query || undefined }), 'modified'
);

function fixture() {
  const editor = new SettingsEditor();
  const writes = [];
  editor.settingsTargetsWidget = { settingsTarget: ConfigurationTarget.USER_LOCAL };
  editor.searchWidget = { getValue: () => editor.language };
  editor.language = '';
  editor.configurationService = {
    inspect: key => ({ defaultValue: key === 'editor.formatOnSave' ? false : undefined }),
    async updateValue(key, value, overrides, target) { writes.push({ key, value, target, ...overrides }); }
  };
  editor.renderTree = editor.reportModifiedSetting = () => {};
  return { editor, writes };
}

test('the format-on-save switch updates immediately and cannot be displaced by another switch', async () => {
  const { editor, writes } = fixture();
  editor.onDidChangeSetting('editor.formatOnSave', false, 'boolean', false);
  // Returning to the user default removes the override.
  expect(writes.map(w => [w.key, w.value])).toEqual([['editor.formatOnSave', undefined]]);
  editor.onDidChangeSetting('oxc.fmt.disableNestedConfig', true, 'boolean', false);
  await Bun.sleep(60);
  expect(writes.map(w => [w.key, w.value])).toEqual([
    ['editor.formatOnSave', undefined], ['oxc.fmt.disableNestedConfig', true]
  ]);
});

test('rapid edits to two settings persist both once, coalescing only consecutive edits to the same text field', async () => {
  const { editor, writes } = fixture();
  editor.onDidChangeSetting('oxc.fmt.configPath', '/a', 'string', false);
  editor.onDidChangeSetting('oxc.fmt.configPath', '/a/config.jsonc', 'string', false);
  expect(writes).toHaveLength(0);
  editor.onDidChangeSetting('editor.fontFamily', 'Mono', 'string', false);
  await Bun.sleep(60);
  expect(writes.map(w => [w.key, w.value])).toEqual([
    ['oxc.fmt.configPath', '/a/config.jsonc'], ['editor.fontFamily', 'Mono']
  ]);
});

test('a queued edit stays in its original language and settings scope when the target changes', async () => {
  const { editor, writes } = fixture();
  const folder = URI.file('/project');
  editor.settingsTargetsWidget.settingsTarget = folder;
  editor.language = 'typescript';
  editor.onDidChangeSetting('editor.defaultFormatter', 'oxc.oxc-vscode', 'enum', false);
  editor.settingsTargetsWidget.settingsTarget = ConfigurationTarget.USER_LOCAL;
  editor.language = 'jsonc';
  editor.onDidChangeSetting('editor.defaultFormatter', 'sidex.oxfmt', 'enum', false);
  await Bun.sleep(60);
  expect(writes).toEqual([
    { key: 'editor.defaultFormatter', value: 'oxc.oxc-vscode', target: ConfigurationTarget.WORKSPACE_FOLDER,
      resource: folder, overrideIdentifiers: ['typescript'] },
    { key: 'editor.defaultFormatter', value: 'sidex.oxfmt', target: ConfigurationTarget.USER_LOCAL,
      resource: undefined, overrideIdentifiers: ['jsonc'] }
  ]);
});

test('manual reset replaces the pending edit immediately without a second delayed write', async () => {
  const { editor, writes } = fixture();
  editor.onDidChangeSetting('oxc.fmt.configPath', 'project.json', 'string', false);
  editor.onDidChangeSetting('oxc.fmt.configPath', undefined, 'string', true);
  expect(writes.map(w => w.value)).toEqual([undefined]);
  expect(writes).toHaveLength(1);
  await Bun.sleep(60);
  expect(writes.map(w => w.value)).toEqual([undefined]);
  expect(writes).toHaveLength(1);
});

test('a toggle after text input writes both changes immediately and preserves explicit language overrides', async () => {
  const { editor, writes } = fixture();
  editor.language = 'jsonc';
  editor.onDidChangeSetting('oxc.fmt.configPath', '/config/format.json', 'string', false);
  editor.onDidChangeSetting('editor.formatOnSave', false, 'boolean', false);
  expect(writes.map(w => [w.key, w.value, w.overrideIdentifiers])).toEqual([
    ['oxc.fmt.configPath', '/config/format.json', ['jsonc']],
    ['editor.formatOnSave', false, ['jsonc']]
  ]);
  await Bun.sleep(60);
  expect(writes).toHaveLength(2);
});
