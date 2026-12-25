/*---------------------------------------------------------------------------------------------
 *  SideX — Tauri-backed file system provider.
 *  Handles `file` and `vscode-file` schemes by delegating all I/O to the
 *  Rust backend via `invoke()` from @tauri-apps/api/core.
 *--------------------------------------------------------------------------------------------*/

import { runtimeErrors } from '../../../../runtime-errors.js';
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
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
	path: string;
	is_dir: boolean;
	is_file: boolean;
	is_symlink: boolean;
	size: number;
	modified: number;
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

	private readonly _activeWatches = new Map<number, IDisposable>();
	private _watchBatchUnlisten: UnlistenFn | undefined;
	private _watchListenerRefCount = 0;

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

	private async _ensureWatchBatchListener(): Promise<void> {
		if (this._watchBatchUnlisten) {
			return;
		}
		this._watchBatchUnlisten = await listen<TauriWatchBatch>('watch-batch', event => {
			const batch = event.payload;
			if (!batch?.events?.length) {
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

	async stat(resource: URI): Promise<IStat> {
		const path = await this.resolveFilePath(resource);
		let raw: TauriFileStat;
		try {
			raw = await invoke<TauriFileStat>('stat', { path });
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
			entries = await invoke<TauriDirEntry[]>('read_dir', { path });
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
		let watchId: number | undefined;
		let disposed = false;

		this._watchListenerRefCount++;
		this._ensureWatchBatchListener().catch(() => {});

		Promise.resolve(this.resolveFilePath(resource)).then(path => disposed ? undefined : invoke<number>('watch_start', {
			paths: [path],
			options: {
				recursive: opts.recursive,
				debounce_ms: 100,
				ignore_patterns: opts.excludes.length > 0 ? opts.excludes : undefined
			}
		})).then(
			id => {
				if (id === undefined) {
					return;
				}
				if (disposed) {
					invoke('watch_stop', { id }).catch(() => {});
					return;
				}
				watchId = id;
			},
			() => {}
		);

		return toDisposable(() => {
			disposed = true;
			this._watchListenerRefCount--;
			if (watchId !== undefined) {
				invoke('watch_stop', { id: watchId }).catch(() => {});
			}
			if (this._watchListenerRefCount <= 0 && this._watchBatchUnlisten) {
				this._watchBatchUnlisten();
				this._watchBatchUnlisten = undefined;
				this._watchListenerRefCount = 0;
			}
		});
	}
}
