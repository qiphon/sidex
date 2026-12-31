import { restartServer } from './localServer.js';
import { readModelPreferences, type ModelInvoke } from './modelPreferences.js';

const DAY = 24 * 60 * 60 * 1000;
const CACHE = 'sidex.modelUpdates.v1';
const CHANGED = 'sidex-model-updates';
type Cache = Pick<Storage, 'getItem' | 'setItem'>;

interface ModelNotice {
	provider: string;
	label: string;
	ids: string[];
}

interface Snapshot extends ModelNotice {
	endpoint: string;
	checkedAt: number;
	known: string[] | null;
}

function snapshots(storage: Cache): Snapshot[] {
	try {
		const raw = JSON.parse(storage.getItem(CACHE) ?? '[]');
		const strings = (v: unknown) => Array.isArray(v) && v.every(id => typeof id === 'string');
		if (Array.isArray(raw)) {
			return raw.filter(p => typeof p?.provider === 'string' && typeof p.label === 'string'
				&& Number.isFinite(p.checkedAt) && strings(p.ids) && (p.known === null || strings(p.known)));
		}
	} catch { /* A damaged cache should only cost a silent baseline. */ }
	return [];
}

function save(storage: Cache, data: Snapshot[]): void {
	const json = JSON.stringify(data);
	try {
		if (storage.getItem(CACHE) === json) { return; }
		storage.setItem(CACHE, json);
	} catch { return; } // Cache failure must not interrupt a settings save.
	if (typeof window !== 'undefined') { window.dispatchEvent(new Event(CHANGED)); }
}

export function pendingModels(storage: Cache): ModelNotice[] {
	return snapshots(storage).filter(p => p.ids.length).map(({ provider, label, ids }) => ({ provider, label, ids }));
}

export function dismissModelUpdates(storage: Cache, added?: Set<string>): void {
	const data = snapshots(storage);
	if (!data.some(p => p.ids.length)) { return; }
	for (const p of data) { p.ids = added ? p.ids.filter(id => !added.has(id)) : []; }
	save(storage, data);
}

// Keychain access is local to this process, never part of the shared catalog.
type LockedProvider = Pick<ModelNotice, 'provider' | 'label'>;
let lockedProviders: LockedProvider[] = [];

export function observeModelUpdates(render: (updates: ModelNotice[], locked: LockedProvider[]) => void) {
	const update = () => render(pendingModels(localStorage), lockedProviders);
	const otherWindow = (event: StorageEvent) => { if (event.key === CACHE) { update(); } };
	window.addEventListener(CHANGED, update);
	window.addEventListener('storage', otherWindow);
	update();
	return { dispose() {
		window.removeEventListener(CHANGED, update);
		window.removeEventListener('storage', otherWindow);
	} };
}

// A different base URL behind the same provider ID is a different catalog.
// Keep only a fingerprint because custom URLs can include private path segments.
async function endpointId(url: string): Promise<string> {
	if (!url || !globalThis.crypto?.subtle) { return ''; }
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
	return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}

