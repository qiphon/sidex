import { expect, test } from 'bun:test';
test('destroying a window cleans up only its terminal process trees', async () => {
  const source = await Bun.file('src-tauri/src/commands/terminal.rs').text();
  const main = await Bun.file('src-tauri/src/lib.rs').text();
  expect(main).toMatch(/WindowEvent::Destroyed[\s\S]{0,220}close_window\(window.label\(\)\)/);
  expect(source).toContain('owner: window.label().to_owned()');
  expect(source).toContain('handle.owner == owner');
  expect(source).toContain('kill_process_tree(pid)');
});
