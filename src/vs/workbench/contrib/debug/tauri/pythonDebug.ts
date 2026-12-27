/*---------------------------------------------------------------------------------------------
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { isAbsolute } from '../../../../base/common/path.js';
import { isWindows } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import type { IExtensionDescription } from '../../../../platform/extensions/common/extensions.js';
import type { IFileService } from '../../../../platform/files/common/files.js';
import type { IWorkspaceFolder } from '../../../../platform/workspace/common/workspace.js';
import type { IConfigurationResolverService } from '../../../services/configurationResolver/common/configurationResolver.js';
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

async function interpreterFromPath(value: string, folder: URI | undefined, files: IFileService): Promise<string> {
	let resource: URI;
	if (isAbsolute(value)) {
		resource = URI.file(value);
	} else if (folder?.scheme === 'file' && (value.startsWith('.') || /[\\/]/.test(value))) {
		resource = URI.joinPath(folder, value);
	} else {
		// Leave bare interpreter commands such as python3 to PATH lookup.
		return value;
	}

	const stat = await files.stat(resource).catch(() => undefined);
	if (!stat?.isDirectory) {
		return stat?.isFile ? resource.fsPath : value;
	}
	return isWindows
		? URI.joinPath(resource, 'Scripts', 'python.exe').fsPath
		: URI.joinPath(resource, 'bin', 'python').fsPath;
}

export async function pythonConfiguration(
	config: PythonConfig,
	interpreter: string | undefined,
	folder: IWorkspaceFolder | undefined,
	resolver: IConfigurationResolverService,
	files: IFileService,
	commands: ICommandService
): Promise<PythonConfig> {
	const result = { ...config };
	if (!result.python && !result.pythonPath && CommandsRegistry.getCommand('python.interpreterPath')) {
		// The extension tracks the selected interpreter separately from defaultInterpreterPath.
		const selected = await commands.executeCommand<unknown>('python.interpreterPath', {
			workspaceFolder: folder?.uri.fsPath, type: config.type
		}).catch(() => undefined);
		// The command quotes paths for shell use. The native adapter needs the raw executable.
		const executable = typeof selected === 'string' ? selected.replace(/^"(.+)"$/, '$1') : '';
		if (isAbsolute(executable)) {
			result.python = executable;
		}
	}
	if (!result.python && !result.pythonPath && interpreter) {
		// defaultInterpreterPath can name a virtual environment directory. Resolve
		// it before starting the adapter so the debuggee uses the same interpreter.
		result.python = await interpreterFromPath(await resolver.resolveAsync(folder, interpreter), folder?.uri, files);
	}
	if (result.request === 'launch' && !result.cwd && folder?.uri.scheme === 'file') {
		result.cwd = folder.uri.fsPath;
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
