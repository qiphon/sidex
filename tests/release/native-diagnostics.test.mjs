import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('production builds retain only dedicated native navigation diagnostics in a local file', () => {
  const source = readFileSync('src-tauri/src/lib.rs', 'utf8');
  assert.match(source, /else\s*\{\s*app\.handle\(\)\.plugin\(\s*tauri_plugin_log::Builder::default\(\)[\s\S]*?\.filter\(\|metadata\| metadata\.target\(\) == "sidex_navigation"\)[\s\S]*?TargetKind::LogDir/);
  const navigation = readFileSync('src-tauri/src/commands/extension_wasm.rs', 'utf8');
  assert.match(navigation, /log::info!\(target: "sidex_navigation", "\[SideX-TS\] definition finished/);
});

test('packaged extension bootstrap records native phases without retaining child output', () => {
  const platform = readFileSync('src-tauri/src/commands/extension_platform.rs', 'utf8');
  const bootstrap = platform.slice(platform.indexOf('pub async fn extension_platform_bootstrap('), platform.indexOf('pub async fn extension_platform_status('));
  for (const stage of ['bootstrap received', 'catalog scan started', 'catalog scan complete', 'Bun probe started', 'Bun probe complete', 'TypeScript component load started', 'JS host startup started', 'bootstrap complete']) {
    assert.ok(bootstrap.includes('target: "sidex_navigation", "[ExtPlatform] ' + stage), stage);
  }
  const host = readFileSync('src-tauri/src/commands/ext_host.rs', 'utf8');
  assert.match(host, /target: "sidex_navigation", "\[ExtPlatform\] JS host process spawned; waiting for port/);
  assert.match(host, /target: "sidex_navigation", "\[ExtPlatform\] JS host listening/);
  assert.doesNotMatch(host, /target: "sidex_navigation"[^\n]*recent_stderr/);
});

test('window diagnostics distinguish bootstrap, handshake and worker readiness', () => {
  const window = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const startup = window.slice(window.indexOf('private async _init()'), window.indexOf('private async _hotLoadInstalledExtension'));
  assert.match(startup, /void this\._listenForWasmLoad\(\)[\s\S]*await bootstrapExtensionPlatform\(\)/);
  assert.match(startup, /platform bootstrap still pending/);
  assert.match(window, /WebSocket open; waiting for handshake/);
  assert.match(window, /handshake still pending/);
  assert.match(window, /handshake received extensions=/);
  const state = window.slice(window.indexOf('private _syncExtensionState('), window.indexOf('private _queryAndRegisterProviders('));
  assert.match(state, /_request<[\s\S]*?>\('getExtensionState',[\s\S]*?JS extension host ready/);
  assert.match(state, /JS extension host did not confirm readiness/);
});

test('WASM load diagnostics distinguish successful and failed activations', () => {
  const platform = readFileSync('src-tauri/src/commands/extension_platform.rs', 'utf8');
  assert.match(platform, /match runtime\.load_extension\(manifest\)[\s\S]*?Ok\(\(\)\) => loaded \+= 1[\s\S]*?failed \+= 1/);
  assert.match(platform, /WASM background load complete loaded=\{loaded\} failed=\{failed\}/);
  const window = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  assert.match(window, /WASM background load complete loaded=\$\{payload\.loaded\} failed=\$\{payload\.failed\}/);
});
