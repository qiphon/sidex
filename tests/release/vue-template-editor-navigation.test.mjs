import { expect, test } from 'bun:test';
import { LanguageFeaturesService } from '../../src/vs/editor/common/services/languageFeaturesService.ts';
import { URI } from '../../src/vs/base/common/uri.ts';
import { vueTemplateDefinition } from '../../src/vue-template-definition.ts';

test('a fresh editor resolves a Vue template click before native or extension startup', async () => {
	const lines = ['<template>😀 {{ n }}</template>', '<script setup>const n = 1</script>'];
	const source = lines.join('\r\n');
	const use = lines[0].indexOf(' n ') + 1;
	const declaration = lines[1].indexOf(' n ') + 1;
	const model = {
		uri: URI.file('/workspace/App.vue'),
		getLanguageId: () => 'vue',
		isTooLargeForSyncing: () => false,
		getValue: () => source,
		getVersionId: () => 1,
		isDisposed: () => false,
		getWordAtPosition: () => ({ word: 'n', startColumn: use + 1, endColumn: use + 2 }),
		getOffsetAt: pos => pos.column - 1,
		getPositionAt: offset => ({ lineNumber: 2, column: offset - lines[0].length - 2 + 1 }),
	};
	const providers = new LanguageFeaturesService().definitionProvider.ordered(model);
	expect(providers).toHaveLength(1);
	for (const column of [use + 1, use + 2]) {
		const result = await providers[0].provideDefinition(model, {lineNumber: 1, column}, {isCancellationRequested: false});
		expect(result?.uri).toBe(model.uri);
		expect(result?.range).toMatchObject({
			startLineNumber: 2, endLineNumber: 2, startColumn: declaration + 1, endColumn: declaration + 2,
		});
	}
});

for (const directive of [':title', 'v-bind:title', ':page-title']) {
	test('same-name Vue binding resolves ' + directive, () => {
		const name = directive.includes('-title') ? 'pageTitle' : 'title';
		const source = '<template><Card ' + directive + ' /></template><script setup>const ' + name + ' = 1</script>';
		const target = source.lastIndexOf(name);
		expect(vueTemplateDefinition(source, source.indexOf('title') + 1)).toEqual([target, target + name.length]);
	});
}

test('plain HTML attribute names do not refer to setup variables', () => {
	const source = '<template><div title="title"/></template><script setup>const title = 1</script>';
	expect(vueTemplateDefinition(source, source.indexOf('title') + 1)).toBeUndefined();
});

for (const declaration of ['interface Props { title: string }', 'type Props = { title: string }']) {
	test('template variables resolve props declared in ' + declaration, () => {
		const source = '<template>{{ title }}</template><script setup lang="ts">defineProps<Props>(); ' + declaration + '</script>';
		const target = source.lastIndexOf('title');
		expect(vueTemplateDefinition(source, source.indexOf('title') + 1)).toEqual([target, target + 5]);
	});
}
