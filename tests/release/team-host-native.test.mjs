import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

test('team work uses a distinct, non-activating webview with a narrow event capability', () => {
  const read = path => readFileSync('src-tauri/' + path, 'utf8');
  const lib = read('src/lib.rs');
  for (const cmd of ['list','call','ready','reply','busy','dirty','claim','release']) {
    expect(lib).toContain('commands::team_host::team_host_' + cmd);
  }
  const host = read('src/commands/team_host.rs');
  expect(host).toContain('team-host.html');
  expect(host).toContain('.visible(false)');
  expect(host).toContain('.focused(false)');
  expect(host).toContain('BackgroundThrottlingPolicy::Disabled');
  const cap = JSON.parse(read('capabilities/team-host.json'));
  expect(cap.windows).toEqual(['sidex-team-host']);
  expect(cap.permissions).toEqual(['core:event:allow-listen', 'core:event:allow-unlisten']);
  expect(lib).toContain('team_host::destroyed');
  expect(read('src/commands/agent.rs')).toContain('require_clean');
  expect(read('src/commands/updater.rs')).toContain('team_host::running');
});

test('background-only processes give up CLI ownership and reserve the host label', () => {
  const read = path => readFileSync('src-tauri/src/' + path, 'utf8');
  expect(read('cli/mod.rs')).toContain('fn release_primary(');
  expect(read('commands/team_host.rs')).toContain('cli::release_primary()');
  expect(read('commands/window.rs')).toContain('team_host::LABEL');
  expect(read('commands/team_host.rs')).toContain('team_host_ready');
  expect(read('commands/team_host.rs')).toContain('team_host_reply');
});

test('stale grace timers cannot terminate a retried or just-saved round', () => {
  const host = readFileSync('src-tauri/src/commands/team_host.rs', 'utf8');
  expect(host).toContain('generation.fetch_add(');
  expect(host).toContain('generation.load(Ordering::Acquire) == generation');
  const agent = readFileSync('src-tauri/src/commands/agent.rs', 'utf8');
  expect(agent).toContain('let _guard = write_lock');
});
