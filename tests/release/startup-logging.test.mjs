import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startupSpan } from '../../src/startup-log.ts';

const read = path => fs.readFileSync(path, 'utf8');

test('frontend sends only lifecycle metadata and finishes each span once', async () => {
  const events = [];
  const prior = globalThis.__TAURI_INTERNALS__;
  globalThis.__TAURI_INTERNALS__ = { invoke: async (command, args) => { events.push({ command, ...args }); } };
  try {
    const span = startupSpan('frontend-boot');
    span.ready();
    span.failed();
    assert.deepEqual(events.map(e => e.state), ['starting', 'ready']);
    assert.ok(events.every(e => e.command === 'startup_report' && e.service === 'frontend-boot' && Number.isInteger(e.elapsedMs) && Object.keys(e).length === 4));
    globalThis.__TAURI_INTERNALS__ = { invoke: async () => { throw new Error('transport unavailable'); } };
    startupSpan('workbench').failed();
    await Promise.resolve();
  } finally {
    globalThis.__TAURI_INTERNALS__ = prior;
  }
});

test('native startup traces managed services and installs persistent logging before setup', () => {
  const lib = read('src-tauri/src/lib.rs');
  for (const service of ['auth', 'terminal', 'debug-adapters', 'lsp', 'tasks', 'file-watcher', 'marketplace', 'mcp', 'workspace-index', 'wasm-runtime', 'textmate', 'storage-db', 'state-db', 'settings', 'profiles', 'secrets', 'updater', 'backup', 'ai-server-supervisor']) {
    assert.ok(lib.includes(`"${service}"`), `missing startup trace for ${service}`);
  }
  assert.ok(lib.indexOf('startup::enable_logging()') < lib.indexOf('cli::initialize(app.handle().clone())'));
  assert.match(lib, /commands::startup_report/);
  const startup = read('src-tauri/src/startup.rs');
  assert.match(startup, /sidex_navigation/);
  assert.match(startup, /impl Drop for StartupScope/);
  assert.match(startup, /elapsed_ms/);
});

test('frontend reports actual workbench service readiness via a restricted native event', () => {
  assert.match(read('src/main.ts'), /startupSpan\('frontend-boot'\)/);
  const web = read('src/vs/workbench/browser/web.main.ts');
  assert.match(web, /startupSpan\('workbench-services'\)/);
  assert.match(web, /startupSpan\('workbench'\)/);
  assert.match(read('src/startup-log.ts'), /startup_report/);
  assert.match(read('src-tauri/src/commands/logging.rs'), /pub fn startup_report/);
});

test('process and protocol startup are separate; Go only reports HTTP ready after binding', () => {
  const go = read('sidexai/sidex-server/cmd/server/main.go');
  assert.ok(go.indexOf('net.Listen(') < go.indexOf('service=http state=ready'));
  assert.match(go, /service=http state=starting/);
  for (const name of ['tsserver', 'stdio_process', 'tsrs']) {
    const source = read(`crates/sidex-lsp/src/${name}.rs`);
    assert.match(source, /state=starting/);
    assert.match(source, /state=(ready|spawned)/);
  }
  assert.match(read('src-tauri/extension-host/server.cjs'), /service=extension-websocket state=ready/);
  assert.match(read('src-tauri/extension-host/host.cjs'), /service=extension-worker state=ready/);
});
