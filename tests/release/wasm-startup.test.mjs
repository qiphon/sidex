import { expect, test } from 'bun:test';
import { transform } from 'esbuild';

for (const [bridge, use] of [
  ['hashWasm', api => [api.wasmSha1('sample'), api.wasmSha1Streaming()]],
  ['tfIdfWasm', api => [api.createWasmTfIdfEngine(), api.createWasmTfIdfEngine()]]
]) {
  test(`${bridge} loads once on demand and leaves the JS fallback available`, async () => {
    const source = await Bun.file(`src/vs/base/common/${bridge}.ts`).text();
    const { code } = await transform(source, { loader: 'ts', format: 'cjs' });
    const requests = [];
    const api = new Function('module', 'fetch', code + ';return module.exports;')(
      { exports: {} }, async url => { requests.push(url); return { ok: false, status: 404 }; });
    expect(requests).toEqual([]);
    expect(use(api)).toEqual([null, null]);
    expect(requests).toHaveLength(1);
    await Bun.sleep(0);
    expect(use(api)).toEqual([null, null]);
    expect(requests).toHaveLength(1);
  });
}
