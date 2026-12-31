/*---------------------------------------------------------------------------------------------
 *  Tauri Git SCM Provider for SideX
 *  Registers a native Git source control provider using Tauri's invoke() API
 *  instead of the VS Code extension host protocol.
 *--------------------------------------------------------------------------------------------*/

import { Disposable, DisposableStore } from '../../../../base/common/lifecycle.js';
import { IntervalTimer, RunOnceScheduler, timeout } from '../../../../base/common/async.js';
import type { IDisposable } from '../../../../base/common/lifecycle.js';
import { Emitter } from '../../../../base/common/event.js';
import { autorun, observableValue } from '../../../../base/common/observable.js';
import type { IObservable } from '../../../../base/common/observable.js';
import { URI } from '../../../../base/common/uri.js';
import { ResourceTree } from '../../../../base/common/resourceTree.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { basename, isEqualOrParent, relativePath } from '../../../../base/common/resources.js';
import { Schemas } from '../../../../base/common/network.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import type { IWorkbenchContribution } from '../../../common/contributions.js';
import {
	ISCMService,
	ISCMProvider,
	ISCMResource,
	ISCMResourceGroup,
	ISCMResourceDecorations,
	ISCMActionButtonDescriptor,
	VIEWLET_ID,
	VIEW_PANE_ID
} from '../common/scm.js';
import type {
	ISCMHistoryProvider,
	ISCMHistoryOptions,
	ISCMHistoryItem,
	ISCMHistoryItemChange,
	ISCMHistoryItemRef,
	ISCMHistoryItemRefsChangeEvent
} from '../common/history.js';
import type { CancellationToken } from '../../../../base/common/cancellation.js';
import type { ISCMArtifactProvider } from '../common/artifact.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { workspaceStartup } from '../../../../platform/files/browser/workspaceStartup.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IInstantiationService, ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { checkoutRef, GitCheckoutRef, listCheckoutRefs, validateCheckoutArgument } from '../common/gitCheckout.js';
import { readGitBranchStatus } from './gitBranchStatus.js';
import { GitLineHistoryController } from './gitLineHistoryController.js';
import { GitMergeController } from './gitMergeController.js';
import { scanConflicts } from './gitMergeConflicts.js';
import { getFileNamesMessage, IDialogService, IPromptButton } from '../../../../platform/dialogs/common/dialogs.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { MenuId, MenuRegistry } from '../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { ITextModelService, ITextModelContentProvider } from '../../../../editor/common/services/resolverService.js';
import { FileOperation, IFileService } from '../../../../platform/files/common/files.js';
import { IQuickInputService, IQuickPickItem, QuickPickInput } from '../../../../platform/quickinput/common/quickInput.js';
import { FileSystemProviderCapabilities, FileType, FilePermission } from '../../../../platform/files/common/files.js';
import type {
	IFileSystemProvider,
	IStat,
	IFileDeleteOptions,
	IFileOverwriteOptions,
	IFileWriteOptions,
	IWatchOptions,
	IFileChange
} from '../../../../platform/files/common/files.js';
import type { ITextModel } from '../../../../editor/common/model.js';
import type { Command } from '../../../../editor/common/languages.js';
import type { Event } from '../../../../base/common/event.js';
import {
	IDecorationsService,
	IDecorationsProvider,
	IDecorationData
} from '../../../services/decorations/common/decorations.js';
import { registerColor } from '../../../../platform/theme/common/colorRegistry.js';
import { historyItemRefColor, historyItemRemoteRefColor } from './scmHistory.js';
import { GIT_ORIGINAL_SCHEME, readGitHistoryChanges, readGitRevision } from './gitRevisionContent.js';

// ─── Tauri invoke() bridge ──────────────────────────────────────────────────

interface TauriGitChange {
	path: string;
	status: string;
	staged: boolean;
	head_oid?: string;
	index_oid?: string;
}

interface TauriGitStatus {
	branch: string;
	changes: TauriGitChange[];
	merge_in_progress: boolean;
}

interface TauriGitLogEntry {
	hash: string;
	message: string;
	author: string;
	email?: string;
	date: string;
	parent_hashes?: string[];
	files_changed?: number;
	insertions?: number;
	deletions?: number;
}

let _invoke: ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | undefined;

async function getTauriInvoke(): Promise<typeof _invoke> {
	if (_invoke) {
		return _invoke;
	}
	try {
		const mod = await import('@tauri-apps/api/core');
		_invoke = mod.invoke;
		return _invoke;
	} catch {
		return undefined;
	}
}

async function invokeGit<T>(cmd: string, args?: Record<string, unknown>): Promise<T | undefined> {
	const invoke = await getTauriInvoke();
	if (!invoke) {
		return undefined;
	}
	return invoke(cmd, args) as Promise<T>;
}

// ─── Git Graph File System Provider ─────────────────────────────────────────

const GIT_GRAPH_SCHEME = 'git-graph';

interface GitGraphQueryParams {
	filePath: string;
	commit: string;
	repo: string;
	exists: boolean;
}

class TauriGitGraphFileProvider implements IFileSystemProvider {
	readonly capabilities = FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.Readonly;

	private readonly _onDidChangeCapabilities = new Emitter<void>();
	readonly onDidChangeCapabilities: Event<void> = this._onDidChangeCapabilities.event;

	private readonly _onDidChangeFile = new Emitter<readonly IFileChange[]>();
	readonly onDidChangeFile: Event<readonly IFileChange[]> = this._onDidChangeFile.event;

	constructor(private readonly _workspaceRoot: string) {}

	watch(_resource: URI, _opts: IWatchOptions): IDisposable {
		return Disposable.None;
	}

	async stat(resource: URI): Promise<IStat> {
		console.log('[TauriGitGraph] stat called for:', resource.toString());
		console.log('[TauriGitGraph] stat resource details:', {
			scheme: resource.scheme,
			path: resource.path,
			query: resource.query,
			authority: resource.authority
		});
		return { type: FileType.File, ctime: 0, mtime: 0, size: 0, permissions: FilePermission.Readonly };
	}

	async mkdir(_resource: URI): Promise<void> {
		throw new Error('git-graph is read-only');
	}

	async readdir(_resource: URI): Promise<[string, FileType][]> {
		return [];
	}

	async delete(_resource: URI, _opts: IFileDeleteOptions): Promise<void> {
		throw new Error('git-graph is read-only');
	}

	async rename(_from: URI, _to: URI, _opts: IFileOverwriteOptions): Promise<void> {
		throw new Error('git-graph is read-only');
	}

	async readFile(resource: URI): Promise<Uint8Array> {
		console.log('[TauriGitGraph] Reading file from URI:', resource.toString());
		console.log('[TauriGitGraph] URI details:', {
			scheme: resource.scheme,
			path: resource.path,
			query: resource.query,
			authority: resource.authority
		});
		
		const invoke = await getTauriInvoke();
		if (!invoke) {
			console.log('[TauriGitGraph] No invoke available');
			return new Uint8Array();
		}

		// Decode base64 query parameter
		const queryParams = decodeGitGraphQuery(resource);
		if (!queryParams) {
			console.log('[TauriGitGraph] Failed to decode query params');
			return new Uint8Array();
		}
		console.log('[TauriGitGraph] Decoded query params:', queryParams);

		const repoPath = queryParams.repo || this._workspaceRoot;
		const commit = queryParams.commit;
		const filePath = queryParams.filePath;

		// Remove ^ suffix from commit (e.g., "03a0a0f^" -> "03a0a0f^")
		const revFile = `${commit}:${filePath}`;
		try {
			const output = (await invoke('git_run', {
				path: repoPath,
				args: ['show', revFile]
			})) as string;
			return new TextEncoder().encode(output);
		} catch {
			try {
				const bytes = (await invoke('git_show', { path: repoPath, file: filePath })) as number[];
				return new Uint8Array(bytes);
			} catch {
				return new Uint8Array();
			}
		}
	}

	async writeFile(_resource: URI, _content: Uint8Array, _opts: IFileWriteOptions): Promise<void> {
		throw new Error('git-graph is read-only');
	}
}

function decodeGitGraphQuery(resource: URI): GitGraphQueryParams | null {
	console.log('[TauriGitGraph] decodeGitGraphQuery called with:', resource.toString());
	console.log('[TauriGitGraph] Full URI details:', {
		scheme: resource.scheme,
		authority: resource.authority,
		path: resource.path,
		query: resource.query,
		fragment: resource.fragment
	});
	
	// Try to extract base64 data from anywhere in the URI
	let base64Data: string | null = null;
	
	// First, check standard query parameter
	if (resource.query) {
		base64Data = resource.query;
		console.log('[TauriGitGraph] Using query parameter directly, length:', base64Data.length);
	}
	
	// If not found, check if path contains '?'
	if (!base64Data && resource.path && resource.path.includes('?')) {
		const parts = resource.path.split('?');
		if (parts.length > 1) {
			base64Data = parts[1];
			console.log('[TauriGitGraph] Using path query part, length:', base64Data.length);
		}
	}
	
	// If still not found, check the entire URI string
	if (!base64Data) {
		const uriString = resource.toString();
		console.log('[TauriGitGraph] Full URI string:', uriString);
		if (uriString.includes('?')) {
			const parts = uriString.split('?');
			if (parts.length > 1) {
				base64Data = parts[1];
				console.log('[TauriGitGraph] Using full URI query part, length:', base64Data.length);
			}
		}
	}
	
	if (!base64Data) {
		console.log('[TauriGitGraph] No base64 data found in URI');
		return null;
	}
	
	console.log('[TauriGitGraph] Found base64 data (first 100 chars):', base64Data.substring(0, 100));
	
	try {
		// Try to decode the base64 data with multiple strategies
		let decoded: string | null = null;
		
		// Strategy 1: URL decode then base64 decode (most common for Git Graph)
		// Important: atob() returns Latin-1 string, we need to convert to UTF-8 properly
		try {
			const urlDecoded = decodeURIComponent(base64Data);
			console.log('[TauriGitGraph] After URL decode:', urlDecoded.substring(0, 50));
			
			// Convert Latin-1 string (from atob) to UTF-8 bytes, then to UTF-8 string
			const binaryString = atob(urlDecoded);
			const bytes = new Uint8Array(binaryString.length);
			for (let i = 0; i < binaryString.length; i++) {
				bytes[i] = binaryString.charCodeAt(i);
			}
			decoded = new TextDecoder('utf-8').decode(bytes);
			console.log('[TauriGitGraph] ✓ Strategy 1 worked: URL decode + base64 + UTF-8 conversion');
		} catch (err1) {
			console.log('[TauriGitGraph] Strategy 1 failed (URL decode + base64 + UTF-8):', err1.message);
			
			// Strategy 2: Direct base64 decode with UTF-8 conversion
			try {
				const binaryString = atob(base64Data);
				const bytes = new Uint8Array(binaryString.length);
				for (let i = 0; i < binaryString.length; i++) {
					bytes[i] = binaryString.charCodeAt(i);
				}
				decoded = new TextDecoder('utf-8').decode(bytes);
				console.log('[TauriGitGraph] ✓ Strategy 2 worked: direct base64 + UTF-8 conversion');
			} catch (err2) {
				console.log('[TauriGitGraph] Strategy 2 failed (direct base64 + UTF-8):', err2.message);
				
				// Strategy 3: Base64 URL-safe format normalization + UTF-8 conversion
				try {
					const normalized = base64Data.replace(/-/g, '+').replace(/_/g, '/');
					const withPadding = normalized.padEnd(normalized.length + (4 - normalized.length % 4) % 4, '=');
					const binaryString = atob(withPadding);
					const bytes = new Uint8Array(binaryString.length);
					for (let i = 0; i < binaryString.length; i++) {
						bytes[i] = binaryString.charCodeAt(i);
					}
					decoded = new TextDecoder('utf-8').decode(bytes);
					console.log('[TauriGitGraph] ✓ Strategy 3 worked: URL-safe base64 + UTF-8 conversion');
				} catch (err3) {
					console.log('[TauriGitGraph] Strategy 3 failed:', err3.message);
					
					// Strategy 4: Legacy support - try decodeURIComponent first, then atob
					try {
						const urlDecoded = decodeURIComponent(base64Data);
						decoded = urlDecoded;
						console.log('[TauriGitGraph] ✓ Strategy 4 worked: legacy direct decode');
					} catch (err4) {
						console.log('[TauriGitGraph] Strategy 4 failed:', err4.message);
						console.log('[TauriGitGraph] All decode strategies exhausted');
					}
				}
			}
		}
		
		if (decoded === null) {
			console.log('[TauriGitGraph] Failed to decode base64 data with any strategy');
			return null;
		}
		
		console.log('[TauriGitGraph] Decoded string sample:', decoded.substring(0, 100));
		
		const result = JSON.parse(decoded);
		console.log('[TauriGitGraph] Successfully decoded JSON:', result);
		return result;
	} catch (err) {
		console.log('[TauriGitGraph] JSON parse error:', err);
		console.log('[TauriGitGraph] Decoded string for debugging:', decoded);
		return null;
	}
}

