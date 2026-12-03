import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('release highlighting filesystem fixtures have a bounded Windows CI timeout', () => {
  const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const command = scripts['test:release'].split('&&').find(part => part.includes('tests/highlighting/'));
  assert.ok(command, 'release must still run the highlighting suite');
  // Windows scans a temporary extension catalog and starts Bun twice in
  // the theme compatibility test. The default 5 seconds is insufficient.
  assert.match(command, /--max-concurrency\s+1\b/);
  const timeout = Number(command.match(/--timeout(?:=|\s+)(\d+)/)?.[1]);
  assert.ok(timeout >= 30_000 && timeout <= 120_000, 'allow bounded filesystem and subprocess work on slow runners');
});
