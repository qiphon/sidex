import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('type-definition and implementation navigation are registered for both backends', () => {
  const source=fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts','utf8');
  assert.match(source,/this\._registerTsNavigationProviders\(\);\s*if \(this\._nativeTsEnabled\)/);
  const guest=fs.readFileSync('extensions-rust/typescript-language-extension/src/lib.rs','utf8');
  assert.match(guest,/tsserver_request\("typeDefinition"/);
  assert.match(guest,/tsserver_request\("implementation"/);
});

test('initial workspace folders reach native navigation before startup registers providers', () => {
  const source = fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const startup = source.slice(source.indexOf('// Navigation must not wait'), source.indexOf('private async _hotLoadInstalledExtension'));
  assert.match(startup, /await this\._syncWasmWorkspaceFolders\(\)[\s\S]*?this\._registerWasmProviders\(\)[\s\S]*?await bootstrapExtensionPlatform\(\)/);
});

test('cancelled TypeScript definition requests are discarded before queued IPC', () => {
  const source = fs.readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const provider = source.slice(source.indexOf('this.languageFeatures.definitionProvider.register(wasmLanguages'), source.indexOf('this.languageFeatures.referenceProvider.register(wasmLanguages'));
  assert.match(provider, /if \(_token\.isCancellationRequested \|\| model\.isDisposed\(\) \|\| version !== model\.getVersionId\(\)\) \{[\s\S]*?return null;[\s\S]*?await wasmProvideDefinitionAll\(/);
  assert.match(provider, /this\._tsDefinitionRequests\.queue\(provideDefinition\)/);
});

test('definition IPC can resolve native TypeScript before extension bootstrap', () => {
  const source = fs.readFileSync('src-tauri/src/commands/extension_wasm.rs', 'utf8');
  const command = source.slice(source.indexOf('pub async fn wasm_provide_definition_all('), source.indexOf('pub async fn wasm_provide_references_all('));
  assert.match(command, /if is_ts && all_locs\.is_empty\(\) && !typescript_component_loaded/);
  assert.match(command, /resolve_native_tsrs\(&app\)/);
  assert.match(command, /native_navigation\.definition\(/);
});
