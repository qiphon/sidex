import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('account and AI interaction diagnostics forward only fixed lifecycle metadata', async () => {
  const { diagnosticSpan, traceDiagnostic } = await import('../../src/ai-diagnostics.ts');
  const events = [];
  const previous = globalThis.__TAURI_INTERNALS__;
  globalThis.__TAURI_INTERNALS__ = {invoke: async (command, args) => events.push({command,...args})};
  try {
    const span = diagnosticSpan('codex-account-connect');
    span.ready(); span.failed();
    await assert.rejects(traceDiagnostic('codex-model-catalog', async () => { throw new Error('private-secret'); }));
    await traceDiagnostic('ai-restart-health', async () => false, value => value);
    diagnosticSpan('codex-account-connect', false).ready();
    assert.deepEqual(events.map(e=>[e.service,e.state]), [
      ['codex-account-connect','starting'], ['codex-account-connect','ready'], ['codex-model-catalog','starting'], ['codex-model-catalog','failed'], ['ai-restart-health','starting'], ['ai-restart-health','failed']
    ]);
    assert.ok(events.every(e => e.command === 'startup_report' && Object.keys(e).length === 4));
    assert.ok(!JSON.stringify(events).includes('private-secret'));
  } finally { globalThis.__TAURI_INTERNALS__ = previous; }
});

test('diagnostics cover account discovery, consent, model fallback, server restart and chat lifecycle', () => {
  const read = file => fs.readFileSync(file, 'utf8');
  const native = read('src-tauri/src/commands/logging.rs');
  const settings = read('src/vs/workbench/contrib/sidexChat/browser/settings/sections/modelsSection.ts');
  const server = read('src/vs/workbench/contrib/sidexChat/browser/localServer.ts');
  const chat = read('src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts');
  for (const stage of ['codex-account-discovery','codex-account-consent','codex-account-connect','codex-account-disconnect','codex-model-catalog','codex-model-fallback','ai-restart-ipc','ai-restart-health','ai-chat-send','ai-chat-first-frame','ai-chat-turn','ai-chat-invalid-frame']) assert.ok(native.includes(`"${stage}"`), stage);
  for (const stage of ['codex-account-discovery','codex-account-consent','codex-account-connect','codex-account-disconnect','codex-model-catalog','codex-model-fallback']) assert.ok(settings.includes(stage), stage);
  for (const stage of ['ai-restart-ipc','ai-restart-health']) assert.ok(server.includes(stage), stage);
  for (const stage of ['ai-chat-send','ai-chat-first-frame','ai-chat-turn','ai-chat-invalid-frame']) assert.ok(chat.includes(stage), stage);
  const go = read('sidexai/sidex-server/internal/ai/client.go');
  assert.match(go, /ai-provider-stream/);
  assert.match(read('src-tauri/src/startup.rs'), /ai-provider-stream/);
});

test('model settings picker imports its runtime component and custom model metadata is complete', () => {
  const settings = fs.readFileSync('src/vs/workbench/contrib/sidexChat/browser/settings/sections/modelsSection.ts','utf8');
  const chat = fs.readFileSync('src/vs/workbench/contrib/sidexChat/browser/sidexChatService.ts','utf8');
  assert.match(settings, /import\s*\{[^}]*\bcreateCustomDropdown\b[^}]*\}\s*from\s*['"]\.\.\/sidexSettingsStyles\.js['"]/);
  assert.match(chat, /provider: 'custom', contextWindow: contextWindowForModel\(id\)/);
});
