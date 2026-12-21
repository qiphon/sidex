import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { verifyReleaseWasm } from '../../scripts/verify-release-wasm.mjs';

const source = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');

test('desktop runtime locks the Wasmtime pair tested with WASI 0.2.9', () => {
  const lock = source('Cargo.lock');
  const versions = [...lock.matchAll(/^name = "wasmtime(?:-wasi)?"\nversion = "([^"]+)"/gm)];
  assert.deepEqual(versions.map(match => match[1]), ['48.0.12', '48.0.12']);
});

test('release verification accepts Rust 1.98 WASI imports and rejects versions beyond the tested baseline', () => {
  const root = mkdtempSync(join(tmpdir(), 'sidex-wasi-regression-'));
  try {
    const dir = join(root, 'extensions-rust', 'target', 'wasm32-wasip2', 'release');
    mkdirSync(dir, { recursive: true });
    const magic = Buffer.from([0, 97, 115, 109, 13, 0, 1, 0]);
    for (const language of ['typescript', 'rust', 'go', 'python', 'cpp']) {
      writeFileSync(join(dir, `${language}_language_extension.wasm`), Buffer.concat([magic, Buffer.from('wasi:cli/exit@0.2.6')]));
    }
    assert.equal(verifyReleaseWasm(root).length, 5);
    writeFileSync(join(dir, 'typescript_language_extension.wasm'), Buffer.concat([magic, Buffer.from('wasi:io/poll@0.2.9')]));
    assert.equal(verifyReleaseWasm(root).length, 5);
    writeFileSync(join(dir, 'cpp_language_extension.wasm'), Buffer.concat([magic, Buffer.from('wasi:cli/exit@0.2.12')]));
    assert.throws(() => verifyReleaseWasm(root), /cpp.*WASI.*0\.2\.12.*0\.2\.9/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('handshake establishes worker state before dispatching extension activation', async () => {
  const text = source('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const method = text.slice(text.indexOf('private _onHandshake('), text.indexOf('private _syncExtensionState('));
  const js = ts.transpileModule(`class Host { ${method} }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const Host = new Function('setTimeout', 'clearTimeout', `${js}; return Host;`)(() => 0, () => {});
  const host = new Host();
  const calls = [];
  host.logService = { info() {} };
  host._request = async type => { calls.push(type); };
  host._send = msg => calls.push(msg.params.extensionId);
  host._nextId = () => 1;
  host._syncExtensionState = async () => { calls.push('state'); return true; };
  host._syncOpenDocuments = () => calls.push('documents');
  host._syncActiveEditor = () => calls.push('editor');
  host._startEditorTracking = () => calls.push('tracking');
  await host._onHandshake({ extensionCount: 2, extensions: [{ id: 'fixture.first' }, { id: 'fixture.second' }] });
  assert.ok(calls.indexOf('state') < calls.indexOf('fixture.first'), calls.join(', '));
  assert.ok(calls.indexOf('state') < calls.indexOf('documents'), calls.join(', '));
});

test('a timed out worker state does not trigger eager activation; it schedules a bounded readiness retry', async () => {
  const text = source('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const method = text.slice(text.indexOf('private _onHandshake('), text.indexOf('private _syncExtensionState('));
  const js = ts.transpileModule(`class Host { ${method} }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const timers = [];
  const Host = new Function('setTimeout', 'clearTimeout', `${js}; return Host;`)((fn, ms) => timers.push({ fn, ms }), () => {});
  const host = new Host();
  const calls = [];
  host.logService = { info() {}, warn() {} };
  host._request = async type => calls.push(type);
  host._send = msg => calls.push(msg.type);
  host._nextId = () => 1;
  host._syncExtensionState = async () => false;
  host._syncOpenDocuments = () => calls.push('documents');
  host._syncActiveEditor = () => {};
  host._startEditorTracking = () => {};
  await host._onHandshake({ extensionCount: 1, extensions: [{ id: 'fixture.slow' }] });
  assert.ok(!calls.includes('activateExtension'), calls.join(', '));
  assert.ok(!calls.includes('documents'), calls.join(', '));
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 1000);
});

test('desktop gallery installation stores the unpacked extension location before scanning contributions', () => {
  const scanner = source('src/vs/workbench/services/extensionManagement/browser/webExtensionsScannerService.ts');
  const install = scanner.slice(scanner.indexOf('async addExtensionFromGallery('), scanner.indexOf('async addExtension(location:'));
  assert.match(install, /install_extension_from_url/);
  assert.match(install, /URI\.file\(installed\.path\)/);
  const contribution = source('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const hotload = contribution.slice(contribution.indexOf('private async _hotLoadInstalledExtension('), contribution.indexOf('private async _listenForWasmLoad('));
  assert.ok(hotload.indexOf("result.local?.location.scheme === 'file'") < hotload.indexOf('install_extension_from_url'));
});

test('overlapping windows reuse the native bootstrap result and background WASM failures retain their cause', () => {
  const platform = source('src-tauri/src/commands/extension_platform.rs');
  const bootstrap = platform.slice(platform.indexOf('pub async fn extension_platform_bootstrap('), platform.indexOf('pub async fn extension_platform_status('));
  assert.match(bootstrap, /supervisor\.bootstrap_result\.lock\(\)\.await/);
  assert.match(bootstrap, /completed_at >= started[\s\S]*?return Ok\(result\.clone\(\)\)/);
  assert.match(bootstrap, /target: "sidex_navigation"[^\n]+failed to load WASM ext[^\n]+error/);
});

test('native host startup bounds its port wait and reaps a failed child', () => {
  const host = source('src-tauri/src/commands/ext_host.rs');
  const start = host.slice(host.indexOf('fn spawn_host_process('), host.indexOf('fn build_manifest_summaries('));
  assert.match(start, /recv_timeout\(Duration::from_secs\(15\)\)/);
  assert.match(start, /Err\(error\) => \{[\s\S]*?child\.kill\(\)[\s\S]*?child\.wait\(\)/);
});

test('worker prepares the catalog without loading eager plugin modules before IPC readiness', () => {
  const worker = source('src-tauri/extension-host/host.cjs');
  const startup = worker.slice(worker.indexOf("if (process.env.SIDEX_EXTENSION_HOST === 'true' && process.send)"));
  const catalog = startup.slice(startup.indexOf('if (initData && initData.extensions)'), startup.indexOf("process.on('message'"));
  assert.doesNotMatch(catalog.slice(0, catalog.indexOf('setTimeout(')), /host\._activateExtension\(manifest\.id\)/);
  assert.match(startup, /getExtensionState[^\n]+scheduleInitialActivations\(\)/);
});

test('install while the worker is not ready queues hot-loading instead of dropping the operation', async () => {
  const text = source('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts');
  const method = text.slice(text.indexOf('private async _hotLoadInstalledExtension('), text.indexOf('private async _listenForWasmLoad('));
  const js = ts.transpileModule(`class Host { ${method} }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const Host = new Function(`${js}; return Host;`)();
  const host = new Host();
  host._pendingInstalledExtensions = new Map();
  host._connected = false;
  host._handshakeSeen = false;
  host.logService = { info() {}, warn() {} };
  const result = { identifier: { id: 'Vue.volar' }, local: { location: { scheme: 'file', fsPath: '/extensions/Vue.volar' } } };
  await host._hotLoadInstalledExtension(result);
  assert.equal(host._pendingInstalledExtensions.get('vue.volar'), result);
});
