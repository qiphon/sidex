/*---------------------------------------------------------------------------------------------
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isWindows } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import type { IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import type { IConfig, IDebugAdapterExecutable } from '../common/debug.js';

interface PythonConfig extends IConfig {
	python?: string | string[];
	pythonPath?: string;
	debugAdapterPython?: string;
	cwd?: string;
}

// The web task service doesn't advertise shell execution. Only the desktop
// Python adapter has a native process and terminal bridge for this requirement.
export function isTauriPython(type: string, extension: IExtensionDescription): boolean {
	const id = extension.identifier.value.toLowerCase();
	if (!((type === 'python' && id === 'ms-python.python') || (type === 'debugpy' && id === 'ms-python.debugpy'))) {
		return false;
	}
	const desktop = globalThis as typeof globalThis & {
		__SIDEX_TAURI__?: boolean;
		__TAURI__?: { core?: { invoke?: unknown }; event?: { listen?: unknown } };
	};
	return desktop.__SIDEX_TAURI__ === true && typeof desktop.__TAURI__?.core?.invoke === 'function'
		&& typeof desktop.__TAURI__?.event?.listen === 'function';
}

export function pythonContribution<T extends { when?: string }>(contribution: T): T {
	if (contribution.when === '!virtualWorkspace && shellExecutionSupported') {
		return { ...contribution, when: '!virtualWorkspace' };
	}
	return contribution;
}

export function pythonConfiguration(config: PythonConfig, interpreter: string | undefined, folder: URI | undefined): PythonConfig {
	const result = { ...config };
	if (!result.python && !result.pythonPath && interpreter) {
		result.python = interpreter;
	}
	if (result.request === 'launch' && !result.cwd && folder?.scheme === 'file') {
		result.cwd = folder.fsPath;
	}
	return result;
}

export function pythonExecutable(config: PythonConfig, extensions: readonly IExtensionDescription[]): IDebugAdapterExecutable {
	const python = Array.isArray(config.python) ? config.python[0] : config.python;
	const command = config.debugAdapterPython || python || config.pythonPath || (isWindows ? 'python' : 'python3');
	const bundle = extensions.find(ext => ext.identifier.value.toLowerCase() === 'ms-python.debugpy'
		&& ext.extensionLocation.scheme === 'file');
	// Use the VSIX's bundled adapter even when the project venv has no debugpy.
	const args = bundle
		? [URI.joinPath(bundle.extensionLocation, 'bundled', 'libs', 'debugpy', 'adapter').fsPath]
		: ['-m', 'debugpy.adapter'];
	return { type: 'executable', command, args };
}