// ─── Git Original File System Provider ──────────────────────────────────────

class TauriGitOriginalFileProvider implements IFileSystemProvider {
	readonly capabilities = FileSystemProviderCapabilities.FileReadWrite | FileSystemProviderCapabilities.Readonly;

	private readonly _onDidChangeCapabilities = new Emitter<void>();
	readonly onDidChangeCapabilities: Event<void> = this._onDidChangeCapabilities.event;

	private readonly _onDidChangeFile = new Emitter<readonly IFileChange[]>();
	readonly onDidChangeFile: Event<readonly IFileChange[]> = this._onDidChangeFile.event;

	constructor(private readonly _workspaceRoot: string) {}

	watch(_resource: URI, _opts: IWatchOptions): IDisposable {
		return Disposable.None;
	}

	async stat(_resource: URI): Promise<IStat> {
		return { type: FileType.File, ctime: 0, mtime: 0, size: 0, permissions: FilePermission.Readonly };
	}

	async mkdir(_resource: URI): Promise<void> {
		throw new Error('git-original is read-only');
	}

	async readdir(_resource: URI): Promise<[string, FileType][]> {
		return [];
	}

	async delete(_resource: URI, _opts: IFileDeleteOptions): Promise<void> {
		throw new Error('git-original is read-only');
	}

	async rename(_from: URI, _to: URI, _opts: IFileOverwriteOptions): Promise<void> {
		throw new Error('git-original is read-only');
	}

	async readFile(resource: URI): Promise<Uint8Array> {
		const filePath = resource.path.startsWith('/') ? resource.path.slice(1) : resource.path;
		const gitRef = resource.query || 'HEAD';
		const invoke = await getTauriInvoke();
		if (!invoke) {
			return new Uint8Array();
		}
		if (gitRef === 'empty') {
			return new Uint8Array();
		}
		if (gitRef.startsWith('blob:')) {
			const bytes = await invoke('git_show', {
				path: this._workspaceRoot, file: filePath, oid: gitRef.slice(5)
			}) as number[];
			return new Uint8Array(bytes);
		}
		try {
			const revFile = `${gitRef}:${filePath}`;
			const output = (await invoke('git_run', {
				path: this._workspaceRoot,
				args: ['show', revFile]
			})) as string;
			return new TextEncoder().encode(output);
		} catch {
			try {
				const bytes = (await invoke('git_show', { path: this._workspaceRoot, file: filePath })) as number[];
				return new Uint8Array(bytes);
			} catch {
				return new Uint8Array();
			}
		}
	}

	async writeFile(_resource: URI, _content: Uint8Array, _opts: IFileWriteOptions): Promise<void> {
		throw new Error('git-original is read-only');
	}
}

// ─── Git Graph Content Provider (TextModelContentProvider) ─────────────────

class TauriGitGraphContentProvider implements ITextModelContentProvider {
	constructor(
		private readonly _workspaceRoot: string,
		private readonly _modelService: IModelService,
		private readonly _languageService: ILanguageService
	) {}

	async provideTextContent(resource: URI): Promise<ITextModel | null> {
		console.log('[TauriGitGraph] ===========================================');
		console.log('[TauriGitGraph] provideTextContent called!');
		console.log('[TauriGitGraph] Full URI:', resource.toString());
		console.log('[TauriGitGraph] URI details:', {
			scheme: resource.scheme,
			path: resource.path,
			query: resource.query,
			authority: resource.authority,
			fragment: resource.fragment
		});
		
		if (resource.scheme !== GIT_GRAPH_SCHEME) {
			console.log('[TauriGitGraph] ERROR: Wrong scheme! Expected:', GIT_GRAPH_SCHEME, 'Got:', resource.scheme);
			return null;
		}
		
		const invoke = await getTauriInvoke();
		if (!invoke) {
			console.log('[TauriGitGraph] No invoke available');
			return null;
		}

		// Decode base64 query parameter
		const queryParams = decodeGitGraphQuery(resource);
		if (!queryParams) {
			console.log('[TauriGitGraph] ERROR: Failed to decode query params - returning null');
			return null;
		}
		console.log('[TauriGitGraph] ✓ Decoded query params:', queryParams);

		const repoPath = queryParams.repo || this._workspaceRoot;
		const commit = queryParams.commit;
		const filePath = queryParams.filePath;

		let content: string | null = null;
		try {
			const revFile = `${commit}:${filePath}`;
			content = (await invoke('git_run', {
				path: repoPath,
				args: ['show', revFile]
			})) as string;
		} catch {
			try {
				const bytes = (await invoke('git_show', { path: repoPath, file: filePath })) as number[];
				content = new TextDecoder().decode(new Uint8Array(bytes));
			} catch {
				console.log('[TauriGitGraph] Failed to read file');
				return null;
			}
		}

		if (content === null) {
			return null;
		}

		// Extract file name and extension from the decoded file path
		const fileName = filePath.split('/').pop() || 'file.md';
		const ext = fileName.includes('.') ? fileName.split('.').pop()?.toLowerCase() : '';
		console.log('[TauriGitGraph] File path:', filePath);
		console.log('[TauriGitGraph] File name:', fileName, 'Extension:', ext);
		
		// Determine language ID from extension
		let languageId: string;
		try {
			// Try to get language by extension
			if (ext) {
				languageId = this._languageService.getLanguageIdByExtension(ext) || 'plaintext';
			} else {
				languageId = 'plaintext';
			}
			console.log('[TauriGitGraph] Language ID from extension:', languageId);
			
			// If it's markdown, detect the actual language from content
			if (languageId === 'markdown' && ext === 'md') {
				// Check first line for language hints
				const firstLine = content.split('\n')[0];
				if (firstLine.startsWith('```')) {
					const codeLang = firstLine.substring(3).trim().split(/\s/)[0];
					if (codeLang) {
						languageId = codeLang;
						console.log('[TauriGitGraph] Detected code language from content:', languageId);
					}
				}
			}
		} catch (err) {
			console.log('[TauriGitGraph] Language detection error:', err);
			languageId = 'plaintext';
		}
		
		console.log('[TauriGitGraph] Final language ID:', languageId);
		
		// Create language selection and model
		const languageSelection = this._languageService.createById(languageId);
		const model = this._modelService.createModel(content, languageSelection, resource);
		console.log('[TauriGitGraph] Model created successfully');
		return model;
	}
}

// ─── SCM Resource ───────────────────────────────────────────────────────────

class TauriGitResource implements ISCMResource {
	readonly decorations: ISCMResourceDecorations;
	readonly contextValue: string | undefined;
	readonly command: Command | undefined;
	readonly multiDiffEditorOriginalUri: URI | undefined;
	readonly multiDiffEditorModifiedUri: URI | undefined;

	private readonly _status: string;

	constructor(
		readonly resourceGroup: ISCMResourceGroup,
		readonly sourceUri: URI,
		change: TauriGitChange
	) {
		this._status = change.status;
		this.decorations = TauriGitResource._decorationForStatus(change.status);
		this.contextValue = change.staged ? 'staged' : 'unstaged';
		if (change.status === 'untracked') {
			this.command = { id: 'git.openFile', title: 'Open File' };
			this.multiDiffEditorModifiedUri = sourceUri;
			return;
		}

		// Key read-only models by blob so staging another edit cannot reuse the previous index.
		const snapshot = (oid?: string) => URI.from({
			scheme: GIT_ORIGINAL_SCHEME, path: `/${change.path}`, query: oid ? `blob:${oid}` : ''
		});
		this.command = { id: 'git.openDiff', title: 'Open Changes' };
		if (change.status !== 'added') {
			this.multiDiffEditorOriginalUri = snapshot(change.staged ? change.head_oid : change.index_oid);
		}
		if (change.status !== 'deleted') {
			this.multiDiffEditorModifiedUri = change.staged ? snapshot(change.index_oid) : sourceUri;
		}
	}

	get statusLabel(): string {
		return this._status;
	}

	async open(_preserveFocus: boolean): Promise<void> {
		const commandService = (globalThis as any).__sidex_commandService;
		if (!commandService) {
			return;
		}
		if (this.command?.id === 'git.openDiff') {
			await commandService.executeCommand('git.openDiff', this);
		} else {
			await commandService.executeCommand('git.openFile', this);
		}
	}

	private static _decorationForStatus(status: string): ISCMResourceDecorations {
		switch (status) {
			case 'modified':
				return { tooltip: 'Modified', icon: ThemeIcon.fromId('diff-modified'), faded: false };
			case 'added':
			case 'new file':
				return { tooltip: 'Added', icon: ThemeIcon.fromId('diff-added'), faded: false };
			case 'deleted':
				return { tooltip: 'Deleted', icon: ThemeIcon.fromId('diff-removed'), strikeThrough: true, faded: false };
			case 'renamed':
				return { tooltip: 'Renamed', icon: ThemeIcon.fromId('diff-renamed'), faded: false };
			case 'untracked':
				return { tooltip: 'Untracked', icon: ThemeIcon.fromId('diff-added'), faded: false };
			default:
				return { tooltip: status, faded: false };
		}
	}
}

// ─── SCM Resource Group ─────────────────────────────────────────────────────

class TauriGitResourceGroup implements ISCMResourceGroup {
	resources: ISCMResource[] = [];

	private _resourceTree: ResourceTree<ISCMResource, ISCMResourceGroup> | undefined;
	get resourceTree(): ResourceTree<ISCMResource, ISCMResourceGroup> {
		if (!this._resourceTree) {
			const rootUri = this.provider.rootUri ?? URI.file('/');
			this._resourceTree = new ResourceTree<ISCMResource, ISCMResourceGroup>(
				this,
				rootUri,
				this._uriIdentService.extUri
			);
			for (const resource of this.resources) {
				this._resourceTree.add(resource.sourceUri, resource);
			}
		}
		return this._resourceTree;
	}

	readonly _onDidChange = new Emitter<void>();
	readonly onDidChange: Event<void> = this._onDidChange.event;

	readonly _onDidChangeResources = new Emitter<void>();
	readonly onDidChangeResources: Event<void> = this._onDidChangeResources.event;

	readonly hideWhenEmpty: boolean;
	contextValue: string | undefined;
	readonly multiDiffEditorEnableViewChanges = false;

	constructor(
		readonly id: string,
		readonly label: string,
		readonly provider: ISCMProvider,
		private readonly _uriIdentService: IUriIdentityService,
		hideWhenEmpty: boolean = false
	) {
		this.contextValue = id;
		this.hideWhenEmpty = hideWhenEmpty;
	}

	setResources(resources: ISCMResource[]): void {
		this.resources = resources;
		this._resourceTree = undefined;
		this._onDidChangeResources.fire();
		this._onDidChange.fire();
	}
}

// ─── SCM History Provider ───────────────────────────────────────────────────

class TauriGitHistoryProvider implements ISCMHistoryProvider {
	private readonly _historyItemRef = observableValue<ISCMHistoryItemRef | undefined>(this, undefined);
	readonly historyItemRef: IObservable<ISCMHistoryItemRef | undefined> = this._historyItemRef;

	private readonly _historyItemRemoteRef = observableValue<ISCMHistoryItemRef | undefined>(this, undefined);
	readonly historyItemRemoteRef: IObservable<ISCMHistoryItemRef | undefined> = this._historyItemRemoteRef;

	private readonly _historyItemBaseRef = observableValue<ISCMHistoryItemRef | undefined>(this, undefined);
	readonly historyItemBaseRef: IObservable<ISCMHistoryItemRef | undefined> = this._historyItemBaseRef;

