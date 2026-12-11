import { extUriBiasedIgnorePathCase } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';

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
			const revision = `${query.ref}:${prefix.replace(/\r?\n$/, '')}${name}`;
			return await run(directory.fsPath, ['cat-file', 'blob', revision]).catch(() => undefined) ?? null;
		}
		const parent = extUri.dirname(directory);
		if (extUri.isEqual(parent, directory)) { break; }
		directory = parent;
	}
	return null;
}
