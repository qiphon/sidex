import { expect, test } from 'bun:test';
import { LineCommentCommand, Type } from '../../src/vs/editor/contrib/comment/browser/lineCommentCommand.ts';
import { Selection } from '../../src/vs/editor/common/core/selection.ts';

// Model the startup interval where Vue's config is present but TextMate has no embedded tokens yet.
function toggle(prefix, line, { token = 'vue', language = 'vue', rules = {}, forbidRead = false } = {}) {
  const number = prefix.split('\n').length;
  const markup = { blockCommentStartToken: '<!--', blockCommentEndToken: '-->' };
  const configs = { vue: markup, html: markup, ...rules };
  const model = {
    tokenization: { tokenizeIfCheap() {} },
    getLanguageId: () => language,
    getLanguageIdAtPosition: () => token,
    getLineContent: () => line,
    getLineFirstNonWhitespaceColumn: () => line.search(/\S/) + 1,
    getOffsetAt: () => prefix.length,
    getValueInRange(range) {
      if (forbidRead) throw new Error('unexpected prefix scan');
      expect(range.endLineNumber).toBe(number);
      expect(range.endColumn).toBe(1);
      return prefix;
    }
  };
  const command = new LineCommentCommand({
    getLanguageConfiguration: id => ({ comments: configs[id] })
  }, new Selection(number, 3, number, 3), 2, Type.Toggle, true, true);
  const edits = [];
  command.getEditOperations(model, {
    addEditOperation(range, text) { edits.push({ range, text }); }, trackSelection() { return 'cursor'; }
  });
  for (const { range, text } of edits.sort((a, b) => b.range.startColumn - a.range.startColumn)) {
    line = line.slice(0, range.startColumn - 1) + (text ?? '') + line.slice(range.endColumn - 1);
  }
  return line;
}

test('Cmd+/ toggles Vue JS and TS script lines before embedded tokens and configurations arrive', () => {
  for (const tag of ['<script>', '<script setup lang="ts">', "<script\n setup\n lang='tsx'\n>", '<script lang=jsx>']) {
    const prefix = '<template>\n  <!-- <div>Hello</div> -->\n</template>\n' + tag + '\n';
    const line = '  const id = ref(1);';
    expect(toggle(prefix, line)).toBe('  // const id = ref(1);');
    expect(toggle(prefix, '  // const id = ref(1);')).toBe(line);
  }
});

test('a real embedded token or existing configuration takes priority over the Vue fallback', () => {
  const prefix = '<script lang="ts">\n';
  const rules = { typescript: { lineCommentToken: '///' } };
  expect(toggle(prefix, 'run();', { token: 'typescript', rules, forbidRead: true })).toBe('/// run();');
  expect(toggle(prefix, 'run();', { token: 'html', rules })).toBe('/// run();');
  expect(toggle(prefix, 'run();', { language: 'html', token: 'html', forbidRead: true })).toBe('<!-- run(); -->');
});

test('Vue fallback ignores template, style, comments, self-closing or non-JS scripts and tag lookalikes', () => {
  for (const prefix of [
    '<template>\n<script>\n', '<template>\n<script-card>\n', '<style>\n/* <script> */\n',
    '<!--\n<script>\n', '<!-- <script> -->\n', '<script src="./external.ts" />\n',
    '<script lang="coffee">\n', '<script>\nfoo();\n</script>\n<template>\n'
  ]) expect(toggle(prefix, 'text')).toBe('<!-- text -->');
  expect(toggle('<script>\n', '</script>')).toBe('<!-- </script> -->');
});

test('large Vue prefixes are never materialized on the keyboard path', () => {
  const prefix = '<script>\n' + 'x'.repeat(1024 * 1024) + '\n';
  expect(toggle(prefix, 'text', { forbidRead: true })).toBe('<!-- text -->');
});

test('startup line comments stay inside a single Vue script block', () => {
  function preflight(end, token = 'vue') {
    const lines = ['<script lang="ts">', 'a();', 'b();', '</script>', '<template>'];
    const model = {
      tokenization: { tokenizeIfCheap() {} },
      getLanguageId: () => 'vue',
      getLanguageIdAtPosition: () => token,
      getLineContent: n => lines[n - 1],
      getLineFirstNonWhitespaceColumn: () => 1,
      getOffsetAt: pos => lines.slice(0, pos.lineNumber - 1).join('\n').length + 1,
      getValueInRange: () => lines[0] + '\n'
    };
    return LineCommentCommand._gatherPreflightData(Type.Toggle, true, model, 2, end, true, false, {
      getLanguageConfiguration: () => ({ comments: undefined })
    }).supported;
  }
  for (const token of ['vue', 'typescript']) {
    expect(preflight(3, token)).toBe(true);
    expect(preflight(4, token)).toBe(false);
    expect(preflight(5, token)).toBe(false);
  }
});
