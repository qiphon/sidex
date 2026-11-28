/*---------------------------------------------------------------------------------------------
 * SideX marketplace routing and bounded diagnostics.
 *--------------------------------------------------------------------------------------------*/

export const SIDEX_GALLERY_SERVICE = 'https://marketplace.siden.ai/api/gallery';
export const OPEN_VSX_GALLERY_SERVICE = 'https://open-vsx.org/vscode/gallery';
const PRIMARY_QUERY = `${SIDEX_GALLERY_SERVICE}/extensionquery`;
const OPEN_VSX_QUERY = `${OPEN_VSX_GALLERY_SERVICE}/extensionquery`;

/** The old desktop bootstrap used a relative Vite route on tauri://localhost. */
export function marketplaceQueryUrls(configured: string): string[] {
	const url = configured.replace(/\/$/, '');
	if (url === PRIMARY_QUERY || url === '/api/gallery/extensionquery') {
		return [PRIMARY_QUERY, OPEN_VSX_QUERY];
	}
	try {
		const parsed = new URL(url);
		if (parsed.pathname === '/api/gallery/extensionquery' && !parsed.search && !parsed.username && !parsed.password
			&& ['localhost', '127.0.0.1', 'tauri.localhost'].includes(parsed.hostname)
			&& ['tauri:', 'http:', 'https:'].includes(parsed.protocol)) {
			return [PRIMARY_QUERY, OPEN_VSX_QUERY];
		}
	} catch { /* custom gallery; keep its configured address */ }
	return [configured];
}

export function normalizeMarketplaceServiceUrl(configured: string): string {
	return marketplaceQueryUrls(`${configured.replace(/\/$/, '')}/extensionquery`)[0].slice(0, -'/extensionquery'.length);
}

/** Only use direct files from the Open VSX registry and its known asset hosts. */
export function directOpenVsxAsset(value: string | undefined): string | undefined {
	if (!value) {
		return undefined;
	}
	try {
		const url = new URL(value);
		if (url.protocol === 'https:' && (!url.port || url.port === '443') && !url.username && !url.password
			&& ['open-vsx.org', 'openvsx.eclipsecontent.org', 'openvsxorg.blob.core.windows.net'].includes(url.hostname)) {
			return value;
		}
	} catch { /* invalid asset URL */ }
	return undefined;
}

export function marketplaceLogUrl(value: string): string {
	try {
		const url = new URL(value);
		return `${url.protocol}//${url.host}${url.pathname}`;
	} catch {
		return /^\/api\/gallery(?:\/|$)/.test(value) ? value.split(/[?#]/, 1)[0] : '(configured marketplace)';
	}
}

interface QueryResponse<C> {
	statusCode: number | undefined;
	contentType: string | undefined;
	readBody(): Promise<string | null>;
	context: C;
}

interface QueryResult<T, C> {
	extensions: T[];
	total: number;
	url: string;
	context: C;
}

interface QueryLogger {
	info(message: string): void;
	warn(message: string): void;
}

/** Parse the gallery contract without putting response bodies into errors/logs. */
function parseResult<T>(body: string | null): { extensions: T[]; total: number } {
	if (!body || body.trimStart().startsWith('<')) {
		throw new Error(body ? 'Expected JSON, received HTML' : 'Empty response body');
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		throw new Error('Invalid JSON response');
	}
	const results = (parsed as { results?: unknown } | null)?.results;
	if (!Array.isArray(results)) {
		throw new Error('Invalid gallery response (missing results array)');
	}
	if (results.length === 0) {
		return { extensions: [], total: 0 };
	}
	const first = results[0];
	if (!first || !Array.isArray(first.extensions)) {
		throw new Error('Invalid gallery response (missing extensions array)');
	}
	const metadata = Array.isArray(first.resultMetadata) ? first.resultMetadata.find((entry: any) => entry?.metadataType === 'ResultCount') : undefined;
	const count = Array.isArray(metadata?.metadataItems) ? metadata.metadataItems.find((entry: any) => entry?.name === 'TotalCount')?.count : undefined;
	return {
		extensions: first.extensions,
		total: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : first.extensions.length
	};
}

/** Query only known public fallback for the default marketplace; never fan out custom gallery queries. */
export class MarketplaceQueryRouter {
	private sequence = 0;
	private primaryRetryAt = 0;

	constructor(private readonly clock = Date.now) {}

	async query<T, C>(
		configured: string,
		request: (url: string) => Promise<QueryResponse<C>>,
		log: QueryLogger,
		isCancelled: (error?: unknown) => boolean
	): Promise<QueryResult<T, C>> {
		const id = ++this.sequence;
		const prefix = `[SideX-Marketplace] query=${id}`;
		let urls = marketplaceQueryUrls(configured);
		if (urls[0] !== configured) {
			log.warn(`${prefix} normalized legacy gallery URL ${marketplaceLogUrl(configured)} -> ${marketplaceLogUrl(urls[0])}`);
		}
		if (urls.length > 1 && this.clock() < this.primaryRetryAt) {
			urls = urls.slice(1);
			log.info(`${prefix} primary cooldown; using Open VSX fallback`);
		}
		let failure = 'Marketplace unavailable';
		for (let i = 0; i < urls.length; i++) {
			if (isCancelled()) {
				throw new Error('Canceled');
			}
			const url = urls[i];
			const safeUrl = marketplaceLogUrl(url);
			const started = this.clock();
			log.info(`${prefix} request POST ${safeUrl} attempt=${i + 1}/${urls.length}`);
			let reason = 'Network request failed';
			try {
				const response = await request(url);
				if (isCancelled()) {
					throw new Error('Canceled');
				}
				const status = response.statusCode;
				const contentType = (response.contentType ?? 'unknown').replace(/[\r\n]/g, '').slice(0, 100);
				log.info(`${prefix} response url=${safeUrl} status=${status ?? 'unknown'} contentType=${contentType} durationMs=${this.clock() - started}`);
				if (status === 204) {
					return { extensions: [], total: 0, url, context: response.context };
				}
				if (!status || status < 200 || status >= 300) {
					reason = `HTTP ${status ?? 'unknown'}`;
					throw new Error(reason);
				}
				if (/^\s*text\/html\b/i.test(contentType)) {
					reason = 'Expected JSON, received HTML';
					throw new Error(reason);
				}
				reason = 'Response body could not be read';
				const body = await response.readBody();
				if (isCancelled()) {
					throw new Error('Canceled');
				}
				let result;
				try {
					result = parseResult<T>(body);
				} catch (error) {
					reason = error instanceof Error ? error.message : 'Invalid gallery response';
					throw error;
				}
				if (url === PRIMARY_QUERY) {
					this.primaryRetryAt = 0;
				}
				log.info(`${prefix} success url=${safeUrl} count=${result.extensions.length} total=${result.total} bodyChars=${body?.length ?? 0} durationMs=${this.clock() - started}`);
				return { ...result, url, context: response.context };
			} catch (error) {
				if (isCancelled(error)) {
					throw error;
				}
				failure = `${reason} (${safeUrl})`;
				log.warn(`${prefix} failed: ${failure} durationMs=${this.clock() - started}`);
				if (url === PRIMARY_QUERY && urls.length > 1) {
					this.primaryRetryAt = this.clock() + 60_000;
					log.warn(`${prefix} fallback to Open VSX; primary retry in 60s`);
				}
			}
		}
		throw new Error(`Marketplace query failed: ${failure}. See Output > Window for diagnostics.`);
	}
}
