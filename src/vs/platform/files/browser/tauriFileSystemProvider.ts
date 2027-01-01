/*---------------------------------------------------------------------------------------------
 *  SideX — Tauri-backed file system provider.
 *  Handles `file` and `vscode-file` schemes by delegating all I/O to the
 *  Rust backend via `invoke()` from @tauri-apps/api/core.
 *--------------------------------------------------------------------------------------------*/

import { workspaceStartup } from './workspaceStartup.js';
import { runtimeErrors } from '../../../../runtime-errors.js';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { URI } from '../../../base/common/uri.js';
import { Emitter, Event } from '../../../base/common/event.js';
import { Disposable, IDisposable, toDisposable } from '../../../base/common/lifecycle.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { newWriteableStream, ReadableStreamEvents } from '../../../base/common/stream.js';
import { VSBuffer } from '../../../base/common/buffer.js';
import {
	FileChangeType,
	FileSystemProviderCapabilities,
	FileSystemProviderErrorCode,
	FileType,
	createFileSystemProviderError,
	IFileChange,
	IFileDeleteOptions,
	IFileOverwriteOptions,
	IFileWriteOptions,
	IStat,
	IWatchOptions,
	IFileSystemProviderWithFileReadWriteCapability,
	IFileSystemProviderWithFileReadStreamCapability,
	IFileReadStreamOptions,
	FilePermission
} from '../common/files.js';

interface TauriFileStat {
	size: number;
	is_dir: boolean;
	is_file: boolean;
	is_symlink: boolean;
	modified: number;
	created: number;
	readonly: boolean;
}

interface TauriDirEntry {
	name: string;
	is_dir: boolean;
	is_symlink: boolean;
}

interface TauriWatchEvent {
	path: string;
	kind: string;
	is_dir: boolean;
}

interface TauriWatchBatch {
	watch_id: number;
	events: TauriWatchEvent[];
}

export class TauriFileSystemProvider extends Disposable implements IFileSystemProviderWithFileReadWriteCapability, IFileSystemProviderWithFileReadStreamCapability {
	readonly capabilities: FileSystemProviderCapabilities =
		FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.FileReadStream | FileSystemProviderCapabilities.PathCaseSensitive;

	readonly onDidChangeCapabilities = Event.None;

	private readonly _onDidChangeFile = this._register(new Emitter<readonly IFileChange[]>());
	readonly onDidChangeFile = this._onDidChangeFile.event;

	private readonly _watches = new Set<IDisposable>();
	private readonly _activeWatches = new Set<number>();
	private _watchListener: Promise<UnlistenFn> | undefined;

	static toPath(resource: URI): string {
		if (resource.scheme === 'vscode-file') {
			return decodeURIComponent(resource.path);
		}
		return resource.fsPath;
	}

	/** Map all IPC operations to the provider's on-disk path. */
	protected resolveFilePath(resource: URI): string | Promise<string> {
		return TauriFileSystemProvider.toPath(resource);
	}

	protected async resolveWatchPaths(resource: URI): Promise<string[]> {
		return [await this.resolveFilePath(resource)];
	}

	protected toWatchResource(path: string): URI | undefined {
		return URI.file(path);
	}

	private static toError(err: unknown, resource: URI, code: FileSystemProviderErrorCode): Error {
		const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
		return createFileSystemProviderError(msg, code);
	}

	private static toFileChangeType(kind: string): FileChangeType | undefined {
		switch (kind) {
			case 'created':
				return FileChangeType.ADDED;
			case 'modified':
				return FileChangeType.UPDATED;
			case 'deleted':
				return FileChangeType.DELETED;
			case 'renamed_to':
				return FileChangeType.ADDED;
			case 'renamed_from':
				return FileChangeType.DELETED;
			default:
				return undefined;
		}
	}

	private _ensureWatchBatchListener(): Promise<UnlistenFn> {
		// Providers and the extension host share the window’s event channel.
		return this._watchListener ??= listen<TauriWatchBatch>(`watch-batch:${getCurrentWindow().label}`, event => {
			const batch = event.payload;
			if (!batch?.events?.length || !this._activeWatches.has(batch.watch_id)) {
				return;
			}
			const changes: IFileChange[] = [];
			for (const e of batch.events) {
				const type = TauriFileSystemProvider.toFileChangeType(e.kind);
				const resource = this.toWatchResource(e.path);
				if (type !== undefined && resource) {
					changes.push({ type, resource });
				}
			}
			if (changes.length > 0) {
				this._onDidChangeFile.fire(changes);
			}
		});
	}

