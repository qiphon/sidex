import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('packaged TextMate and editor worker URLs do not use opaque location.origin', () => {
  const source = fs.readFileSync('src/vs/platform/webWorker/browser/webWorkerServiceImpl.ts', 'utf8');
  for (const name of ['editorWorker', 'textMateWorker', 'extensionHostWorker', 'outputLinkComputerMain']) {
    assert.match(source, new RegExp(`new URL\\('/assets/${name}\\.js', globalThis\\.location\\.href\\)`));
  }
  const textmate = fs.readFileSync('src/vs/workbench/services/textMate/browser/textMateTokenizationFeatureImpl.ts', 'utf8');
  assert.match(textmate, /location\.origin === 'null'/);
});
