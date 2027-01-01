/*---------------------------------------------------------------------------------------------
 *  SideX — Tauri-backed search provider.
 *  Delegates file search and text search to Rust via invoke().
 *--------------------------------------------------------------------------------------------*/

import { invoke } from '@tauri-apps/api/core';
import { startupSpan } from '../../../../../startup-log.js';
import { CancellationToken } from '../../../../base/common/cancellation.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import { basenameOrAuthority, dirname, relativePath } from '../../../../base/common/resources.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { ITelemetryService } from '../../../../platform/telemetry/common/telemetry.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { Schemas } from '../../../../base/common/network.js';
import { IEditorService } from '../../editor/common/editorService.js';
import { ICustomEditorLabelService } from '../../editor/common/customEditorLabelService.js';
import { IExtensionService } from '../../extensions/common/extensions.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import {
	IFileMatch,
	IFileQuery,
	IFolderQuery,
	ISearchComplete,
	ISearchProgressItem,
	ISearchQuery,
	ISearchResultProvider,
	ISearchService,
	ITextQuery,
	ITextSearchResult,
	resolvePatternsForProvider,
	QueryType,
	SearchProviderType,
	SearchRange
} from '../common/search.js';
import { SearchService } from '../common/searchService.js';
import { filterQuickOpenPaths, QuickOpenFile, QuickOpenFileCache, quickOpenPruneDirectories, rankQuickOpenFiles } from './quickOpenSearch.js';

interface RustFileMatch {
	path: string;
	name: string;
}

interface RustTextMatch {
	path: string;
	line_number: number;
	line_content: string;
	column: number;
	match_length: number;
	preview_column?: number;
	end_line_number?: number;
	end_column?: number;
	context?: { line_number: number; text: string }[];
}

function textSearchOptions(query: ITextQuery, folder: IFolderQuery, maxResults: number) {
	const exclude = new Set<string>();
	const siblings = new Map<string, string>();
	const groups = folder.excludePattern?.length ? folder.excludePattern : [{ pattern: {}, folder: undefined }];
	for (const group of groups) {
		const relative = group.folder && relativePath(folder.folder, group.folder)?.replace(/\\/g, '/');
		if (relative === '..' || relative?.startsWith('../')) { continue; }
		const expressions = { ...query.excludePattern, ...group.pattern };
		for (const [glob, enabled] of Object.entries(expressions)) {
			const pattern = relative && glob in group.pattern ? relative + '/' + glob : glob;
			if (enabled === true) { exclude.add(pattern); }
			else if (typeof enabled === 'object') { siblings.set(pattern, enabled.when); }
		}
	}
	return {
		max_results: maxResults,
		preview_chars: query.previewOptions?.charsPerLine,
		case_sensitive: query.contentPattern.isCaseSensitive ?? false,
		is_regex: query.contentPattern.isRegExp ?? false,
		whole_word: query.contentPattern.isWordMatch ?? false,
		word_separators: query.contentPattern.wordSeparators,
		is_multiline: query.contentPattern.isMultiline ?? false,
		context_lines: query.surroundingContext ?? 0,
		max_file_size: query.maxFileSize,
		include: resolvePatternsForProvider(query.includePattern, folder.includePattern),
		exclude: [...exclude],
		sibling_excludes: [...siblings].map(([pattern, when]) => ({ pattern, when })),
		ignore_glob_case: !!(folder.ignoreGlobCase || query.ignoreGlobCase),
		disregard_ignore_files: folder.disregardIgnoreFiles ?? false,
		disregard_global_ignore_files: folder.disregardGlobalIgnoreFiles ?? true,
		disregard_parent_ignore_files: folder.disregardParentIgnoreFiles ?? true,
		ignore_symlinks: folder.ignoreSymlinks ?? false
	};
}

class TauriSearchProvider extends Disposable implements ISearchResultProvider {
	private readonly quickOpenCache = new QuickOpenFileCache();

	constructor(
		private readonly logService: ILogService,
		fileService: IFileService,
		private readonly labelService: ILabelService,
		private readonly customEditorLabelService: ICustomEditorLabelService,
		private readonly uriIdentityService: IUriIdentityService
	) {
		super();
		this._register(fileService.onDidFilesChange(event => {
			if (event.gotAdded() || event.gotDeleted() || event.rawUpdated.some(uri => /(?:^|\/)(?:\.gitignore|\.ignore|exclude)$/.test(uri.path))) {
				this.quickOpenCache.clear();
			}
		}));
		this._register(customEditorLabelService.onDidChange(() => this.quickOpenCache.clear()));
		this._register(labelService.onDidChangeFormatters(() => this.quickOpenCache.clear()));
	}

