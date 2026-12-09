import { expect, test } from 'bun:test';
import { vueTemplateDefinition } from '../../src/vue-template-definition.ts';

const source = `<template>
  <div :title="title" @click="reset">{{ count }} {{ state.count }}</div>
  <div v-for="count in rows">{{ count }}</div>
</template>
<script setup lang="ts">
import { reset } from './actions'
const { title } = defineProps<{ title: string }>()
const count = 1, rows = [count], state = { count }
</script>`;
for (const [snippet, name, declaration] of [
  ['"title"', 'title', 'title } ='],
  ['"reset"', 'reset', "reset } from"],
  ['{{ count }}', 'count', 'count = 1'],
  ['state.count', 'state', 'state ='],
  ['in rows', 'rows', 'rows ='],
]) {
  test('template navigation ' + snippet, () => {
    const start = source.indexOf(declaration);
    expect(vueTemplateDefinition(source, source.indexOf(snippet) + snippet.indexOf(name) + 1)).toEqual([start, start + name.length]);
  });
}
test('member names and shadowed bindings do not jump to unrelated script variables', () => {
  expect(vueTemplateDefinition(source, source.indexOf('.count') + 2)).toBeUndefined();
  expect(vueTemplateDefinition(source, source.lastIndexOf('{{ count') + 4)?.[0]).not.toBe(source.indexOf('count = 1'));
});
test('Options API methods, data, computed and setup return values', () => {
	const source = `<template>{{ title }} {{ total }} {{ reset }} {{ ready }}</template>
<script>export default { data() { return { title: 'ok' } }, computed: { total() {} }, methods: { reset() {} }, setup() { const ready = true; return { ready } } }</script>`;
	for (const [name, declaration] of [['title','title:'], ['total','total()'], ['reset','reset()'], ['ready','ready =']]) {
		expect(vueTemplateDefinition(source, source.indexOf(name) + 1)?.[0]).toBe(source.indexOf(declaration));
	}
});
test('template can use declared props without destructuring the props object', () => {
	for (const declaration of ['defineProps<{ title: string }>()', 'defineProps({ title: String })']) {
		const source = '<template>{{ title }}</template><script setup lang="ts">const props = ' + declaration + '</script>';
		expect(vueTemplateDefinition(source, source.indexOf('title') + 1)?.[0]).toBe(source.lastIndexOf('title'));
	}
});
