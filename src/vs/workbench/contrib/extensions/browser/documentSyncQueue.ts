export interface DocumentOpen { uri: string; languageId: string; version: number; text: string }
export interface DocumentEdit { range: { start: { line: number; character: number }; end: { line: number; character: number } }; text: string }
export interface DocumentBatch { uri: string; languageId: string; previousVersion: number; version: number; changes: DocumentEdit[] }
interface Transport { open(doc: DocumentOpen): Promise<unknown>; change(batch: DocumentBatch): Promise<unknown>; close(uri: string): Promise<unknown> }
interface Entry { version: number; closed: boolean; tail: Promise<unknown>; pending?: DocumentBatch; waiters: { resolve(): void; reject(error: unknown): void }[]; scheduled: boolean }

export class DocumentSyncQueue {
	private readonly entries = new Map<string, Entry>();
	constructor(private readonly transport: Transport) {}
	async open(doc: DocumentOpen): Promise<void> {
		const old = this.entries.get(doc.uri);
		if (old) { await this.close(doc.uri).catch(() => {}); }
		const entry: Entry = { version: doc.version, closed: false, tail: Promise.resolve(), waiters: [], scheduled: false };
		this.entries.set(doc.uri, entry);
		entry.tail = Promise.resolve().then(() => this.transport.open(doc));
		await entry.tail;
	}
	change(batch: DocumentBatch): Promise<void> {
		const entry = this.entries.get(batch.uri);
		if (!entry || entry.closed || entry.version !== batch.previousVersion || batch.version <= batch.previousVersion) { return Promise.reject(new Error('stale document version')); }
		entry.version = batch.version;
		entry.pending = entry.pending ? { ...entry.pending, version: batch.version, changes: [...entry.pending.changes, ...batch.changes] } : { ...batch, changes: [...batch.changes] };
		const result = new Promise<void>((resolve, reject) => entry.waiters.push({ resolve, reject }));
		if (!entry.scheduled) {
			entry.scheduled = true;
			queueMicrotask(() => { entry.scheduled = false; this.drain(entry); });
		}
		return result;
	}
	private drain(entry: Entry): void {
		if (!entry.pending) { return; }
		const pending = entry.pending; const waiters = entry.waiters;
		entry.pending = undefined; entry.waiters = [];
		entry.tail = entry.tail.then(() => this.transport.change(pending));
		entry.tail.then(() => waiters.forEach(w => w.resolve()), error => waiters.forEach(w => w.reject(error)));
	}
	async flush(uri: string): Promise<void> {
		const entry = this.entries.get(uri);
		if (!entry) { return; }
		this.drain(entry);
		await entry.tail;
	}
	async close(uri: string): Promise<void> {
		const entry = this.entries.get(uri);
		if (!entry || entry.closed) { return; }
		entry.closed = true;
		try { await this.flush(uri); } finally {
			try { await this.transport.close(uri); } finally { if (this.entries.get(uri) === entry) { this.entries.delete(uri); } }
		}
	}
}
