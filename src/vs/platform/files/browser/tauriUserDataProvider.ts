/*---------------------------------------------------------------------------------------------
 *  SideX — Tauri-backed provider for the `vscode-userdata:` scheme.
 *  Maps user-data URIs (e.g. `vscode-userdata:/User/settings.json`) to real
 *  paths under the OS app-data directory, so user settings, installed
 *  extensions, themes, keybindings, etc. persist across sessions.
 *--------------------------------------------------------------------------------------------*/

import { invoke } from '@tauri-apps/api/core';
import { Schemas } from '../../../base/common/network.js';
import { extUri } from '../../../base/common/resources.js';
import { URI } from '../../../base/common/uri.js';
import { IFileWriteOptions } from '../common/files.js';
import { TauriFileSystemProvider } from './tauriFileSystemProvider.js';

const defaultSettingsPath = '/User/settings.json';

export class TauriUserDataProvider extends TauriFileSystemProvider {
	// Older hosts keep the default settings under the user-data root. New
	// hosts share the exact file used by native settings and backups.
	private settingsFile: URI | undefined;
	readonly settingsLocation = invoke<{ path: string; previousPath?: string } | null>('get_user_settings_path')
		.then(location => {
			if (location?.path) {
				this.settingsFile = URI.file(location.path);
			}
			return location;
		}, () => undefined);

	private _root: URI | undefined;
	private _rootPromise: Promise<URI> | undefined;

	/**
	 * Resolve the on-disk root for user-data, caching the result.
	 */
	private resolveRoot(): Promise<URI> {
		if (this._root) {
			return Promise.resolve(this._root);
		}
		return this._rootPromise ??= invoke<string>('get_user_data_dir')
			.then(dir => (this._root = URI.file(dir)))
			.finally(() => { this._rootPromise = undefined; });
	}

	/**
	 * Map a `vscode-userdata:` URI to the equivalent `file://` URI under
	 * the app-data directory. All I/O then flows through the parent class.
	 */
	override async resolveFilePath(resource: URI): Promise<string> {
		const path = extUri.normalizePath(resource).path;
		if (path === defaultSettingsPath) {
			await this.settingsLocation;
			if (this.settingsFile) {
				return this.settingsFile.fsPath;
			}
		}
		const root = await this.resolveRoot();
		const file = URI.joinPath(root, path);
		if (!extUri.isEqualOrParent(file, root)) {
			throw new Error('The user data path is outside the profile directory');
		}
		return file.fsPath;
	}

	override async writeFile(resource: URI, content: Uint8Array, options: IFileWriteOptions): Promise<void> {
		await super.writeFile(resource, content, options);
		if (extUri.normalizePath(resource).path === defaultSettingsPath) {
			// Invalid JSONC must still be saveable. Retain the last valid native
			// snapshot until the next successful refresh.
			await invoke<void>('settings_refresh_user').catch(() => undefined);
		}
	}

	protected override async resolveWatchPaths(resource: URI): Promise<string[]> {
		const paths = await super.resolveWatchPaths(resource);
		// Watching the file alone loses events after an atomic replacement.
		if (resource.path === '/User') {
			await this.settingsLocation;
			if (this.settingsFile) {
				const parent = extUri.dirname(this.settingsFile).fsPath;
				if (!paths.includes(parent)) {
					paths.push(parent);
				}
			}
		}
		return paths;
	}

	protected override toWatchResource(path: string): URI | undefined {
		const file = URI.file(path);
		if (this.settingsFile && extUri.isEqual(this.settingsFile, file)) {
			return URI.from({ scheme: Schemas.vscodeUserData, path: defaultSettingsPath });
		}
		if (this._root && extUri.isEqualOrParent(file, this._root)) {
			const relative = extUri.relativePath(this._root, file);
			if (relative !== undefined && !(this.settingsFile && '/' + relative === defaultSettingsPath)) {
				return URI.from({ scheme: Schemas.vscodeUserData, path: `/${relative}` });
			}
		}
	}
}
