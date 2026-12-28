import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../../infrastructure/marketplace-proxy/src/worker.ts';

const gallery = 'https://marketplace.siden.ai/api/gallery/extensionquery';
const microsoft = 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery';
const openVsx = 'https://open-vsx.org/vscode/gallery/extensionquery';
const batch = {
	filters: [{ criteria: [{ filterType: 7, value: 'demo.css' }, { filterType: 7, value: 'demo.md' }], pageSize: 2 }],
	flags: 914
};

async function query(upstream, body = batch) {
	const calls = [];
	const writes = [];
	const store = { get: async () => null, match: async () => undefined, put: async key => { writes.push(key); } };
	const originalFetch = globalThis.fetch;
	const originalCaches = globalThis.caches;
	try {
		globalThis.caches = { default: store };
		globalThis.fetch = async (url, init) => {
			calls.push(new Request(url, init));
			return upstream(String(url));
		};
		const request = new Request(gallery, {
			method: 'POST', body: JSON.stringify(body),
			headers: { 'content-type': 'application/json', 'x-market-user-id': 'private' }
		});
		const response = await worker.fetch(request, { MARKETPLACE_CACHE: store }, { waitUntil() {} });
		return { calls, writes, response, data: await response.json() };
	} finally {
		globalThis.fetch = originalFetch;
		if (originalCaches === undefined) { delete globalThis.caches; } else { globalThis.caches = originalCaches; }
	}
}

test('batch lookup survives a Microsoft outage and preserves the Open VSX files without caching the degraded result', async () => {
	const file = { assetType: 'Microsoft.VisualStudio.Services.VSIXPackage', source: 'https://open-vsx.org/api/demo/css/1.0.0/file/demo.css-1.0.0.vsix' };
	const version = { version: '1.0.0', files: [file], assetUri: 'https://open-vsx.org/vscode/unpkg/demo/css/1.0.0' };
	const result = { results: [{ extensions: [{ extensionName: 'css', versions: [version] }] }] };
	const { calls, response, data, writes } = await query(url => url === microsoft ? new Response(null, { status: 503 }) : Response.json(result));
	assert.equal(response.status, 200);
	assert.deepEqual(calls.map(call => call.url), [microsoft, openVsx]);
	assert.deepEqual(await calls[1].json(), batch);
	assert.equal(calls[1].headers.has('x-market-user-id'), false);
	assert.deepEqual(data.results[0].extensions[0].versions[0], { ...version, directOpenVsx: true });
	assert.match(response.headers.get('cache-control'), /no-store/);
	assert.equal(writes.length, 0);
});

test('batch by ID falls back on invalid upstream replies and connection failures, but respects a valid empty result', async () => {
	const byId = { filters: [{ criteria: [{ filterType: 4, value: '123' }] }], flags: 0 };
	const empty = { results: [{ extensions: [] }] };
	for (const fail of [() => { throw new Error('offline'); }, () => new Response('<html>'), () => Response.json({})]) {
		const { calls, response, data } = await query(url => url === microsoft ? fail() : Response.json(empty), byId);
		assert.equal(response.status, 200);
		assert.deepEqual(calls.map(call => call.url), [microsoft, openVsx]);
		assert.deepEqual(data, empty);
	}
	const { calls, writes } = await query(() => Response.json(empty), byId);
	assert.deepEqual(calls.map(call => call.url), [microsoft]);
	assert.equal(writes.length, 2);
});

test('successful batch lookups keep rewriting Microsoft assets, while two failures stay visible to the client', async () => {
	const version = { assetUri: 'https://demo.gallerycdn.vsassets.io/extensions/demo/css/1.0.0/1' };
	const { calls, data } = await query(() => Response.json({ results: [{ extensions: [{ versions: [version] }] }] }));
	assert.deepEqual(calls.map(call => call.url), [microsoft]);
	const rewritten = data.results[0].extensions[0].versions[0];
	assert.ok(rewritten.assetUri.startsWith('https://marketplace.siden.ai/api/asset/microsoft/'));
	assert.equal(rewritten.fallbackAssetUri, rewritten.assetUri);
	const failed = await query(url => url === microsoft ? new Response(null, { status: 502 }) : Response.json({ results: null }));
	assert.equal(failed.response.status, 502);
	assert.deepEqual(failed.calls.map(call => call.url), [microsoft, openVsx]);
	assert.equal(failed.writes.length, 0);
});