	private readonly _historyItemRefChanges = observableValue<ISCMHistoryItemRefsChangeEvent>(this, {
		added: [],
		removed: [],
		modified: [],
		silent: true
	});
	readonly historyItemRefChanges: IObservable<ISCMHistoryItemRefsChangeEvent> = this._historyItemRefChanges;

	constructor(
		private readonly _rootPath: string,
		private readonly _rootUri: URI,
		private readonly _logService: ILogService
	) {}

	_githubUrl: string | undefined;

	async _detectGitHubUrl(): Promise<string | undefined> {
		try {
			const invoke = await getTauriInvoke();
			if (!invoke) {
				return undefined;
			}
			const output = (await invoke('git_run', {
				path: this._rootPath,
				args: ['remote', 'get-url', 'origin']
			})) as string;
			const url = output.trim();
			this._githubUrl = url;
			return url;
		} catch {
			return undefined;
		}
	}

	updateRef(branch: string, headHash?: string): void {
		const newRef: ISCMHistoryItemRef = {
			id: `refs/heads/${branch}`,
			name: branch,
			revision: headHash,
			color: historyItemRefColor,
			icon: ThemeIcon.fromId('git-branch')
		};

		const oldRef = this._historyItemRef.get();
		this._historyItemRef.set(newRef, undefined);

		this._resolveRemoteRef(branch, headHash);

		if (oldRef?.revision !== headHash) {
			this._historyItemRefChanges.set(
				{
					added: oldRef ? [] : [newRef],
					removed: [],
					modified: oldRef ? [newRef] : [],
					silent: false
				},
				undefined
			);
		}
	}

