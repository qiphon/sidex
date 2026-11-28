import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');

test('file preview listener stores the resolved Tauri unlisten function', () => {
	assert.doesNotMatch(main, /filePreviewUnlisten\s*=\s*listen</);
	assert.match(main, /filePreviewUnlisten\s*=\s*unlistenFn/);
	assert.match(main, /filePreviewUnlisten\(\)/);
});

test('native file drop narrows the event before reading paths', () => {
	assert.match(main, /const payload = event\.payload;[\s\S]*?if \(payload\?\.type !== 'drop'\) \{[\s\S]*?return;[\s\S]*?const paths = payload\.paths;/);
	assert.doesNotMatch(main, /event\.payload\?\.paths/);
});
