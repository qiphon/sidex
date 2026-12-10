import { test, expect } from 'bun:test';
import { relativeModuleAt } from '../../src/vs/workbench/contrib/extensions/browser/relativeModuleAt.ts';
test('TSX import paths resolve on the specifier only', () => {
  const line = "import { Card } from './Card';";
  expect(relativeModuleAt(line, line.indexOf('Card', 20) + 1)).toBe('./Card');
  expect(relativeModuleAt(line, 10)).toBeUndefined();
  expect(relativeModuleAt("const text = './Card'", 17)).toBeUndefined();
});
