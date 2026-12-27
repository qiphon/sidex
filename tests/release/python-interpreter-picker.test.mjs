import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transformSync } from 'esbuild';
import { test } from 'bun:test';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Run the real extension shim and workbench quick-input controller across a JSON boundary.
test('Python environment discovery, selection and manual interpreter entry survive the desktop bridge', () => {
  const shim = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      import { Emitter } from './src/vs/base/common/event.ts';
      const host = require('./src-tauri/extension-host/host.cjs');
      process.removeAllListeners('uncaughtException'); // Let assertion failures terminate the test worker.
      const vs = require('vscode');
      const messages = [];
      host._activeWindowId = 'project';
      host.on('event', event => messages.push(JSON.parse(JSON.stringify(event))));
      const picker = vs.window.createQuickPick();
      const local = { label: 'Python', description: '.venv', detail: '/repo/.venv/bin/python' };
      const browse = { iconPath: new vs.ThemeIcon('folder'), tooltip: 'Browse' };
      const other = { label: 'Python', description: 'Conda', detail: '/conda/bin/python', buttons: [browse] };
      other.environment = { entry: other }; // extension-private data need not be serializable
      picker.title = 'Select Interpreter';
      picker.busy = true;
      picker.matchOnDescription = true;
      picker.items = [local];
      picker.buttons = [vs.QuickInputButtons.Back];
      const received = [];
      picker.onDidChangeSelection(items => received.push(items[0]));
      picker.onDidAccept(() => received.push(picker.selectedItems[0]));
      picker.onDidTriggerButton(button => received.push(button));
      picker.onDidTriggerItemButton(e => received.push(e.button));
      picker.onDidHide(() => received.push('hide'));
      picker.show();
      assert.equal(messages[0].type, 'quickInput');
      const { ExtensionQuickInputs } = await import('./src/vs/workbench/contrib/extensions/browser/tauriExtensionQuickInput.ts');
      const widgets = [];
      function createWidget() {
        const widget = { show() { this.shown = true; }, dispose() { this.disposed = true; } };
        for (const event of ['Accept', 'Hide', 'ChangeValue', 'ChangeActive', 'ChangeSelection', 'TriggerButton', 'TriggerItemButton']) {
          const emitter = new Emitter();
          widget['onDid' + event] = emitter.event;
          widget[event] = v => emitter.fire(v);
        }
        widgets.push(widget);
        return widget;
      }
      const service = { createQuickPick: createWidget, createInputBox: createWidget, backButton: { handle: -1 } };
      const controller = new ExtensionQuickInputs(
        { createInstance: (ctor, proxy) => new ctor(proxy, service) },
        params => host.handleMessage({ type: 'quickInputEvent', params: JSON.parse(JSON.stringify(params)) })
      );
      async function flush() {
        await Promise.resolve();
        while (messages.length) {
          const message = messages.shift();
          assert.equal(message.windowId, 'project');
          controller.handle(message);
        }
      }
      await flush();
      const ui = widgets[0];
      assert.ok(ui.shown && ui.busy && ui.matchOnDescription);
      assert.equal(ui.items[0].detail, local.detail);
      const old = ui.items[0];
      picker.items = [{ label: 'Recommended', kind: vs.QuickPickItemKind.Separator }, other, local];
      picker.busy = false;
      await flush();
      assert.equal(widgets.length, 1);
      assert.equal(ui.busy, false);
      assert.equal(ui.items[0].type, 'separator');
      assert.equal(ui.items[1].description, 'Conda');
      assert.equal(ui.items[1].environment, undefined);
      ui.ChangeSelection([old]);
      assert.equal(received.length, 0);
      ui.TriggerButton(ui.buttons[0]);
      ui.TriggerItemButton({item: ui.items[1], button: ui.items[1].buttons[0]});
      ui.ChangeActive([ui.items[1]]);
      assert.equal(picker.activeItems[0], other);
      ui.ChangeSelection([ui.items[1]]);
      ui.Accept();
      assert.equal(received[0], vs.QuickInputButtons.Back);
      assert.equal(received[1], browse);
      assert.equal(received[2], other);
      assert.equal(received[3], other);
      ui.Hide();
      picker.dispose();
      await flush();
      assert.equal(received[4], 'hide');
      ui.Accept();
      assert.equal(received.length, 5);
      assert.ok(ui.disposed);

      const input = vs.window.createInputBox();
      input.placeholder = 'Interpreter path';
      const events = [];
      input.onDidChangeValue(value => events.push(value));
      input.onDidAccept(() => events.push(input.value));
      input.onDidHide(() => events.push('hide'));
      input.show();
      await flush();
      const box = widgets[1];
      assert.equal(box.placeholder, input.placeholder);
      box.ChangeValue(local.detail);
      input.validationMessage = 'Not executable';
      await flush();
      assert.equal(box.validationMessage, input.validationMessage);
      box.Accept();
      input.hide();
      await flush();
      assert.ok(box.disposed);
      input.show();
      await flush();
      widgets[2].Hide();
      input.dispose();
      await flush();
      assert.deepEqual(events, [local.detail, local.detail, 'hide', 'hide']);
      controller.dispose();
      process.exit(0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 10000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
  } finally {
    cleanupBunVscodeShim(shim.root);
  }
}, 12000);

test('selecting an interpreter allows time for discovery and user input without slowing ordinary requests', () => {
  const source = readFileSync('src/vs/workbench/contrib/extensions/browser/tauriExtensionHost.contribution.ts', 'utf8');
  const register = source.slice(source.indexOf('private _onCommandRegistered('), source.indexOf('private _typeOverrideInstalled'));
  const { code } = transformSync('class Bridge { ' + register + ' }', { loader: 'ts' });
  const commands = new Map();
  const Bridge = new Function('CommandsRegistry', code + 'return Bridge;')({
    getCommand: id => commands.get(id),
    registerCommand: (id, handler) => commands.set(id, handler),
  });
  const bridge = new Bridge();
  bridge.logService = { info() {} };
  bridge._registeredCommands = new Map();
  bridge._request = (_type, _params, options) => options?.timeoutMs;
  bridge._onCommandRegistered('python.setInterpreter');
  bridge._onCommandRegistered('python.interpreterPath');
  assert.ok(commands.get('python.setInterpreter')() >= 60000);
  assert.equal(commands.get('python.interpreterPath')(), undefined);
});
