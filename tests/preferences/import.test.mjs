import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const source = readFileSync(new URL('../../src/vs/workbench/contrib/sidexChat/browser/settings/preferencesImport.ts', import.meta.url), 'utf8');
const { planImport, applyImport } = await import('data:text/javascript;base64,' + Buffer.from(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText).toString('base64'));
for (const [key, value] of [['editor.fontSize', 16], ['editor.tabSize', 4], ['editor.wordWrap', 'on'], ['editor.lineNumbers', 'relative'], ['editor.insertSpaces', true], ['editor.formatOnSave', false], ['editor.minimap.enabled', false], ['workbench.colorTheme', 'Dark'], ['files.autoSave', 'afterDelay']]) {
	test('imports valid ' + key, () => assert.deepEqual(planImport({ [key]: value }).entries, [[key, value]]));
}
for (const [key, value] of [['editor.fontSize', '16'], ['editor.tabSize', 0], ['editor.wordWrap', ['on']], ['editor.lineNumbers', 'unknown'], ['editor.formatOnSave', 'true'], ['apiKey', 'secret'], ['terminal.integrated.profiles.linux', {}], ['__proto__', {}]]) {
	test('skips unsupported ' + key, () => assert.deepEqual(planImport({ [key]: value }).entries, []));
}
test('invalid root rejected', () => { for (const data of [null, [], 'text']) assert.throws(() => planImport(data)); });
test('failed write rolls back previously applied settings', async () => {
	const data = new Map([['editor.fontSize', 14], ['editor.tabSize', 2]]);
	await assert.rejects(applyImport([['editor.fontSize', 16], ['editor.tabSize', 4]], key => data.get(key), async (key, value) => { if (key === 'editor.tabSize') throw Error('disk'); data.set(key, value); }));
	assert.equal(data.get('editor.fontSize'), 14);
});
test('successful import preserves unrelated values', async () => {
	const data = new Map([['other', true]]);
	await applyImport([['editor.fontSize', 16]], key => data.get(key), async (key, value) => { data.set(key, value); });
	assert.deepEqual([...data], [['other', true], ['editor.fontSize', 16]]);
});