	private async _resolveRemoteRef(branch: string, _headHash?: string): Promise<void> {
		try {
			const invoke = await getTauriInvoke();
			if (!invoke) {
				return;
			}

			const trackingBranch = (
				(await invoke('git_run', {
					path: this._rootPath,
					args: ['config', '--get', `branch.${branch}.remote`]
				})) as string
			).trim();

			if (trackingBranch) {
				const remoteBranch = (
					(await invoke('git_run', {
						path: this._rootPath,
						args: ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`]
					})) as string
				).trim();

				const remoteHash = (
					(await invoke('git_run', {
						path: this._rootPath,
						args: ['rev-parse', remoteBranch]
					})) as string
				).trim();

				this._historyItemRemoteRef.set(
					{
						id: `refs/remotes/${remoteBranch}`,
						name: remoteBranch,
						revision: remoteHash,
						color: historyItemRemoteRefColor,
						icon: ThemeIcon.fromId('cloud')
					},
					undefined
				);

				this._historyItemBaseRef.set(
					{
						id: `refs/remotes/${remoteBranch}`,
						name: remoteBranch,
						revision: remoteHash,
						icon: ThemeIcon.fromId('git-commit')
					},
					undefined
				);
			}
		} catch {
			// No upstream configured
		}
	}

	async provideHistoryItemRefs(
		_historyItemRefs?: string[],
		_token?: CancellationToken
	): Promise<ISCMHistoryItemRef[] | undefined> {
		const refs: ISCMHistoryItemRef[] = [];
		const current = this._historyItemRef.get();
		if (current) {
			refs.push(current);
		}
		const remote = this._historyItemRemoteRef.get();
		if (remote) {
			refs.push(remote);
		}
		return refs;
	}

	async provideHistoryItems(
		options: ISCMHistoryOptions,
		_token?: CancellationToken
	): Promise<ISCMHistoryItem[] | undefined> {
		try {
			const limit = typeof options.limit === 'number' ? options.limit : 50;
			const entries = await invokeGit<TauriGitLogEntry[]>('git_log_graph', {
				path: this._rootPath,
				limit: limit + (options.skip ?? 0)
			});

			if (!entries) {
				return [];
			}

			const skip = options.skip ?? 0;
			const sliced = skip > 0 ? entries.slice(skip) : entries;

			const currentRef = this._historyItemRef.get();
			const remoteRef = this._historyItemRemoteRef.get();

			return sliced.map((entry, index) => {
				const references: ISCMHistoryItemRef[] = [];
				if (index === 0 && skip === 0 && currentRef) {
					references.push(currentRef);
				}
				if (index === 0 && skip === 0 && remoteRef) {
					references.push(remoteRef);
				}

				const authorDate = new Date(entry.date);
				const dateString = authorDate.toLocaleString(undefined, {
					year: 'numeric',
					month: 'long',
					day: 'numeric',
					hour: 'numeric',
					minute: 'numeric'
				});
				const relativeDate = this._fromNow(authorDate);

				const tooltip: MarkdownString[] = [];

				// Section 1: Author + message
				const authorMd = new MarkdownString('', { supportThemeIcons: true, supportHtml: true });
				authorMd.appendMarkdown('$(account) [**');
				authorMd.appendText(entry.author);
				authorMd.appendMarkdown('**](mailto:');
				authorMd.appendText(entry.email ?? entry.author);
				authorMd.appendMarkdown(')');
				if (!isNaN(authorDate.getTime())) {
					authorMd.appendMarkdown(', $(history)');
					authorMd.appendText(` ${relativeDate} (${dateString})`);
				}
				authorMd.appendMarkdown('\n\n');
				authorMd.appendMarkdown(entry.message.replace(/!\[/g, '&#33;&#91;').replace(/\r\n|\r|\n/g, '\n\n'));
				authorMd.appendMarkdown('\n\n---\n\n');
				tooltip.push(authorMd);

				// Section 2: Stats
				if (entry.files_changed !== undefined) {
					const statsMd = new MarkdownString('', { supportThemeIcons: true, supportHtml: true });
					const fc = entry.files_changed;
					statsMd.appendMarkdown(`<span>${fc === 1 ? `${fc} file changed` : `${fc} files changed`}</span>`);
					if (entry.insertions) {
						statsMd.appendMarkdown(
							`,&nbsp;<span style="color:var(--vscode-scmGraph-historyItemHoverAdditionsForeground);">${entry.insertions} insertion${entry.insertions === 1 ? '' : 's'}(+)</span>`
						);
					}
					if (entry.deletions) {
						statsMd.appendMarkdown(
							`,&nbsp;<span style="color:var(--vscode-scmGraph-historyItemHoverDeletionsForeground);">${entry.deletions} deletion${entry.deletions === 1 ? '' : 's'}(-)</span>`
						);
					}
					statsMd.appendMarkdown('\n\n---\n\n');
					tooltip.push(statsMd);
				}

				return {
					id: entry.hash,
					parentIds: entry.parent_hashes ?? [],
					subject: entry.message,
					message: entry.message,
					displayId: entry.hash.substring(0, 7),
					author: entry.author,
					authorEmail: entry.email,
					authorIcon: ThemeIcon.fromId('account'),
					timestamp: authorDate.getTime(),
					statistics:
						entry.files_changed !== undefined
							? {
									files: entry.files_changed,
									insertions: entry.insertions ?? 0,
									deletions: entry.deletions ?? 0
								}
							: undefined,
					references,
					tooltip
				} satisfies ISCMHistoryItem;
			});
		} catch (err) {
			this._logService.warn('[TauriGit] git_log failed', err);
			return [];
		}
	}

	async provideHistoryItemChanges(
		historyItemId: string,
		historyItemParentId: string | undefined,
		_token?: CancellationToken
	): Promise<ISCMHistoryItemChange[] | undefined> {
		try {
			const invoke = await getTauriInvoke();
			if (!invoke) {
				return [];
			}

			return await readGitHistoryChanges(this._rootUri, historyItemId, historyItemParentId, args =>
				invoke('git_run', { path: this._rootPath, args }) as Promise<string>
			);
		} catch (err) {
			this._logService.warn('[TauriGit] provideHistoryItemChanges failed', err);
			return [];
		}
	}

	async resolveHistoryItem(historyItemId: string, _token?: CancellationToken): Promise<ISCMHistoryItem | undefined> {
		const items = await this.provideHistoryItems({ limit: 100 });
		return items?.find(item => item.id === historyItemId);
	}

	async resolveHistoryItemChatContext(_historyItemId: string, _token?: CancellationToken): Promise<string | undefined> {
		return undefined;
	}

	async resolveHistoryItemChangeRangeChatContext(
		_historyItemId: string,
		_historyItemParentId: string,
		_path: string,
		_token?: CancellationToken
	): Promise<string | undefined> {
		return undefined;
	}

	private _fromNow(date: Date): string {
		const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
		if (seconds < 60) {
			return 'just now';
		}
		const minutes = Math.floor(seconds / 60);
		if (minutes < 60) {
			return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
		}
		const hours = Math.floor(minutes / 60);
		if (hours < 24) {
			return `${hours} hour${hours === 1 ? '' : 's'} ago`;
		}
		const days = Math.floor(hours / 24);
		if (days < 30) {
			return `${days} day${days === 1 ? '' : 's'} ago`;
		}
		const months = Math.floor(days / 30);
		if (months < 12) {
			return `${months} month${months === 1 ? '' : 's'} ago`;
		}
		const years = Math.floor(months / 12);
		return `${years} year${years === 1 ? '' : 's'} ago`;
	}

	async resolveHistoryItemRefsCommonAncestor(
		_historyItemRefs: string[],
		_token?: CancellationToken
	): Promise<string | undefined> {
		if (_historyItemRefs.length < 2) {
			return _historyItemRefs[0];
		}
		try {
			const invoke = await getTauriInvoke();
			if (!invoke) {
				return undefined;
			}
			const result = (
				(await invoke('git_run', {
					path: this._rootPath,
					args: ['merge-base', _historyItemRefs[0], _historyItemRefs[1]]
				})) as string
			).trim();
			return result || undefined;
		} catch {
			return undefined;
		}
	}
}

// ─── SCM Provider ───────────────────────────────────────────────────────────

class TauriGitSCMProvider extends Disposable implements ISCMProvider {
	readonly id: string;
	readonly providerId = 'git';
	readonly label = 'Git';
	readonly name: string;
	readonly rootUri: URI;
	readonly iconPath = ThemeIcon.fromId('repo');
	readonly isHidden = false;
	readonly inputBoxTextModel: ITextModel;

	private readonly _contextValue = observableValue<string | undefined>(this, 'git');
	get contextValue(): IObservable<string | undefined> {
		return this._contextValue;
	}

	private readonly _count = observableValue<number | undefined>(this, undefined);
	get count(): IObservable<number | undefined> {
		return this._count;
	}

	private readonly _commitTemplate = observableValue<string>(this, '');
	get commitTemplate(): IObservable<string> {
		return this._commitTemplate;
	}

	private readonly _actionButton = observableValue<ISCMActionButtonDescriptor | undefined>(this, undefined);
	get actionButton(): IObservable<ISCMActionButtonDescriptor | undefined> {
		return this._actionButton;
	}

	private readonly _statusBarCommands = observableValue<readonly Command[] | undefined>(this, undefined);
	get statusBarCommands(): IObservable<readonly Command[] | undefined> {
		return this._statusBarCommands;
	}

	private readonly _artifactProvider = observableValue<ISCMArtifactProvider | undefined>(this, undefined);
	get artifactProvider(): IObservable<ISCMArtifactProvider | undefined> {
		return this._artifactProvider;
	}

	private readonly _historyProvider = observableValue<ISCMHistoryProvider | undefined>(this, undefined);
	get historyProvider(): IObservable<ISCMHistoryProvider | undefined> {
		return this._historyProvider;
	}

	readonly acceptInputCommand: Command = {
		id: 'git.commit',
		title: 'Commit'
	};

	readonly mergeGroup: TauriGitResourceGroup;
	mergeInProgress = false;
	private readonly _stagedGroup: TauriGitResourceGroup;
	private readonly _changesGroup: TauriGitResourceGroup;
	readonly groups: TauriGitResourceGroup[];
	private _historyProviderInstance: TauriGitHistoryProvider | undefined;

	private readonly _onDidChangeResourceGroups = new Emitter<void>();
	readonly onDidChangeResourceGroups: Event<void> = this._onDidChangeResourceGroups.event;

	private readonly _onDidChangeResources = new Emitter<void>();
	readonly onDidChangeResources: Event<void> = this._onDidChangeResources.event;

	private _initialRefresh?: DisposableStore;
	private readonly _fileRefresh = this._register(new RunOnceScheduler(() => this.refreshInBackground('file'), 300));
	private _refreshId = 0;
	private _refreshing: Promise<void> | undefined;
	private _queuedRefresh: Promise<void> | undefined;
	private _lastChanges: TauriGitChange[] | undefined;
	readonly decorations = this._register(new TauriGitDecorationProvider());
	unpublishedBranch: { branch: string; remotes: string[] } | undefined;

	constructor(
		rootUri: URI,
		modelService: IModelService,
		languageService: ILanguageService,
		private readonly uriIdentityService: IUriIdentityService,
		private readonly logService: ILogService
	) {
		super();

		this.rootUri = rootUri;
		this.id = `git:${rootUri.toString()}`;
		this.name = basename(rootUri) || 'Git';

		const inputUri = URI.from({ scheme: Schemas.vscodeSourceControl, path: `/${this.id}/input` });
		let model = modelService.getModel(inputUri);
		if (!model) {
			model = modelService.createModel('', languageService.createById('scminput'), inputUri);
		}
		this.inputBoxTextModel = model;

		this.mergeGroup = new TauriGitResourceGroup('merge', 'Merge Changes', this, uriIdentityService, true);
		this._stagedGroup = new TauriGitResourceGroup('staged', 'Staged Changes', this, uriIdentityService, true);
		this._changesGroup = new TauriGitResourceGroup('changes', 'Changes', this, uriIdentityService, false);
		this.groups = [this.mergeGroup, this._stagedGroup, this._changesGroup];

		this._register(this._onDidChangeResourceGroups);
		this._register(this._onDidChangeResources);
		this._register(this.mergeGroup._onDidChange);
		this._register(this.mergeGroup._onDidChangeResources);
		this._register(this._stagedGroup._onDidChange);
		this._register(this._stagedGroup._onDidChangeResources);
		this._register(this._changesGroup._onDidChange);
		this._register(this._changesGroup._onDidChangeResources);
	}

	setupHistoryProvider(): void {
		this._historyProviderInstance = new TauriGitHistoryProvider(this.rootUri.fsPath, this.rootUri, this.logService);
		this._historyProvider.set(this._historyProviderInstance, undefined);

		this._historyProviderInstance._detectGitHubUrl().then(url => {
			(this as any)._historyProviderGitHubUrl = url;
		});
	}

	async getOriginalResource(uri: URI): Promise<URI | null> {
		const relPath = relativePath(this.rootUri, uri);
		if (!relPath) {
			return null;
		}
		return URI.from({ scheme: GIT_ORIGINAL_SCHEME, path: `/${relPath}` });
	}

	startAutoRefresh(views: IViewsService): void {
		if (this._store.isDisposed || this._initialRefresh || this._refreshId) { return; }
		const initial = this._initialRefresh = this._register(new DisposableStore());
		const start = () => this._initialRefresh === initial ? this.refreshInBackground('poll') : Promise.resolve();
		if (views.isViewContainerVisible(VIEWLET_ID) || views.isViewVisible(VIEW_PANE_ID)) {
			void start();
			return;
		}

		// A moved Changes pane can be visible outside the SCM container.
		initial.add(views.onDidChangeViewContainerVisibility(e => {
			if (e.visible && e.id === VIEWLET_ID) { void start(); }
		}));
		initial.add(views.onDidChangeViewVisibility(e => {
			if (e.visible && e.id === VIEW_PANE_ID) { void start(); }
		}));
		initial.add(workspaceStartup.schedule('git', start));

		// Keep checkout available without enumerating the entire worktree.
		void invokeGit<string>('git_run', { path: this.rootUri.fsPath, args: ['branch', '--show-current'] }).then(branch => {
			if (!initial.isDisposed && branch !== undefined) {
				this._statusBarCommands.set([this._branchCommand(branch.trim() || 'HEAD')], undefined);
			}
		}).catch(err => this.logService.warn('[TauriGit] Cannot read current branch', err));
	}

	private _branchCommand(branch: string, modified = false): Command {
		return {
			id: 'git.checkoutTo',
			title: `$(git-branch) ${branch}${modified ? '*' : ''}`,
			tooltip: `Branch: ${branch}${modified ? ' (modified)' : ''}`
		};
	}

	async ensureInitialStatus(): Promise<void> {
		if (!this._lastChanges) {
			let request = this._queuedRefresh ?? this.refresh('poll');
			while (!this._lastChanges) {
				await request;
				// A mutation may supersede the first read. Follow its replacement
				// without starting any retries when Git itself failed.
				const next = this._queuedRefresh ?? this._refreshing;
				if (!next || next === request || this._store.isDisposed) { break; }
				request = next;
			}
		}
		if (this._store.isDisposed || !this._lastChanges) {
			throw new Error(localize('git.statusUnavailable', 'Could not read repository status. Refresh Source Control and try again.'));
		}
	}

	onFileOperation(): void {
		if (!this._initialRefresh && !this._store.isDisposed) {
			this._fileRefresh.schedule();
		}
	}

	private refreshInBackground(source: 'poll' | 'file'): Promise<void> {
		return this.refresh(source).catch(err => this.logService.warn('[TauriGit] Background refresh failed', err));
	}

	refresh(source: 'poll' | 'file' | 'command' = 'command'): Promise<void> {
		if (this._store.isDisposed) { return Promise.resolve(); }
		const initial = this._initialRefresh;
		if (initial) {
			// The pending scan will include these file operations. An explicit
			// command or opening SCM takes ownership of that scan immediately.
			if (source === 'file') { return Promise.resolve(); }
			this._initialRefresh = undefined;
			initial.dispose();
		}
		if (this._refreshing) {
			// A poll can share the current result. Mutations need one fresh result
			// after it. Continuous saves must not starve an expensive status read.
			if (source === 'poll') { return this._refreshing; }
			if (source === 'command') { ++this._refreshId; }
			const runQueued = () => {
				this._queuedRefresh = undefined;
				return this.refresh();
			};
			return this._queuedRefresh ??= this._refreshing.then(runQueued, runQueued);
		}
		// Explicit requests start at once, but indexing must still see that Git is busy.
		const request = this._refreshOnce(++this._refreshId);
		this._refreshing = (initial ? workspaceStartup.track(request) : request).finally(() => {
			this._refreshing = undefined;
			if (initial && !this._store.isDisposed) {
				this._register(new IntervalTimer()).cancelAndSet(() => this.refreshInBackground('poll'), 10000);
			}
		});
		return this._refreshing;
	}

	private async _refreshOnce(refreshId: number): Promise<void> {
		const rootPath = this.rootUri.fsPath;
		let status: TauriGitStatus | undefined;
		try {
			status = await invokeGit<TauriGitStatus>('git_status', { path: rootPath });
		} catch (err) {
			this.logService.warn('[TauriGit] git_status failed', err);
			return;
		}

		if (!status || this._store.isDisposed || refreshId !== this._refreshId) {
			return;
		}

		const { branch } = status;
		const [tracking, log] = await Promise.all([
			readGitBranchStatus(args => invokeGit<string>('git_run', { path: rootPath, args }), branch)
				.catch(err => {
					this.logService.warn('[TauriGit] Cannot read branch status', err);
					return undefined;
				}),
			this._historyProviderInstance
				? invokeGit<TauriGitLogEntry[]>('git_log', { path: rootPath, limit: 1 }).catch(() => undefined)
				: undefined
		]);
		// A poll started before a commit or push must not overwrite its refresh.
		if (this._store.isDisposed || refreshId !== this._refreshId) {
			return;
		}
		const previous = this._lastChanges;
		const unchanged = previous && previous.length === status.changes.length && status.changes.every((change, index) => {
			const old = previous[index];
			return old.path === change.path && old.status === change.status && old.staged === change.staged &&
				old.head_oid === change.head_oid && old.index_oid === change.index_oid;
		});
		const resources = unchanged ? undefined : await this._buildResources(status.changes, refreshId);
		if (this._store.isDisposed || refreshId !== this._refreshId) { return; }
		// Publish the branch and file groups together after the last yield.
		const { ahead = 0, behind = 0, publishRemotes = [] } = tracking ?? {};
		this.unpublishedBranch = publishRemotes.length ? { branch, remotes: publishRemotes } : undefined;
		this._historyProviderInstance?.updateRef(branch, log?.[0]?.hash);

		this.mergeInProgress = status.merge_in_progress;
		if (resources) {
			this._lastChanges = status.changes;
			this.mergeGroup.setResources(resources.mergeResources);
			this._stagedGroup.setResources(resources.stagedResources);
			this._changesGroup.setResources(resources.changesResources);
			this._count.set(resources.decorations.size, undefined);
			this.decorations.updateResources(resources.decorations);
		}
		const mergeResources = this.mergeGroup.resources;
		const total = this._count.get() ?? 0;

		this._statusBarCommands.set(
			[
				this._branchCommand(branch, total > 0),
				{
					id: 'git.sync',
					title: ahead > 0 || behind > 0 ? `$(sync) ${behind}$(arrow-down) ${ahead}$(arrow-up)` : '$(sync)',
					tooltip: 'Synchronize Changes'
				}
			],
			undefined
		);

		if (this.mergeInProgress || mergeResources.length) {
			this._actionButton.set({
				command: {
					id: 'git.commit',
					title: this.mergeInProgress ? localize('git.commitMerge', '$(check) Commit Merge') : '$(check) Commit',
					tooltip: mergeResources.length ? resolveFirst : localize('git.mergeMessage', 'Leave the message empty to use the Git merge message.')
				},
				enabled: mergeResources.length === 0
			}, undefined);
		} else if (total === 0 && this.unpublishedBranch) {
			this._actionButton.set({
				command: {
					id: 'git.push',
					title: '$(cloud-upload) Push',
					tooltip: localize('git.publishTooltip', 'Push branch "{0}" and set its upstream', branch)
				},
				enabled: true
			}, undefined);
		} else if (total === 0 && ahead > 0) {
			this._actionButton.set({
				command: behind > 0
					? { id: 'git.sync', title: `$(sync) Sync Changes ${behind}$(arrow-down) ${ahead}$(arrow-up)` }
					: { id: 'git.push', title: `$(repo-push) Push ${ahead}$(arrow-up)` },
				secondaryCommands: [[
					{ id: 'git.sync', title: 'Sync' },
					{ id: 'git.push', title: 'Push' },
					{ id: 'git.pull', title: 'Pull' }
				]],
				enabled: true
			}, undefined);
		} else {
			this._actionButton.set(
				{
					command: { id: 'git.commit', title: '$(check) Commit' },
					secondaryCommands: [
						[
							{ id: 'git.commit', title: 'Commit' },
							{ id: 'git.commitAmend', title: 'Commit (Amend)' }
						],
						[
							{ id: 'git.commitAndPush', title: 'Commit & Push' },
							{ id: 'git.commitAndSync', title: 'Commit & Sync' }
						]
					],
					enabled: true
				},
				undefined
			);
		}

		if (resources) {
			this._onDidChangeResources.fire();
			this._onDidChangeResourceGroups.fire();
		}
	}

	private async _buildResources(changes: TauriGitChange[], refreshId: number) {
		const mergeResources: ISCMResource[] = [];
		const stagedResources: ISCMResource[] = [];
		const changesResources: ISCMResource[] = [];

		const CONFLICT_XY_CODES = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']);
		const isConflictStatus = (status: string): boolean =>
			status === 'conflicted' || status === 'conflict' || CONFLICT_XY_CODES.has(status);

		let sliceStart = performance.now();
		const decorations = new Map<string, GitFileDecoration>();
		for (let i = 0; i < changes.length; i++) {
			if (i % 256 === 0 && i > 0 && performance.now() - sliceStart >= 8) {
				await timeout(0);
				if (this._store.isDisposed || refreshId !== this._refreshId) { return; }
				sliceStart = performance.now();
			}
			const change = changes[i];
			const fileUri = URI.joinPath(this.rootUri, change.path);
			const key = fileUri.toString();
			// An unstaged change takes precedence over its staged counterpart.
			if (!change.staged || !decorations.has(key)) {
				decorations.set(key, { uri: fileUri, status: change.status, staged: change.staged });
			}
			if (isConflictStatus(change.status)) {
				mergeResources.push(new TauriGitResource(this.mergeGroup, fileUri, change));
			} else if (change.staged) {
				stagedResources.push(new TauriGitResource(this._stagedGroup, fileUri, change));
			} else {
				changesResources.push(new TauriGitResource(this._changesGroup, fileUri, change));
			}
		}

		return { mergeResources, stagedResources, changesResources, decorations };
	}
}

// ─── Git Decoration Colors ──────────────────────────────────────────────────

const gitDecorationModifiedFg = registerColor(
	'gitDecoration.modifiedResourceForeground',
	{ dark: '#E2C08D', light: '#895503', hcDark: '#E2C08D', hcLight: '#895503' },
	'Color for modified git resources.'
);
const gitDecorationDeletedFg = registerColor(
	'gitDecoration.deletedResourceForeground',
	{ dark: '#c74e39', light: '#ad0707', hcDark: '#c74e39', hcLight: '#ad0707' },
	'Color for deleted git resources.'
);
const gitDecorationUntrackedFg = registerColor(
	'gitDecoration.untrackedResourceForeground',
	{ dark: '#73C991', light: '#007100', hcDark: '#73C991', hcLight: '#007100' },
	'Color for untracked git resources.'
);
const gitDecorationAddedFg = registerColor(
	'gitDecoration.addedResourceForeground',
	{ dark: '#81b88b', light: '#587c0c', hcDark: '#a1e3ad', hcLight: '#374e06' },
	'Color for added git resources.'
);
const gitDecorationRenamedFg = registerColor(
	'gitDecoration.renamedResourceForeground',
	{ dark: '#73C991', light: '#007100', hcDark: '#73C991', hcLight: '#007100' },
	'Color for renamed git resources.'
);
const _gitDecorationIgnoredFg = registerColor(
	'gitDecoration.ignoredResourceForeground',
	{ dark: '#8C8C8C', light: '#8E8E90', hcDark: '#A7A8A9', hcLight: '#8e8e90' },
	'Color for ignored git resources.'
);
const gitDecorationStageModifiedFg = registerColor(
	'gitDecoration.stageModifiedResourceForeground',
	{ dark: '#E2C08D', light: '#895503', hcDark: '#E2C08D', hcLight: '#895503' },
	'Color for staged modified git resources.'
);
const gitDecorationStageDeletedFg = registerColor(
	'gitDecoration.stageDeletedResourceForeground',
	{ dark: '#c74e39', light: '#ad0707', hcDark: '#c74e39', hcLight: '#ad0707' },
	'Color for staged deleted git resources.'
);
const gitDecorationConflictingFg = registerColor(
	'gitDecoration.conflictingResourceForeground',
	{ dark: '#e4676b', light: '#ad0707', hcDark: '#c74e39', hcLight: '#ad0707' },
	'Color for conflicting git resources.'
);
const _gitDecorationSubmoduleFg = registerColor(
	'gitDecoration.submoduleResourceForeground',
	{ dark: '#8db9e2', light: '#1258a7', hcDark: '#8db9e2', hcLight: '#1258a7' },
	'Color for submodule git resources.'
);

// ─── Git File Decoration Provider ───────────────────────────────────────────

interface GitFileDecoration {
	uri: URI;
	status: string;
	staged: boolean;
}

class TauriGitDecorationProvider implements IDecorationsProvider {
	readonly label = 'Git';

	private readonly _onDidChange = new Emitter<readonly URI[]>();
	readonly onDidChange: Event<readonly URI[]> = this._onDidChange.event;

	private _decorationMap = new Map<string, GitFileDecoration>();
	private readonly _pending = new Map<string, URI>();
	private readonly _notify = new RunOnceScheduler(() => {
		// The decorations service performs synchronous work for each URI.
		const batch: URI[] = [];
		for (const [key, uri] of this._pending) {
			this._pending.delete(key);
			batch.push(uri);
			if (batch.length >= 256) { break; }
		}
		if (this._pending.size) { this._notify.schedule(); }
		this._onDidChange.fire(batch);
	}, 0);

	updateResources(next: Map<string, GitFileDecoration>): void {
		// Keep pending invalidations across refreshes. The service will read
		// the latest state even if a path changes twice before its turn.
		for (const [key, entry] of next) {
			const previous = this._decorationMap.get(key);
			if (!previous || entry.status !== previous.status || entry.staged !== previous.staged) {
				this._pending.set(key, entry.uri);
			}
		}
		for (const [key, previous] of this._decorationMap) {
			if (!next.has(key)) { this._pending.set(key, previous.uri); }
		}
		this._decorationMap = next;
		if (this._pending.size && !this._notify.isScheduled()) { this._notify.schedule(); }
	}

	provideDecorations(uri: URI, _token: CancellationToken): IDecorationData | undefined {
		const entry = this._decorationMap.get(uri.toString());
		if (!entry) {
			return undefined;
		}
		switch (entry.status) {
			case 'modified':
				return {
					letter: 'M',
					color: entry.staged ? gitDecorationStageModifiedFg : gitDecorationModifiedFg,
					tooltip: entry.staged ? 'Index Modified' : 'Modified',
					strikethrough: false,
					bubble: true
				};
			case 'added':
			case 'new file':
				return {
					letter: 'A',
					color: gitDecorationAddedFg,
					tooltip: entry.staged ? 'Index Added' : 'Added',
					strikethrough: false,
					bubble: true
				};
			case 'deleted':
				return {
					letter: 'D',
					color: entry.staged ? gitDecorationStageDeletedFg : gitDecorationDeletedFg,
					tooltip: entry.staged ? 'Index Deleted' : 'Deleted',
					strikethrough: false,
					bubble: false
				};
			case 'renamed':
				return {
					letter: 'R',
					color: gitDecorationRenamedFg,
					tooltip: 'Index Renamed',
					strikethrough: false,
					bubble: true
				};
			case 'untracked':
				return {
					letter: 'U',
					color: gitDecorationUntrackedFg,
					tooltip: 'Untracked',
					strikethrough: false,
					bubble: true
				};
			case 'conflict':
			case 'conflicted':
				return {
					letter: '!',
					color: gitDecorationConflictingFg,
					tooltip: 'Conflict',
					strikethrough: false,
					bubble: true
				};
			default:
				return undefined;
		}
	}

	dispose(): void {
		this._notify.dispose();
		this._pending.clear();
		this._decorationMap.clear();
		this._onDidChange.dispose();
	}
}

// ─── Workbench Contribution ─────────────────────────────────────────────────

const resolveFirst = localize('git.resolveFirst', 'Resolve the conflicts and mark each file as resolved before committing.');

class TauriGitContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.tauriGit';

	constructor(
		@ISCMService private readonly scmService: ISCMService,
		@IViewsService private readonly viewsService: IViewsService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IModelService private readonly modelService: IModelService,
		@ILanguageService private readonly languageService: ILanguageService,
		@IUriIdentityService private readonly uriIdentityService: IUriIdentityService,
		@ILogService private readonly logService: ILogService,
		@IFileService private readonly fileService: IFileService,
		@IDecorationsService private readonly decorationsService: IDecorationsService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@INotificationService private readonly notifications: INotificationService,
		@ITextFileService private readonly textFiles: ITextFileService,
		@ITextModelService private readonly textModelService: ITextModelService
	) {
		super();
		(globalThis as any).__sidex_quickInputService = quickInputService;
		this._init();
	}

	private async _init(): Promise<void> {
		const folders = this.workspaceContextService.getWorkspace().folders;
		this._register(this.textModelService.registerTextModelContentProvider('git', {
			provideTextContent: async resource => {
				const roots = this.workspaceContextService.getWorkspace().folders.map(folder => folder.uri).filter(uri => uri.scheme === Schemas.file);
				const content = await readGitRevision(resource, roots, (path, args) => invokeGit<string>('git_run', { path, args }));
				return content === null ? null : this.modelService.getModel(resource) ??
					this.modelService.createModel(content, this.languageService.createByFilepathOrFirstLine(resource), resource);
			},
		}));

		(window as any).__sidex_workspaceFolders = folders.map(f => f.uri.fsPath);
		this.logService.info('[TauriGit] Initializing Git provider, found workspace folders:', folders.length);

		if (folders.length === 0) {
			this.logService.info('[TauriGit] No workspace folders found, skipping Git initialization');
			return;
		}

		const rootUri = folders[0].uri;
		const rootPath = rootUri.fsPath;
		this.logService.info('[TauriGit] Using root path:', rootPath);

		const graphContentProvider = new TauriGitGraphContentProvider(rootPath, this.modelService, this.languageService);
		try {
			this.logService.info('[TauriGit] Registering TauriGitGraphContentProvider for scheme:', GIT_GRAPH_SCHEME);
			const disposable = this.textModelService.registerTextModelContentProvider(GIT_GRAPH_SCHEME, graphContentProvider);
			this._register(disposable);
			this.logService.info('[TauriGit] TauriGitGraphContentProvider registered successfully');
			
			// Verify registration by checking if the provider is available
			if ((this.textModelService as any).resourceModelCollection?.providers?.has?.(GIT_GRAPH_SCHEME)) {
				this.logService.info('[TauriGit] Verified: TauriGitGraphContentProvider is in providers map');
			} else {
				this.logService.warn('[TauriGit] Warning: TauriGitGraphContentProvider might not be registered properly');
			}
		} catch (err) {
			this.logService.error('[TauriGit] Failed to register TauriGitGraphContentProvider:', err);
		}

		let selectedRepoPath: string | null = null;
		try {
			this.logService.info('[TauriGit] Calling git_find_repos to scan for git repositories...');
			const gitRepos = await invokeGit<string[]>('git_find_repos', { path: rootPath, max_depth: 5, first_only: true }) || [];
			this.logService.info('[TauriGit] git_find_repos returned:', gitRepos);

			if (gitRepos.length > 0) {
				selectedRepoPath = gitRepos[0]; // 暂时只使用第一个找到的仓库
				this.logService.info('[TauriGit] Using git repository at:', selectedRepoPath);
			} else {
				this.logService.info('[TauriGit] No repositories found by scan, checking root...');
			}
		} catch (err) {
			this.logService.warn('[TauriGit] git_find_repos unavailable or failed, falling back to checking root directory', err);
		}

		if (this._store.isDisposed) { return; }
		let isRepo: boolean = false;
		const finalRepoPath = selectedRepoPath || rootPath;
		const originalProvider = new TauriGitOriginalFileProvider(finalRepoPath);
		try {
			this.logService.info('[TauriGit] Registering TauriGitOriginalFileProvider for scheme:', GIT_ORIGINAL_SCHEME);
			this._register(this.fileService.registerProvider(GIT_ORIGINAL_SCHEME, originalProvider));
			this.logService.info('[TauriGit] TauriGitOriginalFileProvider registered successfully');
		} catch (err) {
			this.logService.error('[TauriGit] Failed to register TauriGitOriginalFileProvider:', err);
		}

		try {
			isRepo = await invokeGit<boolean>('git_is_repo', { path: finalRepoPath }) || false;
			this.logService.info('[TauriGit] Checking if path is git repo:', finalRepoPath, 'Result:', isRepo);
		} catch (err) {
			this.logService.info('[TauriGit] git_is_repo unavailable — Tauri backend not present', err);
			return;
		}

		if (this._store.isDisposed) { return; }
		if (!isRepo) {
			this.logService.info('[TauriGit] No git repositories found, skipping Git initialization');
			return;
		}

		const finalRepoUri = URI.file(finalRepoPath);
		const provider = new TauriGitSCMProvider(
			finalRepoUri,
			this.modelService,
			this.languageService,
			this.uriIdentityService,
			this.logService
		);

		const repository = this.scmService.registerSCMProvider(provider);
		this._register(repository);
		this._register(provider);

		// Set the commit message placeholder
		repository.input.placeholder = `Message (⌘Enter to commit on "${provider.name}")`;

		this._registerDiffCommands(provider);
		this._registerCommitCommand(provider, finalRepoPath);
		this._registerRemoteCommands(provider);

		provider.setupHistoryProvider();
		this._register(this.instantiationService.createInstance(GitMergeController, provider.mergeGroup));

		const history = this._register(this.instantiationService.createInstance(
			GitLineHistoryController, finalRepoUri, (args: string[]) => invokeGit<string>('git_run', { path: finalRepoPath, args })
		));
		let revision: string | undefined;
		this._register(autorun(reader => {
			const head = provider.historyProvider.read(reader)?.historyItemRef.read(reader)?.revision;
			if (head !== revision) {
				revision = head;
				history.refresh();
			}
		}));

		this._register(this.fileService.onDidRunOperation(e => {
			const movedIn = (e.isOperation(FileOperation.MOVE) || e.isOperation(FileOperation.COPY)) &&
				isEqualOrParent(e.target.resource, finalRepoUri);
			if (movedIn || isEqualOrParent(e.resource, finalRepoUri)) {
				provider.onFileOperation();
			}
		}));

		// Register git file decoration provider (letter badges: M, D, A, U, R)
		this._register(this.decorationsService.registerDecorationsProvider(provider.decorations));

		provider.startAutoRefresh(this.viewsService);
	}

	private _registerDiffCommands(provider: TauriGitSCMProvider): void {
		for (const id of ['git.openDiff', 'git.openChange']) {
			this._register(CommandsRegistry.registerCommand(id, async (accessor, resource?: ISCMResource | URI) => {
				if (!resource) {
					return;
				}
				const commands = accessor.get(ICommandService);
				const isUri = URI.isUri(resource);
				const source = isUri ? resource : resource.sourceUri;
				const path = '/' + (relativePath(provider.rootUri, source) ?? basename(source));
				const empty = URI.from({ scheme: GIT_ORIGINAL_SCHEME, path, query: 'empty' });
				const staged = isUri ? id === 'git.openChange' : resource.resourceGroup.id === 'staged';
				const original = isUri ? URI.from({ scheme: GIT_ORIGINAL_SCHEME, path }) : resource.multiDiffEditorOriginalUri ?? empty;
				const modified = isUri ? source : resource.multiDiffEditorModifiedUri ?? empty;
				const title = `${basename(source)} (${staged ? 'Index' : 'Working Tree'})`;
				await commands.executeCommand('vscode.diff', original, modified, title);
			}));
		}
	}

	private async _discardFolderChanges(
		dialogs: IDialogService, provider: TauriGitSCMProvider, resources: ISCMResource[]
	): Promise<void> {
		// The SCM action runner expands the selection. Never pass a directory to
		// Git: it could include staged, ignored or newly created files.
		const tracked = new Set<string>();
		const untracked = new Set<string>();
		for (const resource of resources) {
			if (!(resource instanceof TauriGitResource) || resource.resourceGroup.provider !== provider ||
				resource.resourceGroup.id !== 'changes' || resource.statusLabel === 'ignored') {
				continue;
			}
			const path = relativePath(provider.rootUri, resource.sourceUri);
			if (path) {
				(resource.statusLabel === 'untracked' ? untracked : tracked).add(path);
			}
		}

		const count = tracked.size + untracked.size;
		if (!count) {
			return;
		}

		const buttons: IPromptButton<'tracked' | 'all'>[] = [];
		if (tracked.size && untracked.size) {
			buttons.push({ label: localize('git.discardTracked', 'Discard Tracked Changes Only'), run: () => 'tracked' });
		}
		buttons.push({
			label: untracked.size ? localize('git.discardAllFiles', 'Discard All Changes') : localize('git.discardChanges', 'Discard Changes'),
			run: () => 'all'
		});
		const warning = untracked.size
			? localize('git.discardUntrackedWarning', 'Discarding all changes permanently deletes untracked files ({0}). This cannot be undone.', untracked.size)
			: localize('git.discardWarning', 'This cannot be undone. Staged changes will be kept.');
		const { result } = await dialogs.prompt({
			type: 'warning',
			message: count === 1
				? localize('git.discardFolderSingle', 'Discard unstaged changes in this file?')
				: localize('git.discardFolderMany', 'Discard unstaged changes in {0} files?', count),
			detail: getFileNamesMessage([...untracked, ...tracked]) + '\n' + warning,
			buttons,
			cancelButton: true
		});
		if (!result) {
			return;
		}

		const path = provider.rootUri.fsPath;
		try {
			if (tracked.size) {
				// Restore from the index so a second edit does not undo the first, staged edit.
				await invokeGit('git_restore', { path, files: [...tracked], source: null, staged: false, worktree: true });
			}
			if (result === 'all' && untracked.size) {
				await invokeGit('git_clean', { path, files: [...untracked], dirs: false });
			}
		} catch (err) {
			this.notifications.error(String(err));
		} finally {
			await provider.refresh();
		}
	}

	private async _saveResolution(uri: URI): Promise<boolean> {
		const reference = await this.textModelService.createModelReference(uri);
		try {
			const model = reference.object.textEditorModel;
			if (scanConflicts(model.getLinesContent()).hasMarkers) {
				this.notifications.warn(localize('git.remainingMarkers', 'Resolve all conflict markers in {0} before staging.', basename(uri)));
				return false;
			}
			if (this.textFiles.isDirty(uri)) {
				const saved = await this.textFiles.save(uri);
				if (!saved || this.textFiles.isDirty(uri) || scanConflicts(model.getLinesContent()).hasMarkers) {
					return false;
				}
			}
			return true;
		} finally {
			reference.dispose();
		}
	}

	private _registerRemoteCommands(provider: TauriGitSCMProvider): void {
		const path = provider.rootUri.fsPath;
		const register = (id: string, operation: () => Promise<unknown>) => {
			this._register(CommandsRegistry.registerCommand(id, async () => {
				try {
					await operation();
				} catch (err) {
					this.notifications.error(String(err));
				} finally {
					await provider.refresh();
				}
			}));
		};
		register('git.fetch', () => invokeGit('git_fetch', { path }));
		register('git.pull', () => invokeGit('git_pull', { path }));
		register('git.sync', async () => {
			await invokeGit('git_pull', { path });
			await invokeGit('git_push', { path });
		});
		register('git.push', async () => {
			await provider.ensureInitialStatus();
			const target = provider.unpublishedBranch;
			if (!target) {
				return invokeGit('git_push', { path });
			}
			const { branch, remotes } = target;
			const remote = remotes.length === 1 ? remotes[0] : (await this.quickInputService.pick(
				remotes.map(label => ({ label })),
				{ placeHolder: localize('git.pickPublishRemote', 'Select a remote for branch "{0}"', branch) }
			))?.label;
			if (remote) {
				await invokeGit('git_run', { path, args: ['push', '--set-upstream', '--', remote, `refs/heads/${branch}`] });
			}
		});
	}

	private _registerCommitCommand(provider: TauriGitSCMProvider, rootPath: string): void {
		const commit = async (stageAll: boolean) => {
			await provider.ensureInitialStatus();
			if (provider.mergeGroup.resources.length) {
				this.notifications.warn(resolveFirst);
				return;
			}
			const message = provider.inputBoxTextModel.getValue();
			if (!message.trim() && !provider.mergeInProgress) {
				return;
			}
			try {
				if (stageAll) {
					await invokeGit('git_add', { path: rootPath, files: ['.'] });
				}
				const hash = await invokeGit<string>('git_commit', { path: rootPath, message });
				this.logService.info(`[TauriGit] Committed: ${hash}`);
				provider.inputBoxTextModel.setValue('');
				await provider.refresh();
			} catch (err) {
				this.logService.error('[TauriGit] commit failed', err);
				this.notifications.error(String(err));
			}
		};
		this._register(CommandsRegistry.registerCommand('git.commit', () => commit(false)));
		this._register(CommandsRegistry.registerCommand('git.commitAll', () => commit(true)));

		this._register(
			CommandsRegistry.registerCommand('git.stageAll', async () => {
				await provider.ensureInitialStatus();
				if (provider.mergeGroup.resources.length) {
					this.notifications.warn(resolveFirst);
					return;
				}
				try {
					await invokeGit('git_add', { path: rootPath, files: ['.'] });
					await provider.refresh();
				} catch (err) {
					this.logService.error('[TauriGit] stage all failed', err);
				}
			})
		);

		this._register(
			CommandsRegistry.registerCommand('git.refresh', async () => {
				await provider.refresh();
			})
		);

		this._register(
			CommandsRegistry.registerCommand('git.discardAll', async () => {
				try {
					const invoke = await getTauriInvoke();
					if (invoke) {
						await invoke('git_restore', {
							path: rootPath,
							files: ['.'],
							source: 'HEAD',
							staged: false,
							worktree: true
						});
						await invoke('git_clean', { path: rootPath, files: ['.'], dirs: true });
					}
					await provider.refresh();
				} catch (err) {
					this.logService.error('[TauriGit] discard all failed', err);
				}
			})
		);

		this._register(
			CommandsRegistry.registerCommand('git.openAllChanges', async (_accessor, group?: ISCMResourceGroup) => {
				await provider.ensureInitialStatus();
				for (const current of provider.groups) {
					if (group && group.id !== current.id) {
						continue;
					}
					for (const resource of current.resources) {
						await resource.open(false);
					}
				}
			})
		);

		// The SCM action runner expands folders to descendant resources. Use those
		// exact files so a folder action cannot stage unresolved merge siblings.
		const registerFolderAction = (id: string, group: 'changes' | 'staged', command: 'git_add' | 'git_reset') => {
			this._register(CommandsRegistry.registerCommand(id, async (_accessor, ...resources: ISCMResource[]) => {
				const files = new Set<string>();
				for (const resource of resources) {
					if (resource.resourceGroup.provider === provider && resource.resourceGroup.id === group) {
						files.add(resource.sourceUri.fsPath);
					}
				}
				if (!files.size) {
					return;
				}
				try {
					await invokeGit(command, { path: rootPath, files: [...files] });
					await provider.refresh();
				} catch (err) {
					this.notifications.error(String(err));
				}
			}));
		};
		registerFolderAction('git.stageFolder', 'changes', 'git_add');
		registerFolderAction('git.unstageFolder', 'staged', 'git_reset');
		this._register(CommandsRegistry.registerCommand('git.discardFolder', (accessor, ...resources: ISCMResource[]) =>
			this._discardFolderChanges(accessor.get(IDialogService), provider, resources)
		));

		this._register(
			CommandsRegistry.registerCommand('git.stageFile', async (_accessor, ...args: any[]) => {
				try {
					const resource = args[0];
					const uri = resource?.sourceUri ?? resource;
					if (uri?.fsPath) {
						await provider.ensureInitialStatus();
						if (provider.mergeGroup.resources.some(r => this.uriIdentityService.extUri.isEqual(r.sourceUri, uri)) &&
							!await this._saveResolution(uri)) {
							return;
						}
						await invokeGit('git_add', { path: rootPath, files: [uri.fsPath] });
						await provider.refresh();
					}
				} catch (err) {
					this.notifications.error(String(err));
				}
			})
		);

		this._register(
			CommandsRegistry.registerCommand('git.discardFile', async (_accessor, ...args: any[]) => {
				try {
					const resource = args[0];
					const uri: URI | undefined = resource?.sourceUri ?? resource;
					if (!uri?.fsPath) {
						return;
					}

					const status = (resource as any)?._status ?? '';
					const isUntracked = typeof status === 'string' && (status === 'untracked' || status.includes('?'));

					const relPath = uri.fsPath.startsWith(rootPath + '/')
						? uri.fsPath.substring(rootPath.length + 1)
						: uri.fsPath;

					const invoke = await getTauriInvoke();
					if (invoke) {
						if (isUntracked) {
							await invoke('git_clean', { path: rootPath, files: [relPath], dirs: false });
						} else {
							await invoke('git_restore', {
								path: rootPath,
								files: [relPath],
								source: null,
								staged: false,
								worktree: true
							});
						}
					}
					await provider.refresh();
				} catch (err) {
					console.error('[TauriGit] discard file failed', err);
				}
			})
		);

		this._register(
			CommandsRegistry.registerCommand('git.openFile', async (_accessor, ...args: any[]) => {
				try {
					const resource = args[0];
					const uri = resource?.sourceUri ?? resource;
					if (uri) {
						const commandService = (globalThis as any).__sidex_commandService;
						if (commandService) {
							const status = (resource as any)?._status;
							if (status && status !== 'untracked' && status !== 'added' && status !== 'deleted') {
								await commandService.executeCommand('git.openDiff', resource);
							} else {
								await commandService.executeCommand('vscode.open', uri);
							}
						}
					}
				} catch (err) {
					console.error('[TauriGit] open file failed', err);
				}
			})
		);

		this._register(
			CommandsRegistry.registerCommand('git.unstageFile', async (_accessor, ...args: any[]) => {
				try {
					const resource = args[0];
					const uri = resource?.sourceUri ?? resource;
					if (uri?.fsPath) {
						await invokeGit('git_reset', { path: rootPath, files: [uri.fsPath] });
						await provider.refresh();
					}
				} catch (err) {
					console.error('[TauriGit] unstage file failed', err);
				}
			})
		);

		this._register(
			CommandsRegistry.registerCommand('git.unstageAll', async () => {
				try {
					await invokeGit('git_reset', { path: rootPath, files: ['.'] });
					await provider.refresh();
				} catch (err) {
					console.error('[TauriGit] unstage all failed', err);
				}
			})
		);
	}
}

// Register git.init command globally so the "Initialize Repository" button works
CommandsRegistry.registerCommand('git.init', async () => {
	try {
		const invoke = await getTauriInvoke();
		if (!invoke) {
			return;
		}

		const { open } = await import('@tauri-apps/plugin-dialog');
		// Use the current workspace folder if available, otherwise ask
		const folders = (window as any).__sidex_workspaceFolders;
		let targetPath: string | undefined;

		if (folders && folders.length > 0) {
			targetPath = folders[0];
		} else {
			const selected = await open({ directory: true, title: 'Initialize Git Repository' });
			if (selected && typeof selected === 'string') {
				targetPath = selected;
			}
		}

		if (!targetPath) {
			return;
		}

		await invoke('git_init', { path: targetPath });
		console.log('[TauriGit] Repository initialized at', targetPath);

		// Reload to pick up the new git repo
		window.location.reload();
	} catch (err) {
		console.error('[TauriGit] git init failed:', err);
	}
});

CommandsRegistry.registerCommand('git.copyToClipboard', async (_accessor, content: string) => {
	if (typeof content !== 'string') {
		return;
	}
	try {
		await navigator.clipboard.writeText(content);
	} catch {
		console.error('[TauriGit] clipboard write failed');
	}
});

CommandsRegistry.registerCommand('git.openOnGitHub', async (_accessor, remoteUrl: string, hash: string) => {
	try {
		const match = remoteUrl.match(/github\.com[:/]([^/]+\/[^/.]+)/);
		if (!match) {
			return;
		}
		const commitUrl = `https://github.com/${match[1]}/commit/${hash}`;
		const openerService = (globalThis as any).__sidex_openerService;
		if (openerService) {
			await openerService.open(URI.parse(commitUrl), { openExternal: true });
		} else {
			window.open(commitUrl, '_blank');
		}
	} catch (err) {
		console.error('[TauriGit] open on GitHub failed:', err);
	}
});

registerWorkbenchContribution2(TauriGitContribution.ID, TauriGitContribution, WorkbenchPhase.BlockRestore);

// ─── Repository-level commands ──────────────────────────────────────────────

function getWorkspacePath(): string | undefined {
	const folders = (window as any).__sidex_workspaceFolders;
	return folders && folders.length > 0 ? folders[0] : undefined;
}

async function doGitClone(): Promise<void> {
	try {
		const quickInputService = (globalThis as any).__sidex_quickInputService;
		if (!quickInputService) {
			return;
		}

		const url = await quickInputService.input({
			placeHolder: 'Repository URL to clone (e.g. https://github.com/user/repo.git)'
		});
		if (!url) {
			return;
		}

		const { open } = await import('@tauri-apps/plugin-dialog');
		const dest = await open({ directory: true, title: 'Choose destination folder for clone' });
		if (!dest || typeof dest !== 'string') {
			return;
		}

		await invokeGit('git_clone', { url, path: dest });
		console.log('[TauriGit] cloned', url, 'to', dest);

		const newUrl = new URL(window.location.href);
		newUrl.searchParams.set('folder', URI.file(dest).toString());
		window.location.href = newUrl.toString();
	} catch (err) {
		console.error('[TauriGit] clone failed:', err);
	}
}

CommandsRegistry.registerCommand('git.clone', doGitClone);

type CheckoutAction = { ref: string } | 'create' | 'createFrom' | 'detach';

interface CheckoutItem extends IQuickPickItem {
	action: CheckoutAction;
}

async function pickCheckout(input: IQuickInputService, refs: GitCheckoutRef[]): Promise<CheckoutAction | undefined> {
	const items: QuickPickInput<CheckoutItem>[] = [
		{ label: '$(add) Create new branch...', action: 'create', alwaysShow: true },
		{ label: '$(add) Create new branch from...', action: 'createFrom', alwaysShow: true },
		{ label: '$(git-compare) Checkout detached...', action: 'detach', alwaysShow: true }
	];
	for (const [kind, label, icon] of [
		['local', 'branches', 'git-branch'],
		['remote', 'remote branches', 'cloud'],
		['tag', 'tags', 'tag']
	]) {
		const group = refs.filter(ref => ref.kind === kind);
		if (group.length) {
			items.push({ type: 'separator', label });
			for (const ref of group) {
				items.push({
					label: `$(${icon}) ${ref.name}`, description: ref.date,
					detail: [ref.author, ref.hash, ref.subject].filter(Boolean).join(' • '),
					action: { ref: ref.id }
				});
			}
		}
	}
	const picked = await input.pick<CheckoutItem>(items, {
		placeHolder: 'Select a branch or tag to checkout',
		matchOnDescription: true,
		matchOnDetail: true
	});
	return picked?.action;
}

async function runCheckout(accessor: ServicesAccessor, action?: CheckoutAction, rootPath?: string): Promise<void> {
	const input = accessor.get(IQuickInputService);
	const notifications = accessor.get(INotificationService);
	const provider = Array.from(accessor.get(ISCMService).repositories, repo => repo.provider)
		.find((p): p is TauriGitSCMProvider => p instanceof TauriGitSCMProvider && (!rootPath || p.rootUri.fsPath === rootPath));
	if (!provider) {
		notifications.warn(localize('git.checkout.noRepository', "No Git repository is available for checkout."));
		return;
	}

	try {
		const invoke = await getTauriInvoke();
		if (!invoke) {
			throw new Error('Git service unavailable');
		}
		const run = (args: string[]) => invoke('git_run', { path: provider.rootUri.fsPath, args }) as Promise<string>;
		let refs: GitCheckoutRef[] | undefined;
		if (!action) {
			refs = await listCheckoutRefs(run);
			action = await pickCheckout(input, refs);
			if (!action) {
				return;
			}
		}

		if (typeof action === 'object') {
			await checkoutRef(run, action.ref, refs);
		} else if (action === 'detach') {
			const ref = await input.input({ placeHolder: 'Commit hash, tag, or ref to checkout' });
			if (!ref) {
				return;
			}
			await run(['checkout', '--detach', validateCheckoutArgument(ref), '--']);
		} else {
			const base = action === 'createFrom' ? await input.input({ placeHolder: 'Base branch or commit' }) : undefined;
			if (action === 'createFrom' && !base) {
				return;
			}
			const name = await input.input({ placeHolder: 'New branch name' });
			if (!name) {
				return;
			}
			await run(['checkout', '-b', validateCheckoutArgument(name), ...(base ? [validateCheckoutArgument(base)] : []), '--']);
		}
		await provider.refresh();
	} catch (err) {
		notifications.error(localize('git.checkout.failed', "Git checkout failed: {0}", String(err)));
	}
}

CommandsRegistry.registerCommand('git.checkout', (accessor, ref?: string) =>
	runCheckout(accessor, typeof ref === 'string' ? { ref } : undefined));
CommandsRegistry.registerCommandAlias('git.checkoutTo', 'git.checkout');
CommandsRegistry.registerCommand('_git.checkout', (accessor, rootPath: string, ref: string, detached?: boolean) =>
	runCheckout(accessor, { ref: detached ? `refs/tags/${ref}` : ref }, rootPath));
CommandsRegistry.registerCommand('git.createBranch', accessor => runCheckout(accessor, 'create'));

CommandsRegistry.registerCommand('git.stash', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			await invoke('git_run', { path, args: ['stash'] });
			console.log('[TauriGit] stash complete');
		}
	} catch (err) {
		console.error('[TauriGit] stash failed:', err);
	}
});

CommandsRegistry.registerCommand('git.stashPop', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			await invoke('git_run', { path, args: ['stash', 'pop'] });
			console.log('[TauriGit] stash pop complete');
		}
	} catch (err) {
		console.error('[TauriGit] stash pop failed:', err);
	}
});

