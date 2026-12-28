import { expect, test } from 'bun:test';

const parser = () => import('../../src/vs/workbench/contrib/scm/browser/gitMergeConflicts.ts');

test('merge edits resolve one block only, excluding the common ancestor and keeping CRLF', async () => {
  const { scanConflicts, conflictEdit } = await parser();
  const lines = ['before', '<<<<<<< HEAD', 'ours', '||||||| base', 'old', '=======', 'theirs', '>>>>>>> next',
    'after', '<<<<<<< HEAD', '=======', 'new line', '>>>>>>> next', ''];
  const { conflicts } = scanConflicts(lines);
  expect(conflicts).toHaveLength(2);
  const edit = conflictEdit(lines, conflicts[0], 'both', '\r\n');
  expect(edit.range).toMatchObject({ startLineNumber: 2, startColumn: 1, endLineNumber: 9, endColumn: 1 });
  expect(edit.text).toBe('ours\r\ntheirs\r\n');
  expect(conflictEdit(lines, conflicts[1], 'current', '\n').text).toBe('');
  expect(conflictEdit(lines, conflicts[1], 'incoming', '\n').text).toBe('new line\n');
});

test('resolving a final conflict with custom marker width preserves a missing final newline', async () => {
  const { scanConflicts, conflictEdit } = await parser();
  const lines = ['<<<<<<<<< current', 'A', '=========', 'B', '>>>>>>>>> incoming'];
  const { conflicts } = scanConflicts(lines);
  expect(conflicts).toHaveLength(1);
  expect(conflictEdit(lines, conflicts[0], 'incoming', '\n').text).toBe('B');
  expect(conflictEdit(lines, conflicts[0], 'current', '\n').range.endColumn).toBe(lines[4].length + 1);
});

test('incomplete or nested markers block staging and offer no destructive edit', async () => {
  const { scanConflicts } = await parser();
  for (const lines of [['<<<<<<< HEAD', 'A', '======='], ['a', '>>>>>>> other'],
    ['<<<<<<< HEAD', '<<<<<<< nested', 'a', '=======', 'b', '>>>>>>> other', '=======', 'c', '>>>>>>> end']]) {
    expect(scanConflicts(lines)).toMatchObject({ conflicts: [], hasMarkers: true });
  }
  expect(scanConflicts(['header', '=======', 'text', 'no <<<<<<< marker'])).toEqual({ conflicts: [], hasMarkers: false });
});
