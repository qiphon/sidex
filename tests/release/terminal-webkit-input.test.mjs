import { expect, test } from 'bun:test';
import { WebKitTerminalInput } from '../../src/vs/workbench/contrib/terminal/browser/webKitTerminalInput.ts';

test('overlapping keys and Shift+backquote each commit their text once', () => {
  const input = new WebKitTerminalInput();
  const received = [];
  for (const key of 'npm~') {
    input.keyDown();
    if (key === 'n' || key === 'm') {
      input.keyHandled();
      received.push(key);
    }
    let prevented = false;
    input.beforeInput({ data: key, inputType: 'insertText', cancelable: true, preventDefault() { prevented = true; } }, s => received.push(s));
    expect(prevented).toBe(true);
  }
  expect(received.join('')).toBe('npm~');
});

test('leaves composition, paste, and input without a keydown to xterm', () => {
  const input = new WebKitTerminalInput();
  const unexpected = () => { throw Error('intercepted native input'); };
  const event = { data: '~', cancelable: true, inputType: 'insertText', preventDefault: unexpected };
  input.beforeInput(event, unexpected);
  input.keyDown();
  input.beforeInput({ ...event, isComposing: true }, unexpected);
  input.beforeInput({ ...event, inputType: 'insertFromPaste' }, unexpected);
  input.reset();
  input.beforeInput(event, unexpected);
});