CommandsRegistry.registerCommand('git.stashPopLatest', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			await invoke('git_run', { path, args: ['stash', 'pop', 'stash@{0}'] });
			console.log('[TauriGit] stash pop latest complete');
		}
	} catch (err) {
		console.error('[TauriGit] stash pop latest failed:', err);
	}
});

CommandsRegistry.registerCommand('git.commitAmend', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			await invoke('git_run', { path, args: ['commit', '--amend', '--no-edit'] });
			console.log('[TauriGit] commit amend complete');
		}
	} catch (err) {
		console.error('[TauriGit] commit amend failed:', err);
	}
});

CommandsRegistry.registerCommand('git.commitAndPush', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			const message = (window as any).__sidex_scmInputValue?.() || '';
			if (!message.trim()) {
				return;
			}
			await invoke('git_run', { path, args: ['commit', '-m', message] });
			await invokeGit<string>('git_push', { path });
			console.log('[TauriGit] commit & push complete');
		}
	} catch (err) {
		console.error('[TauriGit] commit & push failed:', err);
	}
});

CommandsRegistry.registerCommand('git.commitAndSync', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			const message = (window as any).__sidex_scmInputValue?.() || '';
			if (!message.trim()) {
				return;
			}
			await invoke('git_run', { path, args: ['commit', '-m', message] });
			await invokeGit<string>('git_pull', { path });
			await invokeGit<string>('git_push', { path });
			console.log('[TauriGit] commit & sync complete');
		}
	} catch (err) {
		console.error('[TauriGit] commit & sync failed:', err);
	}
});

