import { expect, test } from 'bun:test';
import { handleMacTerminalInterrupt } from '../../src/vs/workbench/contrib/terminal/browser/webKitTerminalInput.ts';

test('Control+C sends ETX once on keydown even with an IME keyCode of 229', () => {
  const sent = [];
  const key = { type: 'keydown', code: 'KeyC', key: 'Process', keyCode: 229, ctrlKey: true, preventDefault() {}, stopPropagation() {} };
  for (const e of [key, {...key, type:'keyup'}, {...key, type:'keypress'}, {...key, ctrlKey:false, metaKey:true}, {...key, shiftKey:true}, {...key, altKey:true}, {...key, code:'KeyX'}]) {
    handleMacTerminalInterrupt(e, data => sent.push(data));
  }
  expect(sent).toEqual(['\x03']);
});
