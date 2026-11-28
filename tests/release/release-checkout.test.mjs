import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const workflow = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');

test('release builds the exact triggering commit instead of another branch', () => {
	const checkout = workflow.match(/- uses: actions\/checkout@v4\r?\n\s+with:\r?\n([\s\S]*?)(?=\r?\n\s+-(?: name:| uses:)|$)/);
	assert.ok(checkout, 'release checkout step is missing');
	assert.match(checkout[1], /ref: \$\{\{ github\.sha \}\}/);
	assert.doesNotMatch(checkout[1], /ref: fix-extension/);
});

test('release verifies the checked-out commit before any build step', () => {
	const verification = workflow.indexOf('- name: Verify release checkout');
	assert.ok(verification > workflow.indexOf('actions/checkout@v4'));
	assert.ok(verification < workflow.indexOf('- name: Setup Node.js'));
	assert.match(workflow, /git rev-parse HEAD/);
	assert.match(workflow, /git rev-parse "\$\{GITHUB_SHA\}\^\{commit\}"/);
	assert.match(workflow, /if \[ "\$actual" != "\$expected" \]; then[\s\S]*?exit 1/);
});
