import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const read = file => readFileSync(new URL('../../' + file, import.meta.url), 'utf8');
const entry = read('src/main.ts');

test('the workbench handles the palette shortcut, including in a focused terminal', () => {
  const menu = read('src-tauri/src/lib.rs');
  const item = menu.slice(menu.indexOf('MenuItemBuilder::with_id("command_palette"'), menu.indexOf('MenuItemBuilder::with_id("open_view"'));
  expect(item).toContain('Command Palette');
  expect(item).not.toContain('.accelerator(');
  expect(read('src/vs/workbench/contrib/quickaccess/browser/commandsQuickAccess.ts')).toContain('KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyP');
  expect(read('src/vs/workbench/contrib/terminal/common/terminal.ts')).toContain("'workbench.action.showCommands'");
});

test('a native palette click during startup executes once when the workbench is ready', async () => {
  const start = entry.indexOf('function setupMenuActions(');
  const functionBody = entry.slice(start, entry.indexOf('\n}', start) + 2);
  const js = ts.transpileModule(functionBody, { compilerOptions:{target:ts.ScriptTarget.ES2022} }).outputText;
  const window = new EventTarget();
  const calls = [];
  const { promise, resolve } = Promise.withResolvers();
  const setup = new Function('window', js + '; return setupMenuActions;')(window);
  setup(async id => { await promise; calls.push(id); });
  window.dispatchEvent(new CustomEvent('sidex-native-menu', {detail:'command_palette'}));
  expect(calls).toEqual([]);
  resolve();
  await promise;
  expect(calls).toEqual(['workbench.action.showCommands']);
  expect(entry.indexOf('setupMenuActions(commands.executeCommand)')).toBeLessThan(entry.indexOf("await listen('sidex-cli-launch'"));
});
