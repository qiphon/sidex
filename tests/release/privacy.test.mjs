import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { URI } from '../../src/vs/base/common/uri.ts';
import { resolveMarketplaceHeaders } from '../../src/vs/platform/externalServices/common/marketplace.ts';
import { supportsTelemetry } from '../../src/vs/platform/telemetry/common/telemetryUtils.ts';
import { BrowserWorkbenchEnvironmentService } from '../../src/vs/workbench/services/environment/browser/environmentService.ts';

test('workbench opts out even with imported telemetry settings and never attaches tracking IDs', async () => {
  const config = { getValue: key => key === 'telemetry.telemetryLevel' ? 'all' : true };
  for (const commit of [undefined, 'release']) {
    const product = { nameShort: 'SideX', commit, enableTelemetry: true };
    const env = new BrowserWorkbenchEnvironmentService('local', URI.file('/logs'), {}, product);
    expect(supportsTelemetry(product, env)).toBe(false);
    expect(env.disableExperiments).toBe(true);
    const headers = await resolveMarketplaceHeaders('1', product, env, config, {}, undefined, { machineId: 'private' });
    expect(headers).not.toHaveProperty('X-Market-User-Id');
    expect(headers).not.toHaveProperty('VSCode-SessionId');
  }
});

test('local AI server ships without analytics or remote usage recording clients', () => {
  const source = path => readFileSync('sidexai/sidex-server/' + path, 'utf8');
  expect(source('go.mod')).not.toMatch(/github\.com\/(?:posthog\/posthog-go|lib\/pq)\b/);
  for (const file of ['cmd/server/main.go', 'internal/api/handler.go', 'internal/agent/loop.go']) {
    expect(source(file)).not.toMatch(/SIDEX_DATABASE_URL|RecordUsageRemote|\.analytics\.|\.Analytics\./);
  }
});

test('the WASM telemetry hook discards extension payloads without logging them', () => {
  const source = readFileSync('src-tauri/src/commands/extension_wasm.rs', 'utf8');
  expect(source).toMatch(/fn telemetry_send_event\([^{}]*\)\s*\{\s*\}/);
});

test('agent completion does not forward conversations to a background extraction model', () => {
  const source = readFileSync('sidexai/sidex-server/internal/api/handler.go', 'utf8');
  expect(source).not.toContain('memdir.ExtractMemories(');
  expect(source).toContain('RecordLocalTurn(');
});

test('extension processes inherit opt-outs for runtimes that honor them', () => {
  const source = readFileSync('src-tauri/src/commands/ext_host.rs', 'utf8');
  expect(source).toContain('.env("DO_NOT_TRACK", "1")');
  expect(source).toContain('.env("OTEL_SDK_DISABLED", "true")');
});
