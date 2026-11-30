/** WebKit custom schemes may have an opaque ("null") origin. The full page
 * URL still resolves packaged assets correctly, including on macOS. */
export function resolveTextMateWasmUrl(pageHref: string): string {
	return new URL('/onig.wasm', pageHref).href;
}

export async function loadTextMateWasm(url: string, fetchAsset: typeof fetch = fetch): Promise<ArrayBuffer> {
	const response = await fetchAsset(url);
	if (!response.ok) {
		throw new Error(`[SideX-TextMate] WASM request failed (${response.status}): ${url}`);
	}
	const bytes = await response.arrayBuffer();
	const header = new Uint8Array(bytes, 0, Math.min(8, bytes.byteLength));
	if (header.length < 8 || header[0] !== 0 || header[1] !== 0x61 || header[2] !== 0x73 || header[3] !== 0x6d) {
		throw new Error(`[SideX-TextMate] Invalid WASM response: ${url}`);
	}
	return bytes;
}