CommandsRegistry.registerCommand('git.addRemote', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	const name = window.prompt('Remote name:');
	if (!name) {
		return;
	}
	const url = window.prompt('Remote URL:');
	if (!url) {
		return;
	}
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			await invoke('git_run', { path, args: ['remote', 'add', name, url] });
			console.log('[TauriGit] added remote', name);
		}
	} catch (err) {
		console.error('[TauriGit] add remote failed:', err);
	}
});

CommandsRegistry.registerCommand('git.removeRemote', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	const name = window.prompt('Remote name to remove:');
	if (!name) {
		return;
	}
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			await invoke('git_run', { path, args: ['remote', 'remove', name] });
			console.log('[TauriGit] removed remote', name);
		}
	} catch (err) {
		console.error('[TauriGit] remove remote failed:', err);
	}
});

CommandsRegistry.registerCommand('git.createTag', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	const name = window.prompt('Tag name:');
	if (!name) {
		return;
	}
	const message = window.prompt('Tag message (leave empty for lightweight tag):');
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			const args = message ? ['tag', '-a', name, '-m', message] : ['tag', name];
			await invoke('git_run', { path, args });
			console.log('[TauriGit] created tag', name);
		}
	} catch (err) {
		console.error('[TauriGit] create tag failed:', err);
	}
});

