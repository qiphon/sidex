import { expect, test } from 'bun:test';
import { Event } from '../../src/vs/base/common/event.ts';
import { DisposableStore } from '../../src/vs/base/common/lifecycle.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { Registry } from '../../src/vs/platform/registry/common/platform.ts';
import { Extensions } from '../../src/vs/platform/jsonschemas/common/jsonContributionRegistry.ts';
import { SettingsCompletionProvider } from '../../src/vs/workbench/contrib/preferences/common/settingsCompletionProvider.ts';
import { userSettingsSchemaId } from '../../src/vs/workbench/services/configuration/common/configuration.ts';

test('settings completion uses the actual schema before unrelated workbench contributions finish', async () => {
  const store = new DisposableStore();
  const registry = Registry.as(Extensions.JSONContribution);
  const extensions = Promise.withResolvers();
  const provider = store.add(new SettingsCompletionProvider({
    completionProvider: { register: () => ({ dispose() {} }) }
  }, { whenInstalledExtensionsRegistered: () => extensions.promise, onDidChangeExtensions: Event.None }));
  const model = {
    uri: URI.parse('vscode-userdata:/User/settings.json'),
    getValue: () => '{ "" }',
    getLanguageId: () => 'jsonc',
    getVersionId: () => 1,
    isDisposed: () => false
  };
  const complete = async () => {
    const result = await provider.provideCompletionItems(model, { lineNumber: 1, column: 4 }, {}, { isCancellationRequested: false });
    return result.suggestions.map(item => item.label);
  };
  try {
    const first = complete();
    extensions.resolve(true);
    await import('vscode-json-languageservice');
    // The extension barrier may resolve before the settings schema contribution runs.
    await new Promise(resolve => setTimeout(resolve, 0));
    registry.registerSchema(userSettingsSchemaId, { properties: { 'oxc.fmt.configPath': { type: ['string', 'null'] } } }, store);
    expect(await first).toContain('oxc.fmt.configPath');
    registry.registerSchema(userSettingsSchemaId, { properties: { 'extension.option': { type: 'boolean' } } }, store);
    expect(await complete()).toContain('extension.option');
  } finally {
    store.dispose();
  }
});

test('missing settings schema falls back at restoration and recovers after registration', async () => {
  const { WorkbenchContributionsRegistry } = await import('../../src/vs/workbench/common/contributions.ts');
  const workbench = WorkbenchContributionsRegistry.INSTANCE;
  const original = workbench.whenRestored;
  const store = new DisposableStore();
  const registry = Registry.as(Extensions.JSONContribution);
  const provider = store.add(new SettingsCompletionProvider({
    completionProvider: { register: () => ({ dispose() {} }) }
  }, { whenInstalledExtensionsRegistered: async () => true, onDidChangeExtensions: Event.None }));
  try {
    workbench.whenRestored = Promise.resolve();
    const { service, json } = await provider.languageService.value;
    const document = json.TextDocument.create('vscode-userdata:/User/settings.json', 'jsonc', 1, '{ "" }');
    const complete = () => service.doComplete(document, { line: 0, character: 3 }, service.parseJSONDocument(document));
    expect((await complete()).items).toHaveLength(0);
    registry.registerSchema(userSettingsSchemaId, { properties: { 'extension.option': { type: 'boolean' } } }, store);
    expect((await complete()).items.map(item => item.label)).toContain('extension.option');
  } finally {
    workbench.whenRestored = original;
    store.dispose();
  }
});

test('settings keep JSONC during extension discovery without replacing user or extension associations', () => {
  // Isolate the process-wide language extension point so other workbench tests can still install their handlers.
  const probe = Bun.spawnSync([process.execPath, '--no-install', '-e', `
    import { WorkbenchLanguageService, languagesExtPoint } from './src/vs/workbench/services/language/common/languageService.ts';
    import { URI } from './src/vs/base/common/uri.ts';
    import { Event } from './src/vs/base/common/event.ts';
    const service = new WorkbenchLanguageService(
      { whenInstalledExtensionsRegistered: () => new Promise(() => {}) },
      { getValue: () => ({ files: { associations: { '**/custom/settings.json': 'javascript' } } }), onDidChangeConfiguration: Event.None },
      { isBuilt: true }, console
    );
    const guess = path => service.guessLanguageIdByFilepathOrFirstLine(URI.parse(path));
    const user = 'vscode-userdata:/User/settings.json';
    const types = [guess(user), guess('file:///app/.vscode/settings.json'), guess('file:///app.code-workspace'),
      guess('file:///custom/settings.json')];
    languagesExtPoint.acceptUsers([{ description: { identifier: { value: 'vscode.configuration-editing' } },
      value: [{ id: 'jsonc', filenames: ['settings.json'], extensions: ['.code-workspace'] }] }]);
    types.push(guess(user));
    languagesExtPoint.acceptUsers([]);
    types.push(guess(user));
    service.dispose();
    console.log(JSON.stringify(types));
    process.exit(0);
  `]);
  expect(probe.exitCode).toBe(0);
  const types = JSON.parse(probe.stdout.toString().trim().split('\n').at(-1));
  expect(types).toEqual(['jsonc', 'jsonc', 'jsonc', 'javascript', 'jsonc', 'unknown']);
});