	async getAIName(): Promise<string | undefined> {
		return undefined;
	}

	async textSearch(
		query: ITextQuery,
		onProgress?: (p: ISearchProgressItem) => void,
		token?: CancellationToken
	): Promise<ISearchComplete> {
		const results: IFileMatch[] = [];
		let remaining = query.maxResults ?? 500;
		for (const folder of query.folderQueries) {
			if (token?.isCancellationRequested) { break; }

			// Request one extra hit to distinguish an exact count from a truncated search.
			const matches = await invoke<RustTextMatch[]>('search_text', {
				root: folder.folder.fsPath,
				query: query.contentPattern.pattern,
				options: textSearchOptions(query, folder, remaining + 1)
			}).catch(error => { throw error instanceof Error ? error : new Error(String(error)); });
			if (token?.isCancellationRequested) { break; }

			const byFile = new Map<string, ITextSearchResult[]>();
			const limitHit = matches.length > remaining;
			for (const match of matches.slice(0, remaining)) {
				const entries = byFile.get(match.path) ?? [];
				const first = match.line_number - 1;
				const last = (match.end_line_number ?? match.line_number) - 1;
				const end = match.end_column ?? match.column + match.match_length;
				const preview = match.preview_column ?? match.column;
				const previewEnd = first === last ? preview + match.match_length : end;
				// The native editor search reports UTF-16 columns, just like Monaco.
				entries.push({
					previewText: match.line_content,
					rangeLocations: [{
						source: new SearchRange(first, match.column, last, end),
						preview: new SearchRange(0, preview, last - first, previewEnd)
					}]
				});
				for (const line of match.context ?? []) {
					entries.push({ lineNumber: line.line_number, text: line.text });
				}
				byFile.set(match.path, entries);
			}
			for (const [path, entries] of byFile) {
				const fileMatch: IFileMatch = { resource: URI.file(path), results: entries };
				onProgress?.(fileMatch);
				results.push(fileMatch);
			}
			if (limitHit) { return { results, limitHit: true, messages: [] }; }
			remaining -= matches.length;
		}
		return { results, limitHit: false, messages: [] };
	}

	async fileSearch(query: IFileQuery, token?: CancellationToken): Promise<ISearchComplete> {
		if (query._reason === 'openFileHandler') {
			return this.quickOpenSearch(query, token ?? CancellationToken.None);
		}
		const results: IFileMatch[] = [];
		let limitHit = false;

		for (const fq of query.folderQueries) {
			if (token?.isCancellationRequested) {
				break;
			}

			try {
				const matches = await invoke<RustFileMatch[]>('search_files', {
					root: fq.folder.fsPath,
					pattern: query.filePattern ?? '',
					options: {
						max_results: query.maxResults ?? 500,
						include: query.includePattern ? Object.keys(query.includePattern) : [],
						exclude: query.excludePattern ? Object.keys(query.excludePattern) : []
					}
				});

				for (const m of matches) {
					results.push({ resource: URI.file(m.path) });
				}

				if (matches.length >= (query.maxResults ?? 500)) {
					limitHit = true;
				}
			} catch (err) {
				this.logService.error('[SideX-Search] fileSearch failed:', err);
			}
		}

		return { results, limitHit, messages: [] };
	}

	private createQuickOpenFile(resource: URI): QuickOpenFile {
		const customLabel = this.customEditorLabelService.getName(resource);
		const label = customLabel || basenameOrAuthority(resource);
		const description = this.labelService.getUriLabel(customLabel ? resource : dirname(resource), { relative: true });
		return {
			resource,
			label,
			description,
			searchText: `${description ? description + '/' : ''}${label}`.toLowerCase().replace(/\\/g, '/')
		};
	}

