import { topAsync } from '../../../../base/common/arrays.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { compareItemsByFuzzyScore, FuzzyScorerCache, IItemAccessor, prepareQuery, scoreItemFuzzy } from '../../../../base/common/fuzzyScorer.js';
import { basename, dirname, relativePath } from '../../../../base/common/resources.js';
import { isAbsolute } from '../../../../base/common/path.js';
import { URI } from '../../../../base/common/uri.js';
import { IFileQuery, IFolderQuery, QueryGlobTester, QueryType, resolvePatternsForProvider } from '../common/search.js';

export interface QuickOpenFile {
	resource: URI;
	label: string;
	description?: string;
	/** Precomputed cheap matching target; never used for score calculation. */
	searchText?: string;
}

const accessor: IItemAccessor<QuickOpenFile> = {
	getItemLabel: file => file.label,
	getItemDescription: file => file.description,
	getItemPath: file => file.resource.fsPath
};

/** Same scorer and comparator as AnythingQuickAccess; only limit after scoring. */
export async function rankQuickOpenFiles(files: readonly QuickOpenFile[], pattern: string, maxResults: number, token: CancellationToken = CancellationToken.None, identity: (uri: URI) => string = uri => uri.toString()): Promise<{results: QuickOpenFile[]; limitHit: boolean}> {
	const query = prepareQuery(pattern);
	if (!query.normalized || maxResults <= 0 || token.isCancellationRequested) { return { results: [], limitHit: false }; }
	const cache: FuzzyScorerCache = Object.create(null);
	const matches: QuickOpenFile[] = [];
	const seen = new Set<string>();
	const terms = (query.values && query.values.length > 1 ? query.values : [query]).map(piece => piece.normalizedLowercase.replace(/\\/g, '/'));
	const asPath = isAbsolute(query.pathNormalized) ? query.pathNormalized.toLowerCase().replace(/\\/g, '/') : undefined;
	const containsInOrder = (target: string, term: string): boolean => {
		let position = 0;
		for (let i = 0; i < term.length; i++) {
			position = target.indexOf(term[i], position);
			if (position < 0) { return false; }
			position++;
		}
		return true;
	};
	for (let index = 0; index < files.length; index++) {
		if (index > 0 && index % 2048 === 0) { await new Promise<void>(resolve => setTimeout(resolve, 0)); }
		if (token.isCancellationRequested) { return { results: [], limitHit: false }; }
		const file = files[index];
		// Cheap necessary-condition check avoids constructing a dynamic scoring
		// matrix for files that cannot match. Full paths remain eligible for identity matches.
		const target = file.searchText ?? `${file.description ? file.description + '/' : ''}${file.label}`.toLowerCase().replace(/\\/g, '/');
		if (!terms.every(term => containsInOrder(target, term)) && (!asPath || asPath !== file.resource.fsPath.toLowerCase().replace(/\\/g, '/'))) { continue; }
		const key = identity(file.resource);
		if (seen.has(key)) { continue; }
		seen.add(key);
		if (scoreItemFuzzy(file, query, true, accessor, cache).score) {
			matches.push(file);
		}
	}
	try {
		const results = await topAsync(matches, (a, b) => compareItemsByFuzzyScore(a, b, query, true, accessor, cache), maxResults, 2048, token);
		return token.isCancellationRequested ? { results: [], limitHit: false } : { results, limitHit: matches.length > maxResults };
	} catch (error) {
		if (token.isCancellationRequested) { return { results: [], limitHit: false }; }
		throw error;
	}
}

type GlobQuery = Pick<IFileQuery, 'includePattern' | 'excludePattern' | 'ignoreGlobCase'>;

/** Prune only unconditional, literal directory names; the workbench handles all other globs. */
export function quickOpenPruneDirectories(folder: IFolderQuery, query: GlobQuery): string[] {
	if (query.ignoreGlobCase || folder.ignoreGlobCase || folder.excludePattern?.some(p => p.folder)) { return []; }
	const groups = folder.excludePattern?.length ? folder.excludePattern.map(p => p.pattern) : [undefined];
	const patterns = groups.flatMap(group => resolvePatternsForProvider(query.excludePattern, group));
	return [...new Set(patterns.flatMap(pattern => {
		const name = /^\*\*\/([\w.-]+)(?:\/\*\*)?$/.exec(pattern)?.[1];
		return name ? [name] : [];
	}))];
}

/** Use the existing VS Code glob semantics, including false overrides and sibling clauses. */
export function filterQuickOpenPaths(paths: readonly URI[], folder: IFolderQuery, query: GlobQuery): URI[] {
	const tester = new QueryGlobTester({ type: QueryType.File, folderQueries: [folder], ...query }, folder);
	const siblings = new Map<string, Set<string>>();
	if (tester.hasSiblingExcludeClauses()) {
		for (const path of paths) {
			const parent = dirname(path).toString();
			let names = siblings.get(parent);
			if (!names) { names = new Set(); siblings.set(parent, names); }
			names.add(basename(path));
		}
	}
	const excludedDirectories = new Map<string, boolean>();
	const directoryExcluded = (path: string): boolean => {
		if (!path) { return false; }
		const cached = excludedDirectories.get(path);
		if (cached !== undefined) { return cached; }
		const split = path.lastIndexOf('/');
		const excluded = tester.matchesExcludesSync(path, path.slice(split + 1)) || directoryExcluded(split < 0 ? '' : path.slice(0, split));
		excludedDirectories.set(path, excluded);
		return excluded;
	};
	return paths.filter(resource => {
		const path = relativePath(folder.folder, resource)?.replace(/\\/g, '/');
		if (!path || path === '..' || path.startsWith('../')) { return false; }
		const split = path.lastIndexOf('/');
		if (split >= 0 && directoryExcluded(path.slice(0, split))) { return false; }
		const names = siblings.get(dirname(resource).toString());
		return tester.includedInQuerySync(path, basename(resource), name => names?.has(name) ?? false);
	});
}

/** Bounded per-picker candidate snapshots; share a scan across simultaneous keystrokes. */
export class QuickOpenFileCache {
	private readonly entries = new Map<string, { promise: Promise<QuickOpenFile[]>; added: number; session: string }>();
	get(session: string, rootKey: string, load: () => Promise<QuickOpenFile[]>): Promise<QuickOpenFile[]> {
		const key = JSON.stringify([session, rootKey]);
		const old = this.entries.get(key);
		if (old && Date.now() - old.added < 60_000) { return old.promise; }
		this.entries.delete(key);
		while (this.entries.size >= 8) { this.entries.delete(this.entries.keys().next().value!); }
		const promise = Promise.resolve().then(load);
		this.entries.set(key, { promise, added: Date.now(), session });
		void promise.catch(() => { if (this.entries.get(key)?.promise === promise) { this.entries.delete(key); } });
		return promise;
	}
	clear(session?: string): void {
		if (session === undefined) { this.entries.clear(); return; }
		for (const [key, entry] of this.entries) { if (entry.session === session) { this.entries.delete(key); } }
	}
}
