import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

function command(module, name) {
  const file = readFileSync(`src-tauri/src/commands/${module}.rs`, 'utf8');
  const start = file.indexOf(`pub async fn ${name}(`);
  expect(start).toBeGreaterThan(-1);
  return file.slice(start, file.indexOf('\n}', start));
}

test('desktop codebase indexing and maintenance yield to the window event loop', () => {
  for (const name of ['index_build', 'index_refresh', 'index_clear', 'index_stats']) {
    expect(command('index', name)).toMatch(/\.run\(/);
  }
});

test('opening a folder offloads directory enumeration and recursive watcher setup and teardown', () => {
  for (const [module, name] of [['fs', 'read_dir'], ['watch', 'watch_start'], ['watch', 'watch_stop']]) {
    expect(command(module, name)).toContain('spawn_blocking');
  }
});