	// Sorting the explorer by modification time requests all sibling stats in
	// one turn. Batch just that turn, without caching metadata across edits.
	private _pendingStats: { path: string; resolve: (stat: TauriFileStat) => void; reject: (error: unknown) => void }[] = [];

	private _requestStat(path: string): Promise<TauriFileStat> {
		return new Promise((resolve, reject) => {
			this._pendingStats.push({ path, resolve, reject });
			if (this._pendingStats.length === 1) {
				queueMicrotask(() => this._flushStats());
			}
		});
	}

	private async _flushStats(): Promise<void> {
		const pending = this._pendingStats;
		this._pendingStats = [];
		if (pending.length === 1) {
			const { path, resolve, reject } = pending[0];
			await invoke<TauriFileStat>('stat', { path }).then(resolve, reject);
			return;
		}
		for (let i = 0; i < pending.length; i += 128) {
			const batch = pending.slice(i, i + 128);
			try {
				const results = await invoke<({ Ok: TauriFileStat } | { Err: string })[]>('stat_many', {
					paths: batch.map(item => item.path)
				});
				if (results.length !== batch.length) {
					throw new Error('Incomplete file metadata batch');
				}
				results.forEach((result, index) => {
					if ('Ok' in result) {
						batch[index].resolve(result.Ok);
					} else {
						batch[index].reject(result.Err);
					}
				});
			} catch (error) {
				for (const item of batch) {
					item.reject(error);
				}
			}
		}
	}

	async stat(resource: URI): Promise<IStat> {
		const path = await this.resolveFilePath(resource);
		let raw: TauriFileStat;
		try {
			raw = await this._requestStat(path);
		} catch (err) {
			const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
			const isNotFound = /no such file|not found|ENOENT/i.test(msg);
			if (!isNotFound) {
				runtimeErrors.record('file.stat', err);
			}
			throw TauriFileSystemProvider.toError(err, resource, FileSystemProviderErrorCode.FileNotFound);
		}

		let type: FileType;
		if (raw.is_dir) {
			type = FileType.Directory;
		} else if (raw.is_symlink) {
			type = FileType.SymbolicLink;
		} else {
			type = FileType.File;
		}

		return {
			type,
			mtime: raw.modified * 1000,
			ctime: raw.created * 1000,
			size: raw.size,
			permissions: raw.readonly ? FilePermission.Readonly : undefined
		};
	}

	async readdir(resource: URI): Promise<[string, FileType][]> {
		const path = await this.resolveFilePath(resource);
		let entries: TauriDirEntry[];
		try {
			entries = await invoke<TauriDirEntry[]>('read_dir', { path, lightweight: true });
		} catch (err) {
			const msg = typeof err === 'string' ? err : err instanceof Error ? err.message : String(err);
			const isNotFound = /no such file|not found|ENOENT/i.test(msg);
			if (!isNotFound) {
				runtimeErrors.record('file.list', err);
			}
			throw TauriFileSystemProvider.toError(err, resource, FileSystemProviderErrorCode.FileNotFound);
		}

		return entries.map(e => {
			let ft: FileType;
			if (e.is_dir) {
				ft = FileType.Directory;
			} else if (e.is_symlink) {
				ft = FileType.SymbolicLink;
			} else {
				ft = FileType.File;
			}
			return [e.name, ft] as [string, FileType];
		});
	}

	async readFile(resource: URI): Promise<Uint8Array> {
		const path = await this.resolveFilePath(resource);
		let bytes: number[] | ArrayBuffer;
		try {
			bytes = await invoke<number[] | ArrayBuffer>('read_file_binary', { path });
		} catch (err) {
			runtimeErrors.record('file.read', err);
			throw TauriFileSystemProvider.toError(err, resource, FileSystemProviderErrorCode.FileNotFound);
		}
		return bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : Uint8Array.from(bytes);
	}

