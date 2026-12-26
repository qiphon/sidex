import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { prepareBunVscodeShim, cleanupBunVscodeShim } from '../../src-tauri/extension-host/bun-vscode-shim.cjs';

// Isolate the actual Bun extension API and connect its IPC to a workbench with
// two groups. The same editor input can appear in more than one group.
function runWithTabs(check) {
  const { root } = prepareBunVscodeShim();
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      process.on('unhandledRejection', error => { console.error(error); process.exit(1); });
      process.on('uncaughtException', error => { console.error(error); process.exit(1); });
      const host = require('./src-tauri/extension-host/host.cjs');
      const assert = require('node:assert/strict');
      const vscode = globalThis.__sidex_vscode_shim__;
      const tabs = vscode.window.tabGroups;
      assert.equal(tabs === vscode.window.tabGroups, true, 'stable window.tabGroups');
      const { ExtensionEditorTabs } = await import('./src/vs/workbench/contrib/extensions/browser/extensionEditorTabs.ts');
      const changes = new vscode.EventEmitter();
      const editorChanges = new vscode.EventEmitter();
      const calls = [];
      const file = (name) => ({
        getName: () => name, resource: vscode.Uri.file('/repo/' + name), isDirty() { return !!this.dirty; },
      });
      const a = file('a.ts'), b = file('b.ts');
      a.sticky = true;
      b.preview = true;
      const diff = { getName: () => 'diff', original: a, modified: b, isDirty: () => false };
      const group = (id, ...editors) => ({
        id, editors, activeEditor: editors[0],
        isSticky(i) { return !!this.editors[i].sticky; },
        isPinned(i) { return !this.editors[i].preview; },
        async closeEditors(targets, options) {
          calls.push([this.id, targets.map(t => t.getName()), options.preserveFocus]);
          if (this.veto) return false;
          this.editors = this.editors.filter(e => !targets.includes(e));
          this.activeEditor = this.editors[0];
          editorChanges.fire();
          return true;
        },
        get count() { return this.editors.length; },
      });
      const left = group(73, a, b), right = group(3, diff, a);
      const groups = {
        activeGroup: right, groups: [left, right], whenReady: Promise.resolve(),
        getGroup(id) { return this.groups.find(g => g.id === id); },
        getGroups(order) { assert.equal(order, 2); return this.groups; },
        removeGroup(g) { this.groups = this.groups.filter(v => v !== g); this.activeGroup = this.groups[0]; changes.fire(); },
        onDidAddGroup: changes.event, onDidRemoveGroup: changes.event, onDidMoveGroup: changes.event,
        onDidChangeActiveGroup: changes.event, onDidChangeGroupIndex: changes.event,
      };
      const snapshots = [];
      const bridge = new ExtensionEditorTabs(groups, { onDidEditorsChange: editorChanges.event }, params => {
        snapshots.push(params);
        host.handleMessage({ type: 'tabGroupsChanged', params: JSON.parse(JSON.stringify(params)) });
      });
      host.on('event', async msg => {
        if (msg.type !== 'closeTabs') return;
        assert.equal(msg.windowId, bridge.windowId);
        const value = await bridge.close(msg);
        host.handleMessage({ type: 'messageResponse', params: { requestId: msg.requestId, value } });
      });
      bridge.sync(true);
      await Promise.resolve();
      await (${check.toString()})({ host, snapshots, tabs, vscode, bridge, groups, changes, editorChanges, left, right, a, b, calls, file, group, assert });
      bridge.dispose();
      process.stdout.write('verified');
      process.exit(0);
    `], { env: { ...process.env, SIDEX_BUN_SHIM_DIR: root }, timeout: 6000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.equal(result.stdout.toString(), 'verified', result.stderr.toString());
  } finally {
    cleanupBunVscodeShim(root);
  }
}

test('tabs represent hidden editors, selections per group, real inputs and stable identity across resync', () => {
  runWithTabs(async ({ tabs, vscode, bridge, groups, changes, editorChanges, left, a, file, assert }) => {
    const [first, second] = tabs.all;
    assert.equal(tabs.activeTabGroup, second);
    assert.deepEqual(tabs.all.map(g => g.viewColumn), [1, 2]);
    assert.equal(first.activeTab, first.tabs[0]);
    assert.equal(first.activeTab.group, first);
    assert.equal(first.activeTab.isPinned, true);
    assert.equal(first.tabs[1].isPreview, true);
    assert.ok(first.activeTab.input instanceof vscode.TabInputText);
    assert.ok(first.activeTab.input.uri instanceof vscode.Uri);
    assert.ok(second.activeTab.input instanceof vscode.TabInputTextDiff);
    assert.equal(second.activeTab.input.original.path, '/repo/a.ts');
    assert.equal(second.activeTab.input.modified.path, '/repo/b.ts');
    assert.notEqual(first.tabs[0], second.tabs[1]);
    const tabEvents = [], groupEvents = [], disposables = [];
    tabs.onDidChangeTabs(function(event) { this.push(event); }, tabEvents, disposables);
    tabs.onDidChangeTabGroups(e => groupEvents.push(e));
    const original = first.activeTab;
    bridge.sync(true);
    assert.equal(first.activeTab, original);
    assert.equal(tabEvents.length + groupEvents.length, 0);
    groups.activeGroup = left;
    left.activeEditor = left.editors[1];
    a.dirty = true;
    const webview = { ...file('webview'), typeId: 'workbench.editors.webviewInput', viewType: 'history' };
    const terminal = { ...file('terminal'), typeId: 'workbench.editors.terminal' };
    left.editors.push(webview, terminal);
    changes.fire();
    editorChanges.fire();
    await Promise.resolve();
    assert.equal(tabs.activeTabGroup, first);
    assert.ok(groupEvents[0].changed.includes(first));
    assert.equal(original.isActive, false);
    assert.equal(original.isDirty, true);
    assert.equal(first.activeTab.label, 'b.ts');
    assert.ok(tabEvents[0].changed.includes(original));
    assert.equal(tabEvents.length, 1);
    assert.deepEqual(tabEvents[0].opened.map(tab => tab.label), ['webview', 'terminal']);
    assert.ok(first.tabs[2].input instanceof vscode.TabInputWebview);
    assert.equal(first.tabs[2].input.viewType, 'history');
    assert.ok(first.tabs[3].input instanceof vscode.TabInputTerminal);
    disposables[0].dispose();
    a.dirty = false;
    editorChanges.fire();
    await Promise.resolve();
    assert.equal(original.isDirty, false);
    assert.equal(tabEvents.length, 1);
  });
});

test('a delayed close cannot affect a reopened editor or a different desktop window', () => {
  runWithTabs(async ({ host, snapshots, tabs, bridge, left, editorChanges, a, b, calls, assert }) => {
    const first = tabs.all[0];
    const initial = snapshots[0];
    const oldId = initial.groups[0].tabs[0].id;
    host.handleMessage({ type: 'tabGroupsChanged', params: { ...initial, windowId: 'unfocused', focused: false } });
    assert.equal(tabs.all[0], first);
    left.activeEditor = b;
    editorChanges.fire();
    await Promise.resolve();
    const events = [];
    tabs.onDidChangeTabs(e => events.push(e));
    left.editors.shift();
    editorChanges.fire();
    await Promise.resolve();
    assert.equal(events[0].closed.length, 1);
    assert.equal(events[0].changed.length, 0);
    left.editors.unshift(a);
    editorChanges.fire();
    await Promise.resolve();
    assert.notEqual(first.tabs[0], events[0].closed[0]);
    assert.equal(await bridge.close({ windowId: initial.windowId, kind: 'tabs', ids: [oldId] }), false);
    assert.equal(calls.length, 0);
    assert.equal(first.tabs.length, 2);
  });
});

test('tab and group close await workbench confirmation, respect cancellation and reject stale references', () => {
  runWithTabs(async ({ tabs, bridge, left, calls, groups, changes, group, assert }) => {
    const [first, second] = tabs.all;
    const tab = first.activeTab;
    const removed = [], groupEvents = [];
    tabs.onDidChangeTabs(e => removed.push(...e.closed));
    tabs.onDidChangeTabGroups(e => groupEvents.push(e));
    assert.equal(await tabs.close([]), true);
    await assert.rejects(tabs.close([first, tab]));
    assert.equal(calls.length, 0);
    left.veto = true;
    assert.equal(await tabs.close(tab, true), false);
    assert.equal(first.activeTab, tab);
    assert.equal(removed.length, 0);
    left.veto = false;
    assert.equal(await tabs.close([tab, tab], true), true);
    assert.deepEqual(calls, [[73, ['a.ts'], true], [73, ['a.ts'], true]]);
    assert.equal(first.tabs.length, 1);
    assert.equal(second.tabs.length, 2);
    assert.equal(removed[0], tab);
    await assert.rejects(tabs.close(tab));
    assert.equal(await tabs.close([second], true), true);
    assert.equal(groupEvents.at(-1).closed[0], second);
    assert.equal(tabs.all.length, 1);
    await assert.rejects(tabs.close(second));
    groups.groups.unshift(group(42));
    changes.fire();
    await Promise.resolve();
    assert.equal(groupEvents.at(-1).opened[0], tabs.all[0]);
    assert.equal(first.viewColumn, 2);
    assert.equal(tabs.all[0].activeTab, undefined);
    assert.equal(await bridge.close({ windowId: 'other-window', kind: 'groups', ids: [73] }), false);
    assert.equal(first.tabs.length, 1);
  });
});
