import type { invoke } from '@tauri-apps/api/core';
import { URI } from './vs/base/common/uri.js';

export type CliLaunch = { path: string; isDirectory: boolean; line: number | null; column: number | null; add: boolean };
export type StartupRequest = CliLaunch | { newWindow: true } | null;

type Target = { kind: 'folder' | 'workspace'; uri: string };
type DesktopSession = { target?: Target; pending?: CliLaunch; newWindow?: boolean };

const key = 'sidex.lastWorkspace';

async function lastWorkspace(call: typeof invoke): Promise<Target | undefined> {
	try {
		const raw = await call<string | null>('storage_get', { key });
		if (!raw) {
			return undefined;
		}
		const saved = JSON.parse(raw);
		if ((saved?.kind !== 'folder' && saved?.kind !== 'workspace') || typeof saved.uri !== 'string') {
			return undefined;
		}
		const uri = URI.parse(saved.uri, true);
		if (uri.scheme !== 'file' || !uri.path.startsWith('/') || uri.fragment || uri.query) {
			return undefined;
		}
		const stat = await call<{ is_dir: boolean; is_file: boolean }>('stat', { path: uri.fsPath });
		if (saved.kind === 'folder' ? stat.is_dir : stat.is_file) {
			return { kind: saved.kind, uri: uri.toString() };
		}
	} catch {
		// Missing volumes, deleted folders and corrupt storage must not block startup.
	}
	return undefined;
}

/** Select the workspace before the workbench opens its workspace-scoped editor storage. */
export async function resolveDesktopSession(
	params: URLSearchParams,
	request: StartupRequest,
	call?: typeof invoke
): Promise<DesktopSession> {
	const launch = request && 'path' in request ? request : undefined;
	if (request && !launch) {
		return { newWindow: true };
	}

	const folder = params.get('folder');
	const workspace = params.get('workspace');
	let target: Target | undefined;
	let pending = launch;
	if (launch?.isDirectory && (!launch.add || (!folder && !workspace))) {
		target = { kind: 'folder', uri: URI.file(launch.path).toString() };
		pending = undefined; // the initial folder is handled by the workspace provider
	} else if (workspace) {
		target = { kind: 'workspace', uri: workspace };
	} else if (folder) {
		target = { kind: 'folder', uri: folder };
	} else if (call && !request && !params.has('folder') && !params.has('workspace')) {
		return { target: await lastWorkspace(call) };
	}

	if (call) {
		try {
			if (target && URI.parse(target.uri).scheme === 'file') {
				await call('storage_set', { key, value: JSON.stringify(target) });
			} else {
				await call('storage_delete', { key });
			}
		} catch {
			// Opening an explicit target must still work when storage is unavailable.
		}
	}
	return { target, pending };
}
