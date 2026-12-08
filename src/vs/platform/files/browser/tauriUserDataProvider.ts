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
import { TauriFileSystemProvider } from './tauriFileSystemProvider.js';

export class TauriUserDataProvider extends TauriFileSystemProvider {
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
	protected override async resolveFilePath(resource: URI): Promise<string> {
		const root = await this.resolveRoot();
		const file = URI.joinPath(root, extUri.normalizePath(resource).path);
		if (!extUri.isEqualOrParent(file, root)) {
			throw new Error('The user data path is outside the profile directory');
		}
		return file.fsPath;
	}

	protected override toWatchResource(path: string): URI | undefined {
		const file = URI.file(path);
		if (this._root && extUri.isEqualOrParent(file, this._root)) {
			const relative = extUri.relativePath(this._root, file);
			if (relative !== undefined) {
				return URI.from({ scheme: Schemas.vscodeUserData, path: `/${relative}` });
			}
		}
	}
}
