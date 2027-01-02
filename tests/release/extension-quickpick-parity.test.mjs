import assert from 'node:assert/strict';
import { apiCase } from '../vscode-api/case.mjs';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

function check(run) {
  const shim = prepareBunVscodeShim();
  try {
    const child = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict';
      const host = require('./src-tauri/extension-host/host.cjs');
      const v = require('vscode');
      const rpc = host._workbench;
      try { await host._activationContext.run({id:'fixture.a'}, () => (${run})(v, rpc, host));
      } catch (error) { console.error(error.stack); process.exit(1); }
      console.log("fixture completed");
      process.exit(0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: shim.root, NODE_PATH: shim.modules }, timeout: 8000 });
    assert.equal(child.exitCode, 0, child.stderr.toString());
    assert.match(child.stdout.toString(), /fixture completed/, child.stderr.toString());
  } finally { cleanupBunVscodeShim(shim.root); }
}

apiCase(['QuickPickItem.buttons', 'QuickPickItem.label', 'QuickPickItem.kind', 'QuickPickItem.iconPath',
 'QuickPickItem.description', 'QuickPickItem.detail', 'QuickPickItem.resourceUri', 'QuickPickItem.alwaysShow',
 'QuickInputButton.iconPath', 'QuickInputButton.tooltip', 'QuickInputButton.location', 'QuickInputButton.toggle'],
'Rich quick input revives item icons, button locations and toggle state over the workbench channel', () => check(async (v, _, host) => {
  const { Emitter } = await import('./src/vs/base/common/event.ts');
  const { ExtensionQuickInputs } = await import('./src/vs/workbench/contrib/extensions/browser/tauriExtensionQuickInput.ts');
  const widget = { show() {}, dispose() {} };
  for (const key of ['Accept','Hide','ChangeValue','ChangeActive','ChangeSelection','TriggerButton','TriggerItemButton']) {
    const emitter = new Emitter();
    widget['onDid' + key] = emitter.event;
    widget[key] = data => emitter.fire(data);
  }
  const labels = { getUriLabel: uri => uri.path };
  const service = { createQuickPick: () => widget };
  const json = value => JSON.parse(JSON.stringify(value));
  const controller = new ExtensionQuickInputs({ createInstance: (ctor, proxy) => new ctor(proxy, service, labels, { getName() {} }) },
    params => host.handleMessage({ type: 'quickInputEvent', params: json(params) }));
  host.on('event', event => { if (event.type === 'quickInput') controller.handle(json(event)); });
  const pick = v.window.createQuickPick();
  const itemButton = { iconPath: new v.ThemeIcon('gear'), tooltip: 'configure', toggle: { checked: false } };
  const item = { label: '$(file) Item', description: 'project', alwaysShow: true, detail: 'detail',
    iconPath: { light: v.Uri.file('/light.svg'), dark: v.Uri.file('/dark.svg') }, buttons: [itemButton], picked: true };
  pick.items = [{ label: 'Group', kind: v.QuickPickItemKind.Separator, description: 'ignored', buttons: [itemButton] }, item,
    { label: '', description: '', resourceUri: v.Uri.file('/workspace/文件.ts') }];
  const toggle = { iconPath: v.Uri.file('/toggle.svg'), location: v.QuickInputButtonLocation.Input, tooltip: 'toggle', toggle: { checked: true } };
  pick.buttons = [toggle, { iconPath: new v.ThemeIcon('gear'), location: v.QuickInputButtonLocation.Inline }];
  let itemEvent, button;
  pick.onDidTriggerItemButton(e => itemEvent = e);
  pick.onDidTriggerButton(value => button = value);
  pick.show();
  const [separator, shown, resource] = widget.items;
  assert.deepEqual(separator, { type: 'separator', label: 'Group' });
  assert.deepEqual([shown.label, shown.description, shown.detail, shown.alwaysShow], [item.label, 'project', 'detail', true]);
  assert.deepEqual([shown.iconPath.light.fsPath, shown.iconPath.dark.fsPath], ['/light.svg', '/dark.svg']);
  assert.deepEqual([resource.label, resource.description], ['文件.ts', '/workspace']);
  assert.deepEqual(widget.selectedItems, []);
  assert.equal(shown.picked, undefined);
  const action = shown.buttons[0];
  assert.equal(action.tooltip, 'configure');
  assert.match(action.iconClass, /codicon-gear/);
  action.toggle.checked = true;
  widget.TriggerItemButton({ item: shown, button: action });
  assert.equal(itemEvent.item, item);
  assert.equal(itemEvent.button, itemButton);
  assert.equal(itemButton.toggle.checked, true);
  assert.deepEqual(widget.buttons.map(button => button.location), [3, 2]);
  const title = widget.buttons[0];
  assert.equal(title.iconPath.dark.fsPath, '/toggle.svg');
  assert.equal(title.tooltip, 'toggle');
  assert.equal(title.toggle.checked, true);
  title.toggle.checked = false;
  widget.TriggerButton(title);
  assert.equal(button, toggle);
  assert.equal(toggle.toggle.checked, false);
  pick.dispose();
  controller.dispose();
}));

apiCase(['QuickPickItem.picked', 'QuickPickItem.buttons', 'QuickPickItem.iconPath', 'QuickPickItem.resourceUri', 'window.showQuickPick#4'],
'One-shot multi-pick honors picked without callbacks, excludes separators and hides item actions', () => check(async (v, _, host) => {
  const events = [];
  host.on('event', e => events.push(e));
  const item = { label: 'test', picked: true, resourceUri: v.Uri.file('/work/a.txt'), iconPath: new v.ThemeIcon('book'),
    buttons: [{ iconPath: new v.ThemeIcon('gear') }] };
  const pending = v.window.showQuickPick([{ label: 'Group', picked: true, kind: -1 }, item], { canPickMany: true });
  await Bun.sleep(0);
  const pick = events.at(-1).update;
  assert.ok(pick);
  assert.equal(pick.items[1].resourceUri.path, '/work/a.txt');
  assert.equal(pick.items[1].iconPathDto.id, 'book');
  assert.equal(pick.items[1].buttons, undefined);
  assert.deepEqual(pick.selectedItems, [pick.items[1].handle]);
  host.handleMessage({ type: 'quickInputEvent', params: { sessionId: pick.id, event: 'accept' } });
  const selected = await pending;
  assert.equal(selected.length, 1);
  assert.equal(selected[0], item);
}));