/** Only the native provider commands handle credentials. Never cache API keys, endpoints or account details. */
export async function checkForNewModels(invoke: ModelInvoke, storage: Cache, now: number): Promise<number> {
	const [providers, accounts, { names, enabled }] = await Promise.all([
		invoke('providers_status'), invoke('accounts_list').catch(() => []), readModelPreferences(invoke),
	]);
	if (!Array.isArray(providers)) { return now + DAY; }
	const locked = new Map<string, string>();
	const registered = new Set([...names.keys(), ...(enabled ?? [])]);
	const active = new Map<string, { label: string; endpoint: string }>();
	for (const p of providers) {
		if (!p?.id || !p.configured || !p.enabled) { continue; }
		if (p.requiresUnlock) {
			locked.set(p.id, p.label || p.id);
			continue;
		}
		// Keyless loopback defaults show as configured even if the user never selected them.
		if (p.keyless && ![...registered].some(id => id.startsWith(p.id + '/'))) { continue; }
		active.set(p.id, { label: p.label || p.id, endpoint: await endpointId(p.baseUrl) });
	}
	lockedProviders = Array.from(locked, ([provider, label]) => ({ provider, label }));
	if (typeof window !== 'undefined') { window.dispatchEvent(new Event(CHANGED)); }
	// CLI Connect is independent of the API-key switch for the same provider.
	if (Array.isArray(accounts)) {
		for (const a of accounts) {
			if (a?.connected && a.available && !a.expired && !active.has(a.provider) && !locked.has(a.provider)) {
				active.set(a.provider, { label: a.displayName || a.provider, endpoint: 'cli' });
			}
		}
	}

	const previous = new Map(snapshots(storage).map(p => [p.provider, p]));
	const results = await Promise.all([...active].map(async ([provider, { label, endpoint }]): Promise<Snapshot> => {
		const prior = previous.get(provider);
		const old = prior?.endpoint === endpoint ? prior : undefined;
		if (old && old.checkedAt <= now && now - old.checkedAt < DAY) { return old; }
		const next: Snapshot = { provider, label, endpoint, checkedAt: now, known: old?.known ?? null, ids: old?.ids ?? [] };
		try {
			const models = await invoke('providers_list_models', { provider });
			if (!Array.isArray(models)) { return next; }
			const live = new Set<string>(models.map(m => m?.id).filter(id => typeof id === 'string' && id.trim()));
			if (!live.size && (models.length || next.known)) { return next; }
			const known = new Set(next.known);
			// First successful response is the baseline, not a notification about every model.
			if (next.known) {
				next.ids = next.ids.filter(id => live.has(id));
				for (const id of live) {
					if (!known.has(id)) { next.ids.push(id); }
				}
			}
			next.known = [...new Set([...known, ...live])];
		} catch { /* Keep the last successful catalog and try again next day. */ }
		return next;
	}));

	// A notice may have been dismissed while the provider request was in flight.
	const current = new Map(snapshots(storage).map(p => [p.provider, p.ids]));
	for (const p of results) {
		const before = new Set(previous.get(p.provider)?.ids);
		const pending = new Set(current.get(p.provider));
		p.ids = p.ids.filter(id => !registered.has(id) && (!before.has(id) || pending.has(id)));
	}
	// Keep the last baseline while locked. A successful unlock can check immediately.
	save(storage, [...results, ...[...previous.values()].filter(p => locked.has(p.provider))]);
	return Math.min(now + DAY, ...results.map(p => p.checkedAt + DAY));
}

export function scheduleModelUpdates(invoke: ModelInvoke) {
	let timer: number | undefined;
	let retryTimer: number | undefined;
	let lastRetry = 0;
	let due = 0;
	let disposed = false;
	let running = false;
	let rescan = false;

	const run = async (retryLocks = false) => {
		if (disposed || running) { return; }
		running = true;
		window.clearTimeout(timer);
		const check = async () => {
			if (retryLocks && lockedProviders.length && !disposed) {
				lastRetry = Date.now();
				// This native command can only retry silently. Never request
				// interactive access from a timer or a focus event.
				if (await invoke('providers_retry_locked') === true) {
					await restartServer();
				}
			}
			return checkForNewModels(invoke, localStorage, Date.now());
		};
		try {
			// Multiple SideX windows share one catalog and one daily request per provider.
			due = navigator.locks ? await navigator.locks.request(CACHE, check) : await check();
		} catch { due = Date.now() + DAY; }
		running = false;
		if (disposed) { return; }
		if (rescan) { rescan = false; due = 0; }
		timer = window.setTimeout(() => void run(), Math.max(0, due - Date.now()));
		// macOS can still be unlocking the login Keychain during startup.
		// Retry once, then only when the user returns to a locked window.
		if (lockedProviders.length && !lastRetry && retryTimer === undefined) {
			retryTimer = window.setTimeout(() => {
				if (lockedProviders.length) { void run(true); }
			}, 2000);
		}
	};
	const wake = () => {
		if (!running && lockedProviders.length && Date.now() - lastRetry >= 5000) {
			window.clearTimeout(retryTimer);
			void run(true);
		} else if (Date.now() >= due) {
			void run();
		}
	};
	const providersChanged = () => {
		if (running) { rescan = true; }
		else { void run(); }
	};
	window.addEventListener('focus', wake);
	window.addEventListener('sidex-providers-changed', providersChanged);
	void run();
	return { dispose() {
		disposed = true;
		window.clearTimeout(timer);
		window.clearTimeout(retryTimer);
		window.removeEventListener('focus', wake);
		window.removeEventListener('sidex-providers-changed', providersChanged);
	} };
}
