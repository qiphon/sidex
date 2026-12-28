import { extUriBiasedIgnorePathCase } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import type { ISCMHistoryItemChange } from '../common/history.js';

export const GIT_ORIGINAL_SCHEME = 'git-original';

/** Read unquoted paths from diff-tree, including both paths for renames and copies. */
export async function readGitHistoryChanges(
	root: URI,
	commit: string,
	parent: string | undefined,
	run: (args: string[]) => Promise<string>,
): Promise<ISCMHistoryItemChange[]> {
	const revisions = parent ? [parent, commit] : ['--root', commit];
	const output = await run(['diff-tree', '--no-commit-id', '-r', '-M', '--name-status', '-z', ...revisions]);
	const fields = output.split('\0');
	const changes: ISCMHistoryItemChange[] = [];
	for (let i = 0; i < fields.length - 1;) {
		const status = fields[i++];
		const original = fields[i++];
		// Unlike status --porcelain=v2, diff-tree lists the source first.
		const path = status.startsWith('R') || status.startsWith('C') ? fields[i++] : original;
		if (!original || !path) {
			break;
		}
		changes.push({
			uri: URI.joinPath(root, path),
			originalUri: status === 'A' ? undefined : URI.from({ scheme: GIT_ORIGINAL_SCHEME, path: `/${original}`, query: parent ?? `${commit}~1` }),
			modifiedUri: status === 'D' ? undefined : URI.from({ scheme: GIT_ORIGINAL_SCHEME, path: `/${path}`, query: commit })
		});
	}
	return changes;
}

// Some history providers pass through the quoted path from git show --name-status.
// Only decode high bytes. An escape must never introduce a separator or a dot.
function unquoteGitUtf8Path(name: string): string | undefined {
	if (!name.includes('\\') || !/^"(?:[^"\\]|\\[23][0-7]{2})+"$/.test(name)) {
		return undefined;
	}
	try {
		return name.slice(1, -1).replace(/(?:\\[23][0-7]{2})+/g, bytes =>
			decodeURIComponent(bytes.replace(/\\([23][0-7]{2})/g, (_, octal) => '%' + parseInt(octal, 8).toString(16))));
	} catch {
		return undefined;
	}
}

/** Resolve the Git extension's `git:` document format for commit comparisons. */
export async function readGitRevision(
	resource: URI,
	roots: readonly URI[],
	run: (directory: string, args: string[]) => Promise<string | undefined>,
): Promise<string | null> {
	let query: { path?: unknown; ref?: unknown } | null;
	try {
		query = JSON.parse(resource.query);
	} catch {
		return null;
	}
	if (resource.scheme !== 'git' || typeof query?.path !== 'string' || typeof query.ref !== 'string' ||
		!query.ref || query.ref.startsWith('-') || /[:\s\x00-\x1f\x7f]/.test(query.ref)) {
		return null;
	}
	const extUri = extUriBiasedIgnorePathCase;
	const file = extUri.normalizePath(URI.file(query.path));
	const resourceFile = extUri.normalizePath(resource.with({ scheme: 'file', query: '', fragment: '' }));
	if (!extUri.isEqual(file, resourceFile)) {
		return null;
	}
	for (let directory = extUri.dirname(file); roots.some(root => extUri.isEqualOrParent(directory, root));) {
		const prefix = await run(directory.fsPath, ['rev-parse', '--show-prefix']).catch(() => undefined);
		if (prefix !== undefined) {
			const name = extUri.relativePath(directory, file);
			if (name === undefined) { return null; }
			const revision = `${query.ref}:${prefix.replace(/\r?\n$/, '')}`;
			const read = (path: string) => run(directory.fsPath, ['cat-file', 'blob', revision + path]).catch(() => undefined);
			const content = await read(name);
			if (content !== undefined) { return content; }
			const unquoted = unquoteGitUtf8Path(name);
			return unquoted === undefined ? null : (await read(unquoted) ?? null);
		}
		const parent = extUri.dirname(directory);
		if (extUri.isEqual(parent, directory)) { break; }
		directory = parent;
	}
	return null;
}
