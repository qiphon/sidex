import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
test('production build validates the Tauri command registry before bundling', () => {
	assert.match(scripts['test:release'] ?? '', /(?:node --test|bun test) tests\/release\/\*\.test\.mjs/);
	assert.match(scripts.build, /(?:npm|bun) run setup && (?:npm|bun) run test:release && .*vite.*build/);
});