	private async quickOpenSearch(query: IFileQuery, token: CancellationToken): Promise<ISearchComplete> {
		const trace = startupSpan('quick-open-query');
		const empty = { results: [], limitHit: false, messages: [] };
		try {
			if (token.isCancellationRequested) { trace.failed(); return empty; }
			const session = query.cacheKey ?? 'quick-open';
			const folders = await Promise.allSettled(query.folderQueries.map(folder => {
				const key = JSON.stringify([folder, query.includePattern, query.excludePattern, query.ignoreGlobCase]);
				return this.quickOpenCache.get(session, key, async () => {
					const files = await invoke<string[]>('quick_open_file_candidates', {
						root: folder.folder.fsPath,
						options: {
							disregard_ignore_files: folder.disregardIgnoreFiles ?? false,
							disregard_global_ignore_files: folder.disregardGlobalIgnoreFiles ?? true,
							disregard_parent_ignore_files: folder.disregardParentIgnoreFiles ?? true,
							ignore_symlinks: folder.ignoreSymlinks ?? false,
							prune_directories: quickOpenPruneDirectories(folder, query)
						}
					});
					const resources = filterQuickOpenPaths(files.map(path => URI.file(path)), folder, query);
					const candidates: QuickOpenFile[] = [];
					for (let i = 0; i < resources.length; i++) {
						if (i > 0 && i % 2048 === 0) { await new Promise<void>(resolve => setTimeout(resolve, 0)); }
						candidates.push(this.createQuickOpenFile(resources[i]));
					}
					return candidates;
				});
			}));
			if (token.isCancellationRequested) { trace.failed(); return empty; }
			const successful = folders.filter(result => result.status === 'fulfilled');
			if (successful.length !== folders.length) {
				this.logService.warn(`[SideX-QuickOpen] candidate discovery failed roots=${folders.length - successful.length}`);
				if (!successful.length) { trace.failed(); return empty; }
			}
			// VS Code uses maxResults=0 to pre-warm the cache when opening the picker.
			if (query.maxResults === 0) { trace.ready(); return empty; }
			const candidates = successful.flatMap(result => result.value);
			for (const resource of query.extraFileResources ?? []) {
				if (resource.scheme === Schemas.file) { candidates.push(this.createQuickOpenFile(resource)); }
			}
			const rankTrace = startupSpan('quick-open-rank');
			try {
				const { results, limitHit } = await rankQuickOpenFiles(candidates, query.filePattern ?? '', query.maxResults ?? 512, token, uri => this.uriIdentityService.extUri.getComparisonKey(uri));
				if (token.isCancellationRequested) { rankTrace.failed(); trace.failed(); return empty; }
				rankTrace.ready();
				trace.ready();
				this.logService.info(`[SideX-QuickOpen] candidates=${candidates.length} results=${results.length} limitHit=${limitHit}`);
				return { results: results.map(result => ({ resource: result.resource })), limitHit, messages: [] };
			} catch (error) { rankTrace.failed(); throw error; }
		} catch (error) {
			trace.failed();
			throw error;
		}
	}

	async clearCache(cacheKey: string): Promise<void> {
		this.quickOpenCache.clear(cacheKey);
	}
}

export class TauriSearchService extends SearchService {
	constructor(
		@IModelService modelService: IModelService,
		@IEditorService editorService: IEditorService,
		@ITelemetryService telemetryService: ITelemetryService,
		@ILogService logService: ILogService,
		@IExtensionService extensionService: IExtensionService,
		@IFileService fileService: IFileService,
		@IUriIdentityService uriIdentityService: IUriIdentityService,
		@ILabelService labelService: ILabelService,
		@ICustomEditorLabelService customEditorLabelService: ICustomEditorLabelService
	) {
		super(modelService, editorService, telemetryService, logService, extensionService, fileService, uriIdentityService);

		const provider = this._register(new TauriSearchProvider(logService, fileService, labelService, customEditorLabelService, uriIdentityService));
		this._register(this.registerSearchResultProvider(Schemas.file, SearchProviderType.file, provider));
		this._register(this.registerSearchResultProvider(Schemas.file, SearchProviderType.text, provider));
	}

	protected override searchRequiresExtensionActivation(query: ISearchQuery, schemes: ReadonlySet<string>): boolean {
		const desktop = (globalThis as typeof globalThis & { __SIDEX_TAURI__?: boolean }).__SIDEX_TAURI__ === true;
		return !(desktop && schemes.size === 1 && schemes.has(Schemas.file) && (query.type === QueryType.File || query.type === QueryType.Text));
	}
}

registerSingleton(ISearchService, TauriSearchService, InstantiationType.Delayed);
