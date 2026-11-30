import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
const section = read('src/vs/workbench/contrib/sidexChat/browser/settings/sections/generalSection.ts');
const actions = () => read('src/vs/workbench/contrib/sidexChat/browser/settings/preferencesActions.ts');
test('editor settings uses the real Workbench command', () => {
	assert.match(section, /sidex.preferences.openEditor/);
	assert.match(actions(), /workbench.action.openSettings2/);
});
test('keyboard shortcuts uses the real registered command', () => {
	assert.match(section, /sidex.preferences.openKeybindings/);
	assert.match(actions(), /workbench.action.openGlobalKeybindings/);
});
test('reset uses scoped Workbench storage, not a fake setting', () => {
	assert.doesNotMatch(section, /sidex.general.dismissedDialogs/);
	assert.match(actions(), /storage.remove\(/);
	assert.match(actions(), /StorageScope.WORKSPACE/);
	assert.match(actions(), /StorageScope.APPLICATION/);
});
test('import invokes a real action', () => {
	assert.doesNotMatch(section, /Coming soon — VS Code settings import/);
	assert.match(section, /sidex.preferences.importSettings/);
	assert.match(actions(), /showOpenDialog/);
	assert.match(actions(), /updateValue/);
});
