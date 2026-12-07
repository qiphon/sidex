import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../../src/vs/platform/extensionManagement/common/marketplaceQuery.ts', import.meta.url), 'utf8');
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const { marketplaceQueryUrls, MarketplaceQueryRouter, directOpenVsxAsset } = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
const primary = 'https://marketplace.siden.ai/api/gallery/extensionquery';
const fallback = 'https://open-vsx.org/vscode/gallery/extensionquery';
const valid = (extensions = [], total = extensions.length) => JSON.stringify({ results: [{ extensions, resultMetadata: [{ metadataType: 'ResultCount', metadataItems: [{ name: 'TotalCount', count: total }] }] }] });
const response = (body, statusCode = 200, contentType = 'application/json') => ({ statusCode, contentType, readBody: async () => body, context: { statusCode } });
const logger = () => {
	const messages = [];
	return { messages, info: message => messages.push(message), warn: message => messages.push(message) };
};

test('legacy local gallery URL is never sent to the packaged desktop origin', () => {
	for (const url of ['/api/gallery/extensionquery', 'tauri://localhost/api/gallery/extensionquery',
		'https://tauri.localhost/api/gallery/extensionquery', 'http://localhost:1420/api/gallery/extensionquery', primary]) {
		assert.deepEqual(marketplaceQueryUrls(url), [primary, fallback]);
	}
	assert.deepEqual(marketplaceQueryUrls('https://custom.example/gallery/extensionquery'), ['https://custom.example/gallery/extensionquery']);
});

test('HTML returned with status 200 triggers the public registry fallback without exposing the HTML', async () => {
	const router = new MarketplaceQueryRouter();
	const log = logger();
	const calls = [];
	const result = await router.query('/api/gallery/extensionquery', async url => {
		calls.push(url);
		return url === primary ? response('<!doctype html><html>do-not-log-this-body</html>', 200, 'text/html') : response(valid([{ extensionId: 'demo.ext' }], 30));
	}, log, () => false);
	assert.deepEqual(calls, [primary, fallback]);
	assert.equal(result.total, 30);
	assert.equal(result.extensions[0].extensionId, 'demo.ext');
	assert.equal(result.url, fallback);
	assert.match(log.messages.join('\n'), /status=200.*contentType=text\/html/);
	assert.match(log.messages.join('\n'), /fallback/i);
	assert.match(log.messages.join('\n'), /durationMs=/);
	assert.doesNotMatch(log.messages.join('\n'), /do-not-log-this-body/);
});

test('valid empty result is authoritative and does not trigger fallback', async () => {
	const calls = [];
	const result = await new MarketplaceQueryRouter().query(primary, async url => {
		calls.push(url);
		return response(valid());
	}, logger(), () => false);
	assert.deepEqual(calls, [primary]);
	assert.deepEqual(result.extensions, []);
	assert.equal(result.total, 0);
});

test('bad JSON or invalid result schema is recovered; both failures surface a bounded error', async () => {
	const log = logger();
	const router = new MarketplaceQueryRouter();
	await assert.rejects(router.query(primary, async url => url === primary
		? response('{"results":null}')
		: response('<html>private-body</html>', 502, 'application/json'), log, () => false), error => {
		assert.match(error.message, /HTTP 502/);
		assert.doesNotMatch(error.message, /private-body|<html>/);
		return true;
	});
	assert.doesNotMatch(log.messages.join('\n'), /private-body/);
});

test('failure cooldown avoids repeatedly querying an unavailable primary endpoint', async () => {
	let time = 0;
	const router = new MarketplaceQueryRouter(() => time);
	const calls = [];
	const request = async url => {
		calls.push(url);
		return url === primary ? response('failure', 503) : response(valid());
	};
	await router.query(primary, request, logger(), () => false);
	await router.query(primary, request, logger(), () => false);
	assert.deepEqual(calls, [primary, fallback, fallback]);
	time += 120_000;
	await router.query(primary, request, logger(), () => false);
	assert.deepEqual(calls, [primary, fallback, fallback, primary, fallback]);
});

test('primary HTTP 502 recovers through Open VSX and retains results during the cooldown', async () => {
	let time = 0;
	const router = new MarketplaceQueryRouter(() => time);
	const calls = [];
	const request = async url => {
		calls.push(url);
		return url === primary ? response('bad gateway', 502) : response(valid([{ extensionId: 'Vue.volar' }]));
	};
	for (let i = 0; i < 2; i++) {
		const result = await router.query(primary, request, logger(), () => false);
		assert.equal(result.url, fallback);
		assert.equal(result.extensions[0].extensionId, 'Vue.volar');
		time += 1000;
	}
	assert.deepEqual(calls, [primary, fallback, fallback]);
});

test('cancelled request never starts the fallback', async () => {
	let cancelled = false;
	const calls = [];
	await assert.rejects(new MarketplaceQueryRouter().query(primary, async url => {
		calls.push(url);
		cancelled = true;
		throw new Error('cancelled request');
	}, logger(), () => cancelled));
	assert.deepEqual(calls, [primary]);
});

test('independent custom galleries never silently share queries with the public registry', async () => {
	const calls = [];
	await assert.rejects(new MarketplaceQueryRouter().query('https://custom.example/gallery/extensionquery', async url => {
		calls.push(url);
		return response('<html>wrong</html>', 200, 'text/html');
	}, logger(), () => false));
	assert.deepEqual(calls, ['https://custom.example/gallery/extensionquery']);
});

test('fallback assets retain validated Open VSX source instead of the broken primary gateway', () => {
	const url = 'https://open-vsx.org/api/demo/ext/1.0.0/file/demo.ext-1.0.0.vsix';
	assert.equal(directOpenVsxAsset(url), url);
	for (const bad of ['http://open-vsx.org/file', 'https://open-vsx.org.evil.example/file', 'https://user@open-vsx.org/file']) {
		assert.equal(directOpenVsxAsset(bad), undefined);
	}
});
