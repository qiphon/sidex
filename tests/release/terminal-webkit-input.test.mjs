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

test('rapid printable keydowns reach the shell without waiting for WebKit text events', () => {
  const input = new WebKitTerminalInput();
  const received = [];
  const send = text => received.push(text);
  for (const key of 'git ~~~') {
    input.keyDown();
    let prevented = false;
    expect(input.sendPrintableKey({
      type: 'keydown', key, cancelable: true, shiftKey: key === '~', preventDefault() { prevented = true; },
    }, send)).toBe(true);
    expect(prevented).toBe(true);
    input.beforeInput({
      data: key, inputType: 'insertText', cancelable: true, preventDefault() {},
    }, send);
  }
  expect(received.join('')).toBe('git ~~~');
});

test('WebKit keydown fallback preserves IME, Option and terminal control keys', () => {
  const input = new WebKitTerminalInput();
  const unexpected = () => { throw Error('intercepted a non-printable keydown'); };
  const event = { type: 'keydown', key: 'c', cancelable: true, preventDefault: unexpected };
  for (const override of [
    { ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true },
    { keyCode: 229 }, { key: 'Dead' }, { key: 'Enter' }, { key: '中' }, { type: 'keypress' },
  ]) {
    expect(input.sendPrintableKey({ ...event, ...override }, unexpected)).toBe(false);
  }
});

test('a dead key leaves the next printable keystroke to the input method', () => {
  const input = new WebKitTerminalInput();
  const sent = [];
  const send = text => sent.push(text);
  const event = { type: 'keydown', cancelable: true, preventDefault() {} };

  input.keyDown();
  expect(input.sendPrintableKey({ ...event, altKey: true, key: 'Dead' }, send)).toBe(false);
  input.reset(); // Releasing the dead key does not finish the accent sequence.
  input.keyDown();
  expect(input.sendPrintableKey({ ...event, key: 'e' }, send)).toBe(false);
  input.beforeInput({ data: 'é', inputType: 'insertText', cancelable: true, preventDefault() {} }, send);
  input.keyDown();
  expect(input.sendPrintableKey({ ...event, key: '~' }, send)).toBe(true);
  expect(sent.join('')).toBe('é~');
});
