import { expect, test } from 'bun:test';
import { TerminalInputQueue } from '../../src/vs/workbench/contrib/terminal/browser/terminalInputQueue.ts';
test('rapid input remains ordered while a native write is pending', async () => {
  const writes = [];
  let release;
  const queue = new TerminalInputQueue(data => {
    writes.push(data);
    return new Promise(resolve => { release = resolve; });
  }, () => {});
  queue.input('a');
  for (const char of 'bc中🙂\r') queue.input(char);
  expect(writes).toEqual(['a']);
  release();
  await Promise.resolve();
  expect(writes).toEqual(['a','bc中🙂\r']);
  queue.input('discard');
  queue.close();
  release();
  await Promise.resolve();
  expect(writes.length).toBe(2);
});
test('terminal echo does not invoke an unregistered native acknowledgement command', async () => {
  const backend = await Bun.file(new URL('../../src/vs/workbench/contrib/terminal/browser/tauriTerminalBackend.ts', import.meta.url)).text();
  expect(backend.includes("'terminal_ack_data'")).toBe(false);
});