	readFileStream(resource: URI, options: IFileReadStreamOptions, token: CancellationToken): ReadableStreamEvents<Uint8Array> {
		const stream = newWriteableStream<Uint8Array>(chunks => VSBuffer.concat(chunks.map(chunk => VSBuffer.wrap(chunk))).buffer, { highWaterMark: 4 });
		void (async () => {
			let offset = options.position ?? 0;
			let remaining = options.length ?? Number.POSITIVE_INFINITY;
			let total = 0;
			try {
				const path = await this.resolveFilePath(resource);
				while (remaining > 0 && !token.isCancellationRequested) {
					const length = Math.min(1024 * 1024, remaining);
					const raw = await invoke<ArrayBuffer>('read_file_chunk', { path, offset, length });
					const chunk = new Uint8Array(raw);
					if (token.isCancellationRequested || !chunk.length) { break; }
					total += chunk.length;
					if (options.limits?.size !== undefined && total > options.limits.size) { throw new Error('File exceeds read limit'); }
					await stream.write(chunk);
					offset += chunk.length; remaining -= chunk.length;
					if (chunk.length < length) { break; }
				}
				stream.end();
			} catch (error) {
				if (!token.isCancellationRequested) { runtimeErrors.record('file.read', error); }
				stream.error(TauriFileSystemProvider.toError(error, resource, FileSystemProviderErrorCode.Unknown));
				stream.end();
			}
		})();
		return stream;
	}

	async writeFile(resource: URI, content: Uint8Array, _opts: IFileWriteOptions): Promise<void> {
		const path = await this.resolveFilePath(resource);
		try {
			await invoke('write_file_binary', content, { headers: { 'x-sidex-path': encodeURIComponent(path) } });
		} catch (err) {
			runtimeErrors.record('file.write', err);
			throw TauriFileSystemProvider.toError(err, resource, FileSystemProviderErrorCode.Unknown);
		}
	}

	async mkdir(resource: URI): Promise<void> {
		const path = await this.resolveFilePath(resource);
		try {
			await invoke('mkdir', { path, recursive: true });
		} catch (err) {
			runtimeErrors.record('file.mkdir', err);
			throw TauriFileSystemProvider.toError(err, resource, FileSystemProviderErrorCode.Unknown);
		}
	}

	async delete(resource: URI, opts: IFileDeleteOptions): Promise<void> {
		const path = await this.resolveFilePath(resource);
		try {
			await invoke('remove', { path, recursive: opts.recursive });
		} catch (err) {
			runtimeErrors.record('file.delete', err);
			throw TauriFileSystemProvider.toError(err, resource, FileSystemProviderErrorCode.FileNotFound);
		}
	}

	async rename(from: URI, to: URI, opts: IFileOverwriteOptions): Promise<void> {
		const [oldPath, newPath] = await Promise.all([this.resolveFilePath(from), this.resolveFilePath(to)]);

		if (!opts.overwrite) {
			let exists: boolean;
			try {
				exists = await invoke<boolean>('exists', { path: newPath });
			} catch {
				exists = false;
			}
			if (exists) {
				throw createFileSystemProviderError(
					`Unable to rename — target '${newPath}' already exists`,
					FileSystemProviderErrorCode.FileExists
				);
			}
		}

		try {
			await invoke('rename', { oldPath, newPath });
		} catch (err) {
			runtimeErrors.record('file.rename', err);
			throw TauriFileSystemProvider.toError(err, from, FileSystemProviderErrorCode.Unknown);
		}
	}

	watch(resource: URI, opts: IWatchOptions): IDisposable {
		if (this._store.isDisposed) {
			return Disposable.None;
		}
		let watchId: number | undefined;
		const registration = toDisposable(() => {
			this._watches.delete(registration);
			if (watchId !== undefined) {
				this._activeWatches.delete(watchId);
				void invoke('watch_stop', { id: watchId }).catch(() => {});
			}
			if (this._watches.size === 0) {
				const listener = this._watchListener;
				this._watchListener = undefined;
				void listener?.then(unlisten => unlisten()).catch(() => {});
			}
		});
		this._watches.add(registration);

		void Promise.all([this._ensureWatchBatchListener(), this.resolveWatchPaths(resource)]).then(async ([, paths]) => {
			if (!this._watches.has(registration)) {
				return;
			}
			const start = invoke<number>('watch_start', {
				paths,
				options: {
					recursive: opts.recursive,
					debounce_ms: 100,
					ignore_patterns: opts.excludes.length > 0 ? opts.excludes : undefined
				}
			});
			const id = await (opts.recursive ? workspaceStartup.track(start) : start);
			if (!this._watches.has(registration)) {
				await invoke('watch_stop', { id });
				return;
			}
			watchId = id;
			this._activeWatches.add(id);
		}).catch(() => registration.dispose());
		return registration;
	}

	override dispose(): void {
		for (const watch of this._watches) {
			watch.dispose();
		}
		super.dispose();
	}
}