CommandsRegistry.registerCommand('git.deleteTag', async () => {
	const path = getWorkspacePath();
	if (!path) {
		return;
	}
	const name = window.prompt('Tag name to delete:');
	if (!name) {
		return;
	}
	try {
		const invoke = await getTauriInvoke();
		if (invoke) {
			await invoke('git_run', { path, args: ['tag', '-d', name] });
			console.log('[TauriGit] deleted tag', name);
		}
	} catch (err) {
		console.error('[TauriGit] delete tag failed:', err);
	}
});

CommandsRegistry.registerCommand('git.showOutput', async () => {
	try {
		const commandService = (globalThis as any).__sidex_commandService;
		if (commandService) {
			await commandService.executeCommand('workbench.action.output.toggleOutput');
		}
	} catch (err) {
		console.error('[TauriGit] show output failed:', err);
	}
});

// ─── SCM Source Control ("...") menu items ──────────────────────────────────
// All menu registrations below are provided solely by the Rust-native
// TauriGit implementation — the Node.js extensions/git is disabled.

const SCMGitCommitMenu = new MenuId('SCMGitCommit');
const SCMGitChangesMenu = new MenuId('SCMGitChanges');
const SCMGitPullPushMenu = new MenuId('SCMGitPullPush');
const SCMGitBranchMenu = new MenuId('SCMGitBranch');
const SCMGitRemoteMenu = new MenuId('SCMGitRemote');
const SCMGitStashMenu = new MenuId('SCMGitStash');
const SCMGitTagsMenu = new MenuId('SCMGitTags');
const SCMRepoViewSortMenu = new MenuId('SCMRepoViewSort');

