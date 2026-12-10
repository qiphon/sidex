import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
const view = readFileSync(new URL('../../src/vs/workbench/contrib/sidexChat/browser/settings/sections/backupSection.ts', import.meta.url), 'utf8');
test('backup controls have labelled groups and visible input labels', () => {
  for (const title of ['网盘账号', '备份设置', '云端备份']) expect(view).toContain(title);
  expect(view).toContain("createElement('legend')");
  expect(view).toContain("createElement('label')");
});

test('Baidu account setup asks only for the two application keys', () => {
  const labels = [...view.matchAll(/field\('([^']+)',\s*\w+,\s*account\)/g)].map(match => match[1]);
  expect(labels).toEqual(['AppKey', 'SecretKey']);
  expect(view).not.toMatch(/登记回调地址|127\.0\.0\.1:8787/);
});
