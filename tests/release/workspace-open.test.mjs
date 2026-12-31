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

test('file reads, metadata and directory requests share a bounded background pool', () => {
  for (const name of ['read_file', 'read_file_bytes', 'read_file_chunk', 'stat', 'stat_many', 'exists', 'read_dir']) {
    expect(command('fs', name)).toContain('spawn_blocking_read(');
  }
  expect(command('fs', 'read_file_binary')).toContain('read_file_bytes(path).await');
  const fs = readFileSync('src-tauri/src/commands/fs.rs', 'utf8');
  expect(fs).toMatch(/acquire\(\)[\s\S]*?spawn_blocking\(move \|\|/);
});

test('window reload or destruction detaches pending and live watches before background teardown', () => {
  const source = readFileSync('src-tauri/src/lib.rs', 'utf8');
  const watch = readFileSync('src-tauri/src/commands/watch.rs', 'utf8');
  expect(source).toMatch(/PageLoadEvent::Started[\s\S]*?close_window\(webview.label\(\)\)/);
  expect(source).toMatch(/WindowEvent::Destroyed[\s\S]*?Arc<WatchStore>>\(\).close_window\(window.label\(\)\)/);
  expect(watch).toContain('watch-batch:');
  expect(command('watch', 'watch_start')).toMatch(/sessions_for\(window.label\(\)\)[\s\S]*?acquire\(\)/);
});