// View & Sort submenu
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	title: 'View & Sort',
	submenu: SCMRepoViewSortMenu,
	group: '0_view&sort',
	order: 1
});
MenuRegistry.appendMenuItem(SCMRepoViewSortMenu, {
	command: { id: 'workbench.scm.action.setListViewMode', title: 'View as List' },
	group: '1_viewmode',
	order: 1
});
MenuRegistry.appendMenuItem(SCMRepoViewSortMenu, {
	command: { id: 'workbench.scm.action.setTreeViewMode', title: 'View as Tree' },
	group: '1_viewmode',
	order: 2
});

// Quick actions
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	command: { id: 'git.pull', title: 'Pull' },
	group: '1_header',
	order: 1
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	command: { id: 'git.push', title: 'Push' },
	group: '1_header',
	order: 2
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	command: { id: 'git.clone', title: 'Clone...' },
	group: '1_header',
	order: 3
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	command: { id: 'git.checkoutTo', title: 'Checkout to...' },
	group: '1_header',
	order: 4
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	command: { id: 'git.fetch', title: 'Fetch' },
	group: '1_header',
	order: 5
});

// Submenus
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	title: 'Commit',
	submenu: SCMGitCommitMenu,
	group: '2_main',
	order: 1
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	title: 'Changes',
	submenu: SCMGitChangesMenu,
	group: '2_main',
	order: 2
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	title: 'Pull, Push',
	submenu: SCMGitPullPushMenu,
	group: '2_main',
	order: 3
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	title: 'Branch',
	submenu: SCMGitBranchMenu,
	group: '2_main',
	order: 4
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	title: 'Remote',
	submenu: SCMGitRemoteMenu,
	group: '2_main',
	order: 5
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	title: 'Stash',
	submenu: SCMGitStashMenu,
	group: '2_main',
	order: 6
});
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	title: 'Tags',
	submenu: SCMGitTagsMenu,
	group: '2_main',
	order: 7
});

// Footer
MenuRegistry.appendMenuItem(MenuId.SCMSourceControlInline, {
	command: { id: 'git.showOutput', title: 'Show Git Output' },
	group: '3_footer',
	order: 1
});

// Navigation toolbar buttons (SCM title bar)
MenuRegistry.appendMenuItem(MenuId.SCMTitle, {
	command: { id: 'git.commit', title: 'Commit', icon: ThemeIcon.fromId('check') },
	group: 'navigation',
	order: 1
});
MenuRegistry.appendMenuItem(MenuId.SCMTitle, {
	command: { id: 'git.refresh', title: 'Refresh', icon: ThemeIcon.fromId('refresh') },
	group: 'navigation',
	order: 2
});

// Graph view toolbar buttons
MenuRegistry.appendMenuItem(MenuId.SCMHistoryTitle, {
	command: { id: 'git.fetch', title: 'Fetch', icon: ThemeIcon.fromId('git-fetch') },
	group: 'navigation',
	order: 3
});
MenuRegistry.appendMenuItem(MenuId.SCMHistoryTitle, {
	command: { id: 'git.pull', title: 'Pull', icon: ThemeIcon.fromId('repo-pull') },
	group: 'navigation',
	order: 4
});
MenuRegistry.appendMenuItem(MenuId.SCMHistoryTitle, {
	command: { id: 'git.push', title: 'Push', icon: ThemeIcon.fromId('repo-push') },
	group: 'navigation',
	order: 5
});

// ─── Commit submenu items ───────────────────────────────────────────────────
MenuRegistry.appendMenuItem(SCMGitCommitMenu, {
	command: { id: 'git.commit', title: 'Commit' },
	group: '1_commit',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitCommitMenu, {
	command: { id: 'git.commitAll', title: 'Commit All' },
	group: '1_commit',
	order: 2
});
MenuRegistry.appendMenuItem(SCMGitCommitMenu, {
	command: { id: 'git.commitAmend', title: 'Commit (Amend)' },
	group: '2_amend',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitCommitMenu, {
	command: { id: 'git.commitAndPush', title: 'Commit & Push' },
	group: '3_commitpush',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitCommitMenu, {
	command: { id: 'git.commitAndSync', title: 'Commit & Sync' },
	group: '3_commitpush',
	order: 2
});

// ─── Changes submenu items ──────────────────────────────────────────────────
MenuRegistry.appendMenuItem(SCMGitChangesMenu, {
	command: { id: 'git.stageAll', title: 'Stage All Changes' },
	group: 'changes',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitChangesMenu, {
	command: { id: 'git.unstageAll', title: 'Unstage All Changes' },
	group: 'changes',
	order: 2
});
MenuRegistry.appendMenuItem(SCMGitChangesMenu, {
	command: { id: 'git.discardAll', title: 'Discard All Changes' },
	group: 'changes',
	order: 3
});

// ─── Pull, Push submenu items ───────────────────────────────────────────────
MenuRegistry.appendMenuItem(SCMGitPullPushMenu, {
	command: { id: 'git.sync', title: 'Sync' },
	group: '1_sync',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitPullPushMenu, {
	command: { id: 'git.pull', title: 'Pull' },
	group: '2_pull',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitPullPushMenu, {
	command: { id: 'git.push', title: 'Push' },
	group: '3_push',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitPullPushMenu, {
	command: { id: 'git.fetch', title: 'Fetch' },
	group: '4_fetch',
	order: 1
});

// ─── Branch submenu items ───────────────────────────────────────────────────
MenuRegistry.appendMenuItem(SCMGitBranchMenu, {
	command: { id: 'git.createBranch', title: 'Create Branch...' },
	group: '1_branch',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitBranchMenu, {
	command: { id: 'git.checkoutTo', title: 'Checkout to...' },
	group: '1_branch',
	order: 2
});

// ─── Stash submenu items ────────────────────────────────────────────────────
MenuRegistry.appendMenuItem(SCMGitStashMenu, {
	command: { id: 'git.stash', title: 'Stash' },
	group: '1_stash',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitStashMenu, {
	command: { id: 'git.stashPopLatest', title: 'Pop Latest Stash' },
	group: '2_pop',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitStashMenu, {
	command: { id: 'git.stashPop', title: 'Pop Stash...' },
	group: '2_pop',
	order: 2
});

// ─── Remote submenu items ───────────────────────────────────────────────────
MenuRegistry.appendMenuItem(SCMGitRemoteMenu, {
	command: { id: 'git.addRemote', title: 'Add Remote...' },
	group: 'remote',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitRemoteMenu, {
	command: { id: 'git.removeRemote', title: 'Remove Remote...' },
	group: 'remote',
	order: 2
});

// ─── Tags submenu items ─────────────────────────────────────────────────────
MenuRegistry.appendMenuItem(SCMGitTagsMenu, {
	command: { id: 'git.createTag', title: 'Create Tag...' },
	group: 'tags',
	order: 1
});
MenuRegistry.appendMenuItem(SCMGitTagsMenu, {
	command: { id: 'git.deleteTag', title: 'Delete Tag...' },
	group: 'tags',
	order: 2
});

// Buttons on the "Changes" group header
MenuRegistry.appendMenuItem(MenuId.SCMResourceGroupContext, {
	command: { id: 'git.stageAll', title: 'Stage All Changes', icon: ThemeIcon.fromId('add') },
	group: 'inline',
	order: 3,
	when: ContextKeyExpr.equals('scmResourceGroup', 'changes')
});

MenuRegistry.appendMenuItem(MenuId.SCMResourceGroupContext, {
	command: { id: 'git.discardAll', title: 'Discard All Changes', icon: ThemeIcon.fromId('discard') },
	group: 'inline',
	order: 2,
	when: ContextKeyExpr.equals('scmResourceGroup', 'changes')
});

MenuRegistry.appendMenuItem(MenuId.SCMResourceGroupContext, {
	command: { id: 'git.openAllChanges', title: 'Open Changes', icon: ThemeIcon.fromId('diff-multiple') },
	group: 'inline',
	order: 1,
	when: ContextKeyExpr.equals('scmResourceGroup', 'changes')
});

// Buttons on the "Staged Changes" group header
MenuRegistry.appendMenuItem(MenuId.SCMResourceGroupContext, {
	command: { id: 'git.unstageAll', title: 'Unstage All Changes', icon: ThemeIcon.fromId('remove') },
	group: 'inline',
	order: 2,
	when: ContextKeyExpr.equals('scmResourceGroup', 'staged')
});

MenuRegistry.appendMenuItem(MenuId.SCMResourceGroupContext, {
	command: { id: 'git.openAllChanges', title: 'Open Staged Changes', icon: ThemeIcon.fromId('diff-multiple') },
	group: 'inline',
	order: 1,
	when: ContextKeyExpr.equals('scmResourceGroup', 'staged')
});

// Both compact paths and ordinary folders use the SCM folder menu.
const gitChangesFolder = ContextKeyExpr.and(ContextKeyExpr.equals('scmProvider', 'git'), ContextKeyExpr.equals('scmResourceGroup', 'changes'));
for (const group of ['inline', '1_modification']) {
	MenuRegistry.appendMenuItem(MenuId.SCMResourceFolderContext, {
		command: { id: 'git.discardFolder', title: localize('git.discardChanges', 'Discard Changes'), icon: ThemeIcon.fromId('discard') },
		group,
		order: 2,
		when: gitChangesFolder
	});
}

MenuRegistry.appendMenuItem(MenuId.SCMResourceFolderContext, {
	command: { id: 'git.stageFolder', title: localize('git.stageFolder', 'Stage Changes'), icon: ThemeIcon.fromId('add') },
	group: 'inline',
	order: 3,
	when: gitChangesFolder
});

MenuRegistry.appendMenuItem(MenuId.SCMResourceFolderContext, {
	command: { id: 'git.unstageFolder', title: localize('git.unstageFolder', 'Unstage Changes'), icon: ThemeIcon.fromId('remove') },
	group: 'inline',
	when: ContextKeyExpr.and(ContextKeyExpr.equals('scmProvider', 'git'), ContextKeyExpr.equals('scmResourceGroup', 'staged'))
});

// Register buttons on individual changed files (stage, discard, open)
MenuRegistry.appendMenuItem(MenuId.SCMResourceContext, {
	command: { id: 'git.stageFile', title: localize('git.markResolved', 'Mark as Resolved'), icon: ThemeIcon.fromId('check') },
	group: 'inline',
	order: 2,
	when: ContextKeyExpr.equals('scmResourceGroup', 'merge')
});
// Buttons on unstaged files: Open File, Discard, Stage
MenuRegistry.appendMenuItem(MenuId.SCMResourceContext, {
	command: { id: 'git.stageFile', title: 'Stage Changes', icon: ThemeIcon.fromId('add') },
	group: 'inline',
	order: 3,
	when: ContextKeyExpr.equals('scmResourceGroup', 'changes')
});

MenuRegistry.appendMenuItem(MenuId.SCMResourceContext, {
	command: { id: 'git.discardFile', title: 'Discard Changes', icon: ThemeIcon.fromId('discard') },
	group: 'inline',
	order: 2,
	when: ContextKeyExpr.equals('scmResourceGroup', 'changes')
});

MenuRegistry.appendMenuItem(MenuId.SCMResourceContext, {
	command: { id: 'git.openFile', title: 'Open File', icon: ThemeIcon.fromId('go-to-file') },
	group: 'inline',
	order: 1
});

// Buttons on staged files: Open File, Open Change, Unstage
MenuRegistry.appendMenuItem(MenuId.SCMResourceContext, {
	command: { id: 'git.unstageFile', title: 'Unstage Changes', icon: ThemeIcon.fromId('remove') },
	group: 'inline',
	order: 3,
	when: ContextKeyExpr.equals('scmResourceGroup', 'staged')
});

MenuRegistry.appendMenuItem(MenuId.SCMResourceContext, {
	command: { id: 'git.openChange', title: 'Open Change', icon: ThemeIcon.fromId('git-compare') },
	group: 'inline',
	order: 1,
	when: ContextKeyExpr.equals('scmResourceGroup', 'staged')
});
