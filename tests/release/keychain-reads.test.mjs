import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';

const source = path => readFileSync(path, 'utf8');
const providers = source('src-tauri/src/commands/providers.rs');
const backup = source('src-tauri/src/commands/backup.rs');

test('desktop startup shares a silent keychain pass before the scheduler and model server', () => {
  const main = source('src-tauri/src/lib.rs');
  expect(main.indexOf('commands::secrets::initialize')).toBeLessThan(main.indexOf('commands::backup::initialize'));
  expect(main.indexOf('commands::backup::initialize')).toBeLessThan(main.indexOf('server::initialize'));
  const start = backup.indexOf('with_silent_reads');
  expect(start).toBeGreaterThan(0);
  const batch = backup.slice(start, backup.indexOf('tauri::async_runtime::spawn', start));
  expect(batch).toContain('providers::preload_credentials');
  expect(batch).toContain('preload_credentials()');
});

test('desktop callers cannot bypass the shared reader or spawn a security password lookup', () => {
  for (const code of [providers,backup,source('src-tauri/src/commands/secrets.rs')]) {
    expect(code).not.toMatch(/find-generic-password|\.get_password\(|\.get_secret\(/);
  }
  expect(providers).toContain('provider_disabled(store,');
  expect(backup).toContain('BackupKeyring');
  expect(/^keyring\s*=/m.test(source('src-tauri/Cargo.toml'))).toBe(false);
});
