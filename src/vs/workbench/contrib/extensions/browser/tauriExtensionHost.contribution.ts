import { workspaceStartup } from '../../../../platform/files/browser/workspaceStartup.js';
import { runtimeErrors } from '../../../../../runtime-errors.js';
import { localize } from '../../../../nls.js';
import { modulePathAtPosition } from '../../../../editor/common/core/modulePathAt.js';
import { importedBinding, offlineModule } from './offlineDefinition.js';
import { FileOperation, IFileService } from '../../../../platform/files/common/files.js';
import { IWorkingCopyFileService, type SourceTargetPair } from '../../../services/workingCopy/common/workingCopyFileService.js';
import { decodeBase64 } from '../../../../base/common/buffer.js';
import { language } from '../../../../base/common/platform.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { startupSpan } from '../../../../../startup-log.js';
import { DeferredPromise, raceCancellation, raceTimeout, Sequencer, SequencerByKey } from '../../../../base/common/async.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { DisposableMap, Disposable, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import type { IWorkbenchContribution } from '../../../common/contributions.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { IMarkerService, MarkerSeverity } from '../../../../platform/markers/common/markers.js';
import type { IMarkerData } from '../../../../platform/markers/common/markers.js';
import { IBulkEditService, ResourceFileEdit, ResourceTextEdit } from '../../../../editor/browser/services/bulkEditService.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ConfigurationScope, Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { columnToEditorGroup, editorGroupToColumn } from '../../../services/editor/common/editorGroupColumn.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IUserActivityService } from '../../../services/userActivity/common/userActivityService.js';
import { WorkbenchProviders, type ProviderEvent } from './workbenchProviders.js';
import { notebookRenderers } from '../../notebook/browser/notebookRenderers.js';
import { IEnvironmentVariableService } from '../../terminal/common/environmentVariable.js';
import { DesktopTerminalBridge } from './desktopTerminalBridge.js';
import { ExtensionExecutionBridge } from './extensionExecutionBridge.js';
import { ExtensionEditorTabs } from './extensionEditorTabs.js';
import { ExtensionQuickInputs } from './tauriExtensionQuickInput.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { ILanguageConfigurationService } from '../../../../editor/common/languages/languageConfigurationRegistry.js';
import type { LanguageConfiguration } from '../../../../editor/common/languages/languageConfiguration.js';
import { IWorkspaceContextService, WorkbenchState } from '../../../../platform/workspace/common/workspace.js';
import { ILabelService } from '../../../../platform/label/common/label.js';
import { IWorkspaceEditingService } from '../../../services/workspaces/common/workspaceEditing.js';
import { IStatusbarService, StatusbarAlignment } from '../../../services/statusbar/browser/statusbar.js';
import type { IStatusbarEntryAccessor } from '../../../services/statusbar/browser/statusbar.js';
import { EndOfLineSequence, type ITextModel } from '../../../../editor/common/model.js';
import { EditorOption, cursorStyleToString } from '../../../../editor/common/config/editorOptions.js';
import { ILanguageStatus, ILanguageStatusService } from '../../../services/languageStatus/common/languageStatusService.js';
import { reportFormatDetails } from '../../../../editor/contrib/format/browser/formatLog.js';
import { SnippetController2 } from '../../../../editor/contrib/snippet/browser/snippetController2.js';
import type { Position } from '../../../../editor/common/core/position.js';
import type { CancellationToken as _CancellationToken } from '../../../../base/common/cancellation.js';
import type {
	CompletionContext,
	CompletionItem,
	CompletionList,
	Hover,
	Location,
	LocationLink,
	DocumentSymbol,
	CodeActionList,
	CodeLensList,
	FormattingOptions,
	TextEdit,
	SignatureHelpResult,
	DocumentHighlight,
	WorkspaceEdit,
	Rejection,
	RenameLocation,
	FoldingRange,
	InlayHintList,
	IWorkspaceTextEdit,
	ILinksList,
	IColorInformation,
	IColorPresentation as _IColorPresentation,
	SelectionRange,
	SemanticTokens,
	SemanticTokensLegend,
} from '../../../../editor/common/languages.js';
import {
	CompletionItemKind,
	CompletionItemInsertTextRule,
	DocumentHighlightKind,
	FoldingRangeKind,
	SymbolKind,
} from '../../../../editor/common/languages.js';
import type { LanguageSelector } from '../../../../editor/common/languageSelector.js';
import { URI, type UriComponents } from '../../../../base/common/uri.js';
import { Range } from '../../../../editor/common/core/range.js';
import {
	bootstrapExtensionPlatform,
	restartExtensionPlatform,
	wasmSyncDocument,
	wasmApplyDocumentChanges,
	wasmCloseDocument,
	wasmSyncWorkspaceFolders,
	wasmProvideCompletionAll,
	wasmProvideHoverAll,
	wasmProvideDefinitionAll,
	wasmProvideReferencesAll,
	wasmProvideDocumentSymbolsAll,
	wasmProvideFormattingAll,
	wasmTypescriptDiagnostics,
	wasmNativeProvider,
	type IExtensionPlatformBootstrap,
	type IExtensionPlatformStatus,
	type IExtensionManifestSummary,
} from './extensionPlatformClient.js';
import { ProviderRequestQueue } from './providerRequestQueue.js';
import { DocumentSyncQueue } from './documentSyncQueue.js';
import { emit, listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { readEnabledExtensions, type IProfileExtension } from './desktopExtensionCatalog.js';
import { ITerminalService, ITerminalGroupService, type ITerminalInstance } from '../../terminal/browser/terminal.js';
import { INotificationService, NotificationPriority, Severity as _Severity } from '../../../../platform/notification/common/notification.js';
import { IProgressService, ProgressLocation } from '../../../../platform/progress/common/progress.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IDebugService, type IConfig } from '../../debug/common/debug.js';
import { IDialogService, IFileDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { IWebviewWorkbenchService } from '../../webviewPanel/browser/webviewWorkbenchService.js';
import type { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IClipboardService } from '../../../../platform/clipboard/common/clipboardService.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { VSDataTransfer, createFileDataTransferItem, createStringDataTransferItem } from '../../../../base/common/dataTransfer.js';
import { ResolvableTreeItem, Extensions as ViewExtensions, type IViewsRegistry, type ITreeViewDescriptor, type IRevealOptions, type ITreeItem as _ITreeItem } from '../../../common/views.js';
import { TreeView, TreeViewPane } from '../../../browser/parts/views/treeView.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IWorkbenchExtensionEnablementService, IWorkbenchExtensionManagementService } from '../../../services/extensionManagement/common/extensionManagement.js';
import type { DidUninstallExtensionEvent, InstallExtensionResult, IGalleryExtension } from '../../../../platform/extensionManagement/common/extensionManagement.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IWebviewViewService, type WebviewView } from '../../webviewView/browser/webviewViewService.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { IURLService } from '../../../../platform/url/common/url.js';
import { IExtensionUrlHandler } from '../../../services/extensions/browser/extensionUrlHandler.js';
import { ITerminalProfileService } from '../../terminal/common/terminal.js';
import { IWebviewService, type WebviewContentOptions } from '../../webview/browser/webview.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { RedoCommand, UndoCommand } from '../../../../editor/browser/editorExtensions.js';
import { getCodeEditor, type ICodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { registerTypescriptCallHierarchy } from './typescriptCallHierarchy.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { registerTransferFile, resolveTransferFile } from './desktopTransferProviders.js';
import { LanguageProviderChanges, registerDesktopLanguageProvider } from './desktopLanguageProviders.js';
import { IOutputService } from '../../../services/output/common/output.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { DesktopExtensionOutput } from './tauriExtensionOutput.js';



function modelToParams(model: ITextModel, position: Position) {
	return {
		uri: model.uri.toString(),
		languageId: model.getLanguageId(),
		version: model.getVersionId(),
		position: { line: position.lineNumber - 1, character: position.column - 1 },
	};
}

function toVscPosition(pos: { line: number; character: number }): { lineNumber: number; column: number } {
	return { lineNumber: pos.line + 1, column: pos.character + 1 };
}

function toVscRange(r: { start: { line: number; character: number }; end: { line: number; character: number } }) {
	return {
		startLineNumber: r.start.line + 1,
		startColumn: r.start.character + 1,
		endLineNumber: r.end.line + 1,
		endColumn: r.end.character + 1,
	};
}

function isWireRange(r: any): boolean {
	const valid = (p: any) => p && Number.isSafeInteger(p.line) && p.line >= 0 && Number.isSafeInteger(p.character) && p.character >= 0;
	return !!(r && valid(r.start) && valid(r.end) && (r.end.line > r.start.line || (r.end.line === r.start.line && r.end.character >= r.start.character)));
}

function isSyncedModelScheme(scheme: string): boolean {
	return scheme === 'file' || scheme === 'vscode-file';
}

function isTypeScriptModel(model: ITextModel): boolean {
	return model.uri.scheme === 'file' && ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'].includes(model.getLanguageId());
}

function sanitizeForExtHost(text: string): string {
	return text
		.replace(/\u00a0/g, ' ')
		.replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
}



interface HandshakeMessage {
	type: 'sidex:handshake';
	connectionToken: string;
	reconnectionToken: string;
	extensionCount: number;
	extensions: { id: string; name: string; commands?: string[] }[];
}

interface ProviderRegistration {
	selector: unknown;
	metadata?: Record<string, unknown>;
	extensionId?: string;
	displayName?: string;
	providerId?: number;
	documentWide?: boolean;
	supportsRanges?: boolean;
}

type ProviderCapabilities = Record<string, Array<unknown[] | ProviderRegistration>>;

interface WindowRegistrations {
	workbenchProviders?: ProviderEvent[];
	executionRegistrations?: Record<string, unknown>[];
	statusBarItems?: { id: string; text: string; alignment: number; priority: number }[];
	fileWatches?: { watcherId: number; paths: string[]; pattern: string; recursive: boolean }[];
	languageConfigurations?: { language: string; configuration: unknown }[];
	languageStatusItems?: ILanguageStatus[];
	outputChannels?: Parameters<DesktopExtensionOutput['restore']>[0];
	decorationTypes?: { key: string; options: unknown }[];
}

interface ExtensionFileWatch {
	nativeId?: number;
	pendingSocket?: WebSocket;
}

class TauriExtensionHostContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.tauriExtensionHost';

	private _workbenchProviders?: WorkbenchProviders;
	private _executionBridge?: ExtensionExecutionBridge;
	private _terminalBridge?: DesktopTerminalBridge;
	private _ws: WebSocket | undefined;
	private _port: number | undefined;
	private _msgId = 0;
	private _reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private _reconnectAttempts = 0;
	private _pendingCallbacks = new Map<number, {
		resolve: (v: unknown) => void;
		reject: (e: Error) => void;
		timeoutHandle: ReturnType<typeof setTimeout>;
		type: string;
	}>();
	private _connected = false;
	private _handshakeSeen = false;
	private _workerReady = false;
	private _workerReadySince = 0;
	private _desktopRestart: Promise<void> | undefined;
	private _restartedSessionId: string | undefined;
	private _restartWorkerReady: DeferredPromise<boolean> | undefined;
	private readonly _catalogQueue = new Sequencer();
	private _profileExtensions: IProfileExtension[] = [];
	private _catalogRefreshFailed = false;
	private _switchingCatalog = false;
	private readonly _pendingInstalledExtensions = new Map<string, InstallExtensionResult>();
	private _handshakeTimer: ReturnType<typeof setTimeout> | undefined;
	private readonly _virtualRefreshes = new WeakMap<ITextModel, object>();
	private readonly _virtualDocuments = this._register(new DisposableMap<string>());
	private readonly _providerChanges = this._register(new LanguageProviderChanges());
	private _providerRegistrations = new Map<string, IDisposable[]>();
	private readonly _providerRequestQueue = new ProviderRequestQueue();
	private _documentsSyncInitialized = false;
	private _activeEditorSyncInitialized = false;
	private _tabGroups: ExtensionEditorTabs | undefined;
	private _quickInputs: ExtensionQuickInputs | undefined;
	private _extensionOutput?: DesktopExtensionOutput;
	private _updateTrackedEditors: (() => void) | undefined;
	private _initialEditorsDeltaSent = false;
	private _trackedEditors = new Map<string, { editor: ICodeEditor; uri: string; listeners: IDisposable[] }>();
	private _activeTrackedEditorId: string | null = null;
	private _decorationTypes = new Map<string, IDisposable>();
	private _modelContentListeners = new Map<string, IDisposable>();
	private readonly _hostDocumentVersions = new Map<string, number>();
	private _tauriWatchListenerPromise: Promise<void> | undefined;
	private _completionColdStart = true;
	private _failureBurstLog = new Map<string, number>();

	private _bootstrapExtensions: IExtensionManifestSummary[] = [];
	private _statusBarItems = new Map<string, IStatusbarEntryAccessor>();
	private readonly _languageStatusItems = this._register(new DisposableMap<string, IDisposable>());
	private _webviewPanels = new Map<string, WebviewInput>();
	private readonly _appLanguage = language;
	private _customDocumentCommands = false;
	private _restoringCustomEditors = new WeakSet<WebviewInput>();
	private _treeViews = new Map<string, TreeView>();
	private readonly _treeDataProviders = new Map<string, { tree: TreeView; socket?: WebSocket; listeners: IDisposable[]; items: Map<string, _ITreeItem> }>();
	private _registeredCommands = new Map<string, IDisposable>();
	private _webviewViewDisposables = new Map<string, IDisposable>();
	private readonly _webviewViewsToRestore = new Set<string>();

	constructor(
		@IFileService private readonly fileService: IFileService,
		@ILogService private readonly logService: ILogService,
		@ILanguageService private readonly languageService: ILanguageService,
		@ILanguageStatusService private readonly languageStatusService: ILanguageStatusService,
		@ILanguageFeaturesService private readonly languageFeatures: ILanguageFeaturesService,
		@ITextModelService private readonly textModelResolver: ITextModelService,
		@IModelService private readonly modelService: IModelService,
		@IMarkerService private readonly markerService: IMarkerService,
		@IBulkEditService private readonly bulkEditService: IBulkEditService,
		@IEditorService private readonly editorService: IEditorService,
		@IEditorGroupsService private readonly editorGroupsService: IEditorGroupsService,
		@IUserActivityService private readonly userActivityService: IUserActivityService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
		@ILanguageConfigurationService private readonly langConfigService: ILanguageConfigurationService,
		@IEnvironmentVariableService private readonly environmentVariableService: IEnvironmentVariableService,
		@IThemeService private readonly themeService: IThemeService,
		@IWorkspaceTrustManagementService private readonly workspaceTrustManagementService: IWorkspaceTrustManagementService,
		@IUserDataProfileService private readonly userDataProfileService: IUserDataProfileService,
		@IWorkspaceContextService private readonly workspaceContextService: IWorkspaceContextService,
		@IStatusbarService private readonly statusbarService: IStatusbarService,
		@ITerminalService private readonly terminalService: ITerminalService,
		@ITerminalGroupService private readonly terminalGroupService: ITerminalGroupService,
		@INotificationService private readonly notificationService: INotificationService,
		@IDialogService private readonly dialogService: IDialogService,
		@IProgressService private readonly progressService: IProgressService,
		@IOpenerService private readonly openerService: IOpenerService,
		@IDebugService private readonly debugService: IDebugService,
		@IFileDialogService private readonly fileDialogService: IFileDialogService,
		@ITextFileService private readonly textFileService: ITextFileService,
		@IWorkingCopyFileService private readonly workingCopyFileService: IWorkingCopyFileService,
		@IWebviewWorkbenchService private readonly webviewWorkbenchService: IWebviewWorkbenchService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
		@ICommandService private readonly commandService: ICommandService,
		@IWorkbenchExtensionEnablementService private readonly extensionEnablementService: IWorkbenchExtensionEnablementService,
		@IWorkbenchExtensionManagementService private readonly extensionManagementService: IWorkbenchExtensionManagementService,
		@IWebviewViewService private readonly webviewViewService: IWebviewViewService,
		@IWebviewService private readonly webviewService: IWebviewService,
		@ICodeEditorService private readonly codeEditorService: ICodeEditorService,
	) {
		super();
		this._init();
	}

	private async _readProfileExtensions(): Promise<IProfileExtension[]> {
		try {
			return await readEnabledExtensions(this.extensionManagementService, this.extensionEnablementService);
		} catch (error) {
			this.logService.error('[ExtHost] Cannot read enabled extensions, leaving desktop extensions inactive', error);
			return [];
		}
	}

	private async _bootstrapCurrentProfile(): Promise<IExtensionPlatformBootstrap> {
		this._profileExtensions = await this._readProfileExtensions();
		return bootstrapExtensionPlatform(this._profileExtensions);
	}

	private _refreshCatalog(force = false): Promise<void> {
		return this._catalogQueue.queue(async () => {
			const next = await this._readProfileExtensions();
			const changed = JSON.stringify(next) !== JSON.stringify(this._profileExtensions);
			if (this._store.isDisposed || (!force && !changed && !this._catalogRefreshFailed)) {
				return;
			}
			if (changed) {
				// Another window may still need the old worker. Detach this
				// window before waiting for a replacement, including on failure.
				this._replaceHostConnection();
				this._restartedSessionId = undefined;
				this._profileExtensions = next;
				for (const [key, result] of this._pendingInstalledExtensions) {
					if (!next.some(entry => entry.id === key && entry.version === result.local?.manifest.version &&
						entry.path === result.local?.location.fsPath)) {
						this._pendingInstalledExtensions.delete(key);
					}
				}
			}
			this._switchingCatalog = changed;
			try {
				await this._restartDesktopHost();
				this._catalogRefreshFailed = false;
			} catch (error) {
				this._catalogRefreshFailed = true;
				throw error;
			} finally {
				this._switchingCatalog = false;
			}
		});
	}

	private async _init(): Promise<void> {
		if ((globalThis as any).__SIDEX_TAURI__ !== true) {
			return;
		}
		this._tabGroups = this._register(new ExtensionEditorTabs(this.editorGroupsService, this.editorService, params => {
			this._send({ type: 'tabGroupsChanged', params: { ...params, focused: document.hasFocus(), active: this.userActivityService.isActive } });
		}));
		const syncTabs = () => this._tabGroups?.sync(true);
		window.addEventListener('focus', syncTabs);
		window.addEventListener('blur', syncTabs);
		this._register(toDisposable(() => {
			window.removeEventListener('focus', syncTabs);
			window.removeEventListener('blur', syncTabs);
		}));
		this._register(this.userActivityService.onDidChangeIsActive(syncTabs));
		this._registerWorkspaceParticipants();
		const viewModel = this.debugService.getViewModel();
		const sendFocus = () => {
			const thread = viewModel.focusedThread;
			const session = thread?.session;
			this._send({ id: this._nextId(), type: 'debugFocus', params: {
				session: session && { id: session.getId(), name: session.name, type: session.configuration.type },
				threadId: thread?.threadId, frameId: viewModel.focusedStackFrame?.frameId
			} });
		};
		this._register(viewModel.onDidFocusThread(sendFocus));
		this._register(viewModel.onDidFocusStackFrame(sendFocus));
		this._register(CommandsRegistry.registerCommand('_sidex.extHost.restart', () =>
			this.progressService.withProgress({
				location: ProgressLocation.Window,
				title: localize('restartSideXExtensionHost', 'Restarting Extension Host…'),
			}, () => this._refreshCatalog(true))));
		const closeOnUnload = () => {
			const socket = this._ws;
			this._ws = undefined;
			socket?.close(1000, 'page-unload');
		};
		window.addEventListener('beforeunload', closeOnUnload, { once: true });
		this._register(toDisposable(() => window.removeEventListener('beforeunload', closeOnUnload)));
		void listen<IExtensionPlatformStatus>('sidex-js-extension-host-restarted', ({ payload }) => {
			if (!this._switchingCatalog) { this._acceptRestartedHost(payload); }
		}).then(unlisten => this._register(toDisposable(unlisten)), error => {
			this.logService.warn('[ExtHost] Could not listen for shared host restarts', error);
		});
		this._register(CommandsRegistry.registerCommand('_sidex.extHost.executeTreeItem', (_accessor, viewId: string, handle: string) =>
			this._request('executeTreeItem', { viewId, handle })));
		// Each window re-reads its own profile. Never trust an install event
		// from a different profile as permission to execute an extension.
		const refresh = () => this._refreshCatalog().catch(error => {
			this.logService.error('[ExtHost] Could not refresh the enabled extension catalog', error);
		});
		const origin = generateUuid();
		const changed = () => {
			void emit('sidex-extension-catalog-changed', origin).catch(error => this.logService.warn('[ExtHost] Catalog notification failed', error));
			return refresh();
		};
		void listen<string>('sidex-extension-catalog-changed', ({ payload }) => { if (payload !== origin) { void refresh(); } })
			.then(unlisten => this._register(toDisposable(unlisten)), error => this.logService.warn('[ExtHost] Catalog listener failed', error));
		this._register(this.extensionEnablementService.onEnablementChanged(() => void changed()));
		this._register(this.extensionManagementService.onDidChangeProfile(() => void refresh()));
		this._register(this.extensionManagementService.onDidInstallExtensions(results => {
			void changed().then(() => {
				for (const result of results) {
					const local = result.local;
					if (local?.location.scheme === 'file' && !result.error && this._profileExtensions.some(entry =>
						entry.id === result.identifier.id.toLowerCase() && entry.version === local.manifest.version && entry.path === local.location.fsPath)) {
						void this._hotLoadInstalledExtension(result);
					}
				}
			});
		}));
		this._register(this.extensionManagementService.onDidUninstallExtension(event => {
			if (!event.error) {
				void changed();
				void this._removeUninstalledExtension(event);
			}
		}));
		const started = Date.now();
		let stage = 'workspace-sync';
		this.logService.info('[ExtHost] platform bootstrap started');
		const pending = setTimeout(() => {
			this.logService.warn(`[ExtHost] platform bootstrap still pending stage=${stage} elapsed_ms=${Date.now() - started}`);
		}, 15000);
		try {
			// Navigation must not wait for the JS extension host to start.
			void this._listenForWasmLoad();
			this._syncDocumentsToWasm();
			await this._syncWasmWorkspaceFolders();
			this._registerWasmProviders();
			stage = 'native-bootstrap';
			this.logService.info('[ExtHost] requesting native bootstrap');
			const bootstrapExtensionPlatform = () => this._catalogQueue.queue(() => this._bootstrapCurrentProfile());
			const bootstrap = await bootstrapExtensionPlatform();
			this.logService.info(`[ExtHost] platform bootstrap complete js_transport=${bootstrap.transport.kind} elapsed_ms=${Date.now() - started}`);
			stage = 'apply-bootstrap';
			this._applyBootstrap(bootstrap);
			if (!this._restartedSessionId) {
				if (bootstrap.transport.endpoint) {
					this._connect(bootstrap.transport.endpoint);
				} else {
					if (bootstrap.runtime.engine === 'bun') {
						stage = 'retry-js-host';
						await this._recoverMissingTransport();
					} else {
						this.notificationService.status('扩展宿主不可用，请检查 Bun 运行环境。', { hideAfter: 10000 });
					}
				}
			}
		} catch (error) {
			runtimeErrors.record('extension.bootstrap', error);
			this.logService.warn(`[ExtHost] platform bootstrap failed stage=${stage} elapsed_ms=${Date.now() - started}`, error);
		} finally {
			clearTimeout(pending);
		}
	}

	private async _recoverMissingTransport(): Promise<void> {
		if (this._store.isDisposed || this._restartedSessionId) { return; }
		this.logService.warn('[ExtHost] No endpoint from Bun, retrying native bootstrap once');
		// Bootstrap reuses a live supervisor. A forced restart would disrupt other windows.
		try {
			const { transport } = await bootstrapExtensionPlatform(this._profileExtensions);
			if (this._store.isDisposed || this._restartedSessionId) { return; }
			if (transport.endpoint) {
				this._connect(transport.endpoint);
				return;
			}
		} catch (error) {
			this.logService.warn('[ExtHost] Native bootstrap retry failed', error);
		}
		if (!this._store.isDisposed && !this._restartedSessionId) {
			this.notificationService.status('扩展宿主启动失败，请运行 Developer: Restart Extension Host。', { hideAfter: 10000 });
		}
	}

	private async _hotLoadInstalledExtension(result: InstallExtensionResult): Promise<void> {
		const extId = result.identifier.id;
		const key = extId.toLowerCase();
		if (!this._connected || !this._workerReady) {
			this._pendingInstalledExtensions.set(key, result);
			this.logService.info(`[ExtHost] Queued hot-load for ${extId} until worker readiness`);
			return;
		}
		try {
			const { invoke } = await import('@tauri-apps/api/core');

			const source = result.source;
			let installed: { id: string; path: string } | undefined;

			if (result.local?.location.scheme === 'file') {
				installed = { id: extId, path: result.local.location.fsPath };
			} else if (source && !URI.isUri(source) && (source as IGalleryExtension).assets?.download?.uri) {
				const downloadUrl = (source as IGalleryExtension).assets.download.uri;
				this.logService.info(`[ExtHost] Downloading extension ${extId} from gallery`);
				installed = await invoke<{ id: string; path: string }>('install_extension_from_url', { url: downloadUrl });
			}

			if (!installed?.path) {
				this.logService.warn(`[ExtHost] Cannot hot-load ${extId}: no filesystem path available`);
				return;
			}

			this.logService.info(`[ExtHost] Hot-loading extension ${extId} from ${installed.path}`);
			const loadResult = await this._request<{ extensionId?: string; alreadyActive?: boolean }>('loadExtension', { extensionPath: installed.path });

			if (result.local?.manifest?.contributes) {
				const cmds: { command?: string }[] = (result.local.manifest.contributes as any).commands || [];
				for (const cmd of cmds) {
					if (cmd.command) {
						this._onCommandRegistered(cmd.command);
					}
				}
			}

			if (loadResult?.extensionId && !loadResult.alreadyActive) {
				this._send({ id: this._nextId(), type: 'activateExtension', params: { extensionId: loadResult.extensionId, startup: true } });
			}
		} catch (err: any) {
			if (!this._connected || !this._workerReady) {
				if (!this._pendingInstalledExtensions.has(key)) {
					this._pendingInstalledExtensions.set(key, result);
				}
				return;
			}
			runtimeErrors.record('extension.install', err);
			this.logService.warn(`[ExtHost] Failed to hot-load ${extId}: ${err?.message ?? err}`);
		}
	}

	private async _listenForWasmLoad(): Promise<void> {
		try {
			const unlisten = await listen<{ loaded: number; failed: number }>('sidex-wasm-extensions-ready', ({ payload }) => {
				this.logService.info(`[ExtHost] WASM background load complete loaded=${payload.loaded} failed=${payload.failed}`);
				this._syncDocumentsToWasm();
				setTimeout(() => this._registerWasmProviders(), 200);
			});
			this._register({ dispose: unlisten });
		} catch (error) {
			this.logService.warn('[ExtHost] Could not listen for WASM load completion', error);
		}
	}

	private async _removeUninstalledExtension(event: DidUninstallExtensionEvent): Promise<void> {
		const extId = event.identifier.id;
		this._pendingInstalledExtensions.delete(extId.toLowerCase());
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			await invoke('uninstall_extension', { extensionId: extId });
			this.logService.info(`[ExtHost] Removed extension ${extId} from disk`);
		} catch (err: any) {
			this.logService.warn(`[ExtHost] Failed to remove ${extId} from disk: ${err?.message ?? err}`);
		}
	}

	private _applyBootstrap(bootstrap: IExtensionPlatformBootstrap): void {
		this._nativeTsEnabled = bootstrap.typescriptBackend === 'tsrs' || bootstrap.typescriptBackend === 'tsserver';
		this.logService.info(`[SideX-TS] component_loaded=${bootstrap.typescriptComponentLoaded} direct_fallback_ready=${bootstrap.typescriptDefinitionFallback}`);
		this.logService.info(`[SideX-TS] Provider: ${bootstrap.typescriptBackend ?? 'unknown'}, engine: ${bootstrap.typescriptEngine ?? 'unknown'}, JS runtime: ${bootstrap.typescriptRuntime ?? 'unknown'}`);
		this.logService.info(`[SideX-JS] Extension host: ${bootstrap.runtime.engine ?? 'unknown'}, bundled: ${bootstrap.runtime.bundled}`);
		if (this._nativeTsEnabled) {
			this._register(CommandsRegistry.registerCommand('sidex.typescript.restart', async () => {
				await wasmNativeProvider('wasm_execute_command_all', { commandId: 'typescript.restartTsServer', args: '{}' });
				for (const model of this.modelService.getModels()) { this._scheduleNativeDiagnostics(model); }
			}));
		}
		this._bootstrapExtensions = bootstrap.extensions || [];

		const wasmExtensions = this._bootstrapExtensions.filter(e => e.kind === 'wasm');

		if (wasmExtensions.length > 0) {
			this.logService.info(`[ExtHost] Found ${wasmExtensions.length} WASM extensions`);
		}

		this._syncDocumentsToWasm();
		this._registerWasmProviders();
	}

	private _wasmDocSyncInitialized = false;
	private _nativeTsEnabled = false;
	private readonly _wasmSyncQueue = new Map<string, Promise<void>>();
	private readonly _nativeDocumentVersions = new Map<string, number>();
	private readonly _tsDefinitionRequests = new Sequencer();
	private readonly _documentSyncQueue = new DocumentSyncQueue({
		open: doc => wasmSyncDocument(doc.uri, doc.languageId, doc.text, doc.version),
		change: batch => wasmApplyDocumentChanges(batch.uri, batch.languageId, batch.previousVersion, batch.version, batch.changes),
		close: uri => wasmCloseDocument(uri),
	});
	private readonly _nativeDiagnosticTimers = new Map<string, ReturnType<typeof setTimeout>>();

	private _queueWasmSync(uri: string, operation: () => Promise<void>): Promise<void> {
		const pending = (this._wasmSyncQueue.get(uri) ?? Promise.resolve()).catch(() => {}).then(operation);
		this._wasmSyncQueue.set(uri, pending);
		const clear = () => {
			if (this._wasmSyncQueue.get(uri) === pending) {
				this._wasmSyncQueue.delete(uri);
			}
		};
		pending.then(clear, clear);
		return pending;
	}

	private _syncWasmModel(model: ITextModel): Promise<void> {
		const uri = model.uri.toString();
		const language = model.getLanguageId();
		const version = model.getVersionId();
		if (isTypeScriptModel(model)) {
			return this._queueWasmSync(uri, async () => {
				if (model.isDisposed()) { return; }
				if (this._nativeDocumentVersions.get(uri) === version) {
					try { await this._documentSyncQueue.flush(uri); return; } catch { /* resync full snapshot below */ }
				}
				const currentVersion = model.getVersionId();
				await this._documentSyncQueue.open({ uri, languageId: model.getLanguageId(), version: currentVersion, text: model.getValue() });
				this._nativeDocumentVersions.set(uri, currentVersion);
			});
		}
		const text = sanitizeForExtHost(model.getValue());
		return this._queueWasmSync(uri, () => wasmSyncDocument(uri, language, text, version));
	}

	private _scheduleNativeDiagnostics(model: ITextModel): void {
		if (!this._nativeTsEnabled || !isTypeScriptModel(model)) { return; }
		const uri = model.uri.toString();
		const existing = this._nativeDiagnosticTimers.get(uri);
		if (existing !== undefined) { clearTimeout(existing); }
		this._nativeDiagnosticTimers.set(uri, setTimeout(async () => {
			this._nativeDiagnosticTimers.delete(uri);
			if (model.isDisposed()) { return; }
			const version = model.getVersionId();
			try {
				await this._syncWasmModel(model);
				const results = await wasmTypescriptDiagnostics(uri, model.getLanguageId(), version);
				if (!model.isDisposed() && model.getVersionId() === version) {
					this._onDiagnosticsChanged(uri, results, 'sidex.typescript');
				}
			} catch (error) {
				this.logService.debug(`[TSRS] diagnostics unavailable: ${String(error)}`);
			}
		}, 300));
	}

	private async _syncWasmWorkspaceFolders(): Promise<void> {
		const folders = this.workspaceContextService.getWorkspace().folders
			.map(folder => folder.uri).filter(uri => uri.scheme === 'file').map(uri => uri.fsPath);
		try {
			await wasmSyncWorkspaceFolders(folders);
		} catch (error) {
			this.logService.warn('[SideX-TS] Failed to synchronize native workspace folders', error);
		}
	}

	private _syncDocumentsToWasm(): void {
		for (const model of this.modelService.getModels()) {
			if (isSyncedModelScheme(model.uri.scheme)) {
				this._syncWasmModel(model).catch(() => {});
				this._scheduleNativeDiagnostics(model);
			}
		}

		if (this._wasmDocSyncInitialized) {
			return;
		}
		this._wasmDocSyncInitialized = true;
		this._register(this.workspaceContextService.onDidChangeWorkspaceFolders(() => {
			void this._syncWasmWorkspaceFolders();
		}));

		this._register(this.modelService.onModelAdded(model => {
			if (isSyncedModelScheme(model.uri.scheme)) {
				this._syncWasmModel(model).catch(() => {});
				this._scheduleNativeDiagnostics(model);
			}
		}));
		this._register(this.modelService.onModelRemoved(model => {
			if (isSyncedModelScheme(model.uri.scheme)) {
				const uri = model.uri.toString();
				const timer = this._nativeDiagnosticTimers.get(uri);
				if (timer !== undefined) { clearTimeout(timer); }
				this._nativeDiagnosticTimers.delete(uri);
				this.markerService.changeOne('sidex.typescript', model.uri, []);
				const native = this._nativeDocumentVersions.delete(uri) || isTypeScriptModel(model);
				this._queueWasmSync(uri, () => native ? this._documentSyncQueue.close(uri) : wasmCloseDocument(uri)).catch(() => {});
			}
		}));

		const attachChangeListener = (model: ITextModel) => {
			if (!isSyncedModelScheme(model.uri.scheme)) {
				return;
			}
			const key = `wasm-change-${model.uri.toString()}`;
			if (this._modelContentListeners.has(key)) {
				return;
			}
			let debounceTimer: ReturnType<typeof setTimeout> | undefined;
			const disposable = model.onDidChangeContent(event => {
				if (isTypeScriptModel(model)) {
					const uri = model.uri.toString();
					const previousVersion = this._nativeDocumentVersions.get(uri);
					if (previousVersion !== undefined && event.versionId > previousVersion && !event.isFlush && !event.isEolChange) {
						this._nativeDocumentVersions.set(uri, event.versionId);
						const changes = event.changes.map(change => ({ range: { start: { line: change.range.startLineNumber - 1, character: change.range.startColumn - 1 }, end: { line: change.range.endLineNumber - 1, character: change.range.endColumn - 1 } }, text: change.text }));
						this._documentSyncQueue.change({ uri, languageId: model.getLanguageId(), previousVersion, version: event.versionId, changes }).catch(() => {
							this._nativeDocumentVersions.delete(uri);
							if (!model.isDisposed()) { this._syncWasmModel(model).catch(() => {}); }
						});
					} else { this._syncWasmModel(model).catch(() => {}); }
					this._scheduleNativeDiagnostics(model);
					// An unchanged consumer can still have stale errors after an imported type changes.
					for (const consumer of this.modelService.getModels()) {
						if (consumer !== model && this.markerService.read({ owner: 'sidex.typescript', resource: consumer.uri, take: 1 }).length) {
							this._scheduleNativeDiagnostics(consumer);
						}
					}
					return;
				}
				if (debounceTimer !== undefined) {
					clearTimeout(debounceTimer);
				}
				debounceTimer = setTimeout(() => {
					debounceTimer = undefined;
					this._syncWasmModel(model).catch(() => {});
				}, 300);
			});
			this._modelContentListeners.set(key, { dispose: () => {
				disposable.dispose();
				if (debounceTimer !== undefined) {
					clearTimeout(debounceTimer);
				}
			} });
		};
		for (const model of this.modelService.getModels()) {
			attachChangeListener(model);
		}
		this._register(this.modelService.onModelAdded(attachChangeListener));
		this._register(this.modelService.onModelRemoved(model => {
			const key = `wasm-change-${model.uri.toString()}`;
			const listener = this._modelContentListeners.get(key);
			if (listener) {
				listener.dispose();
				this._modelContentListeners.delete(key);
			}
		}));
	}

	private _wasmProviderRegistrations: IDisposable[] = [];

	private async _nativeTsQuery<T>(command: string, model: ITextModel, token: _CancellationToken, params: Record<string, unknown> = {}): Promise<T | null> {
		if (token.isCancellationRequested || !isTypeScriptModel(model)) { return null; }
		const version = model.getVersionId();
		try {
			await this._syncWasmModel(model);
			if (model.isDisposed() || version !== model.getVersionId() || token.isCancellationRequested) { return null; }
			const result = await wasmNativeProvider<T>(command, { uri: model.uri.toString(), languageId: model.getLanguageId(), version, ...params });
			return !model.isDisposed() && version === model.getVersionId() && !token.isCancellationRequested ? result : null;
		} catch (error) {
			this.logService.debug(`[SideX-TS] ${command}: ${String(error)}`);
			return null;
		}
	}

	private _registerTsNavigationProviders(): void {
		const selector: LanguageSelector = ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'].map(language => ({ language, scheme: 'file' }));
		const positionParams = (position: Position) => ({ line: position.lineNumber - 1, character: position.column - 1 });
		const locations = async (command: string, model: ITextModel, position: Position, token: _CancellationToken) => {
			const result = await this._nativeTsQuery<any[]>(command, model, token, positionParams(position));
			return this._convertLocations(result);
		};
		this._wasmProviderRegistrations.push(
			registerTypescriptCallHierarchy(selector, (model, token, params) => this._nativeTsQuery('wasm_ts_call_hierarchy', model, token, params)),
			this.languageFeatures.typeDefinitionProvider.register(selector, {
				provideTypeDefinition: (model, position, token) => locations('wasm_provide_type_definition_all', model, position, token),
			}),
			this.languageFeatures.implementationProvider.register(selector, {
				provideImplementation: (model, position, token) => locations('wasm_provide_implementation_all', model, position, token),
			}),
			this.languageFeatures.declarationProvider.register(selector, {
				provideDeclaration: (model, position, token) => locations('wasm_provide_declaration_all', model, position, token),
			}),
		);
	}
	private _registerNativeTsProviders(): void {
		const selector: LanguageSelector = ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'].map(language => ({ language, scheme: 'file' }));
		const positionParams = (position: Position) => ({ line: position.lineNumber - 1, character: position.column - 1 });
		this._wasmProviderRegistrations.push(
			this.languageFeatures.renameProvider.register(selector, {
				provideRenameEdits: async (model, position, newName, token) => {
					const versions = new Map(this.modelService.getModels().map(m => [m.uri.toString(), m.getVersionId()]));
					const result = await this._nativeTsQuery<any>('wasm_provide_rename_all', model, token, { ...positionParams(position), newName });
					if (!result?.edits?.length) { return null; }
					const edits: IWorkspaceTextEdit[] = [];
					for (const entry of result.edits) {
						const resource = URI.parse(entry.uri);
						const versionId = versions.get(entry.uri);
						const current = this.modelService.getModel(resource);
						if (current && current.getVersionId() !== versionId) { return null; }
						for (const edit of entry.edits) {
							edits.push({ resource, versionId, textEdit: { range: toVscRange(edit.range), text: edit.newText } });
						}
					}
					return { edits };
				},
			}),
			this.languageFeatures.documentRangeFormattingEditProvider.register(selector, {
				provideDocumentRangeFormattingEdits: async (model, range, options, token) => {
					const result = await this._nativeTsQuery<any[]>('wasm_provide_range_formatting_all', model, token, {
						startLine: range.startLineNumber - 1, startCharacter: range.startColumn - 1,
						endLine: range.endLineNumber - 1, endCharacter: range.endColumn - 1,
						tabSize: options.tabSize, insertSpaces: options.insertSpaces,
					});
					return result?.map(e => ({ range: toVscRange(e.range), text: e.newText })) ?? [];
				},
			}),
			this.languageFeatures.documentHighlightProvider.register(selector, {
				provideDocumentHighlights: async (model, position, token) => {
					const result = await this._nativeTsQuery<any[]>('wasm_provide_document_highlights_all', model, token, positionParams(position));
					return result?.map(h => ({ range: toVscRange(h.range), kind: Math.max(0, (h.kind ?? 1) - 1) })) ?? [];
				},
			}),
			this.languageFeatures.foldingRangeProvider.register(selector, {
				provideFoldingRanges: async (model, _context, token) => {
					const result = await this._nativeTsQuery<any[]>('wasm_provide_folding_ranges_all', model, token);
					return result?.map(r => ({ start: r.startLine + 1, end: r.endLine + 1,
						kind: r.kind === 1 ? FoldingRangeKind.Comment : r.kind === 2 ? FoldingRangeKind.Imports : r.kind === 3 ? FoldingRangeKind.Region : undefined })) ?? [];
				},
			}),
			this.languageFeatures.signatureHelpProvider.register(selector, {
				signatureHelpTriggerCharacters: ['(', ','],
				signatureHelpRetriggerCharacters: [','],
				provideSignatureHelp: async (model, position, token) => {
					const result = await this._nativeTsQuery<any>('wasm_provide_signature_help_all', model, token, positionParams(position));
					if (!result?.signatures?.length) { return null; }
					return { value: { signatures: result.signatures.map((s: any) => ({
						label: s.label,
						activeParameter: s.activeParameter, documentation: s.documentation ? { value: s.documentation } : undefined,
						parameters: s.parameters ?? [],
					})), activeSignature: result.activeSignature ?? 0, activeParameter: result.activeParameter ?? 0 }, dispose: () => {} };
				},
			})
		);
	}

	private _registerWasmProviders(): void {
		this._wasmProviderRegistrations.forEach(d => d.dispose());
		this._wasmProviderRegistrations = [];

		const wasmLanguages: LanguageSelector = [
			'css', 'scss', 'less',
			'html', 'htm',
			'json', 'jsonc',
			'typescript', 'typescriptreact', 'javascript', 'javascriptreact',
			'php',
			'markdown',
			'rust',
			'go',
			'c', 'cpp', 'objective-c', 'objective-cpp',
			'python',
		];

		this._wasmProviderRegistrations.push(
			this.languageFeatures.completionProvider.register(wasmLanguages, {
				_debugDisplayName: 'wasmExtHost',
				provideCompletionItems: async (model, position, _context, _token) => {
					try {
						const version = model.getVersionId();
						await this._syncWasmModel(model);
						const result = await wasmProvideCompletionAll(
							model.uri.toString(),
							model.getLanguageId(),
							version,
							position.lineNumber - 1,
							position.column - 1,
						);
						if (_token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId() || !result?.items?.length) {
							return null;
						}

						const lineContent = model.getLineContent(position.lineNumber);
						const beforeCursor = lineContent.substring(0, position.column - 1);
						let wordStart = beforeCursor.length;
						while (wordStart > 0) {
							const ch = beforeCursor[wordStart - 1];
							if (/[\w\-$]/.test(ch)) {
								wordStart--;
							} else {
								break;
							}
						}
						const wordRange = {
							startLineNumber: position.lineNumber,
							startColumn: wordStart + 1,
							endLineNumber: position.lineNumber,
							endColumn: position.column,
						};

						const suggestions = this._normalizeCompletionItems(result.items);
						for (const s of suggestions) {
							if (!s.range) {
								s.range = wordRange;
							}
							if (!s.filterText) {
								s.filterText = typeof s.label === 'string' ? s.label : s.label.label;
							}
						}
						return suggestions.length > 0 ? { suggestions, incomplete: result.isIncomplete } : null;
					} catch (e) {
						this.logService.warn(`[WASM] completion error: ${(e as Error)?.message}`);
						return null;
					}
				},
			})
		);

		this._wasmProviderRegistrations.push(
			this.languageFeatures.hoverProvider.register(wasmLanguages, {
				provideHover: async (model, position, _token) => {
					try {
						const version = model.getVersionId();
						await this._syncWasmModel(model);
						const result = await wasmProvideHoverAll(
							model.uri.toString(),
							model.getLanguageId(),
							version,
							position.lineNumber - 1,
							position.column - 1,
						);
						if (_token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId() || !result?.contents?.length) {
							return null;
						}
						const contents = result.contents.map((c: any) => {
						let val = typeof c === 'string' ? c : String(c?.value ?? '');
						val = val.replace(/</g, '&lt;').replace(/>/g, '&gt;');
					return { value: val };
					});
					const lspRange = result.range ? toVscRange(result.range) : undefined;
						const wordRange = (() => {
							const word = model.getWordAtPosition(position);
							return word ? {
								startLineNumber: position.lineNumber,
								startColumn: word.startColumn,
								endLineNumber: position.lineNumber,
								endColumn: word.endColumn,
							} : undefined;
						})();
						return {
							contents,
							range: lspRange ?? wordRange,
						} satisfies Hover;
					} catch (e) {
						this.logService.warn(`[WASM] hover error: ${(e as Error)?.message}`);
						return null;
					}
				},
			})
		);

		this._wasmProviderRegistrations.push(
			this.languageFeatures.definitionProvider.register(wasmLanguages, {
				_sideXNativeDefinition: true,
				provideDefinition: (model, position, _token) => {
					const version = model.getVersionId();
					const active = () => !_token.isCancellationRequested && !model.isDisposed() && model.getVersionId() === version;
					const read = async (uri: URI) => this.modelService.getModel(uri)?.getValue() ??
						this.fileService.readFile(uri, { limits: { size: 2 * 1024 * 1024 } }).then(data => data.value.toString(), () => undefined);
					const resolve = (name: string) => offlineModule(model.uri, this.workspaceContextService.getWorkspaceFolder(model.uri)?.uri, name, read,
						uri => this.fileService.stat(uri).then(stat => stat.isFile, () => false), active);
					const fallback = async () => {
						if (!active() || !isTypeScriptModel(model) || !isSyncedModelScheme(model.uri.scheme) || model.getValueLength() > 2000000) { return null; }
						const word = model.getWordAtPosition(position);
						if (!word || modulePathAtPosition(model, position)) { return null; }
						const binding = importedBinding(model.getValue(), word.word);
						if (!binding) { return this._fallbackDefinition(model, position); }
						const uri = await resolve(binding.specifier);
						if (!uri || !active()) { return null; }
						const source = await read(uri);
						if (!active()) { return null; }
						const symbol = this._escapeForRegExp(binding.symbol);
						const declaration = new RegExp('^\\s*export\\s+(?:(?:declare|async|const|let|var|function|class|interface|type|enum)\\s+)*(' + symbol + ')(?![\\w$])', 'm');
						const match = source && declaration.exec(source);
						if (match && source) {
							const offset = match.index + match[0].length - match[1].length;
							const line = source.slice(0, offset).split('\n').length;
							const column = offset - source.lastIndexOf('\n', offset - 1);
							return [{ uri, range: new Range(line, column, line, column + match[1].length) }];
						}
						return [{ uri, range: new Range(1, 1, 1, 1) }];
					};
					const provideDefinition = async () => {
						if (_token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId()) {
							return null;
						}
						try {
							const started = Date.now();
							this.logService.info(`[SideX-TS] definition request language=${model.getLanguageId()} version=${version} line=${position.lineNumber} column=${position.column}`);
							await this._syncWasmModel(model);
							if (_token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId()) {
								return null;
							}
							const result = await wasmProvideDefinitionAll(
								model.uri.toString(),
								model.getLanguageId(),
								version,
								position.lineNumber - 1,
								position.column - 1,
							);
							if (_token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId() || !Array.isArray(result) || !result.length) {
								this.logService.info(`[SideX-TS] definition discarded or empty cancelled=${_token.isCancellationRequested} count=${Array.isArray(result) ? result.length : 0} elapsed_ms=${Date.now() - started}`);
								return fallback();
							}
							const locations = this._convertLocations(result);
							this.logService.info(`[SideX-TS] definition ${locations.length ? 'success' : 'invalid result'} count=${locations.length} elapsed_ms=${Date.now() - started}`);
							return locations;
						} catch (error) {
							this.logService.warn('[SideX-TS] WASM definition request failed', error);
							return fallback();
						}
					};
					if (isSyncedModelScheme(model.uri.scheme)) {
						const module = modulePathAtPosition(model, position);
						if (module) {
							return (async () => {
								if (!active()) { return null; }
								const originSelectionRange = new Range(position.lineNumber, module.startColumn, position.lineNumber, module.endColumn);
								const target = (uri: URI) => [{ uri, range: new Range(1, 1, 1, 1), originSelectionRange }];
								const file = this._workerReady ? await this._request<string | null>('resolveModuleSource', {
									file: model.uri.fsPath, specifier: module.word,
								}).catch(() => null) : null;
								if (!active()) { return null; }
								if (file) { return target(URI.file(file)); }
								const uri = await resolve(module.word);
								if (!active()) { return null; }
								if (uri) { return target(uri); }
								return this._tsDefinitionRequests.queue(provideDefinition);
							})();
						}
					}
					return isTypeScriptModel(model) ? this._tsDefinitionRequests.queue(provideDefinition) : provideDefinition();
				},
			})
		);

		this._wasmProviderRegistrations.push(
			this.languageFeatures.referenceProvider.register(wasmLanguages, {
				provideReferences: async (model, position, _context, token) => {
					if (token.isCancellationRequested) { return []; }
					try {
						const version = model.getVersionId();
						await this._syncWasmModel(model);
						const result = await wasmProvideReferencesAll(model.uri.toString(), model.getLanguageId(), version, position.lineNumber - 1, position.column - 1);
						if (token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId() || !Array.isArray(result)) { return []; }
						return this._convertLocations(result);
					} catch { return []; }
				},
			})
		);

		this._wasmProviderRegistrations.push(
			this.languageFeatures.documentSymbolProvider.register(wasmLanguages, {
				provideDocumentSymbols: async (model, _token) => {
					try {
						const version = model.getVersionId();
						await this._syncWasmModel(model);
						const result = await wasmProvideDocumentSymbolsAll(
							model.uri.toString(),
							model.getLanguageId(),
							version,
						);
						if (_token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId() || !Array.isArray(result) || !result.length) {
							return null;
						}
						return result.map((s: any) => this._convertDocumentSymbol(s));
					} catch {
						return null;
					}
				},
			})
		);

		this._wasmProviderRegistrations.push(
			this.languageFeatures.documentFormattingEditProvider.register(wasmLanguages, {
				displayName: 'WASM',
				provideDocumentFormattingEdits: async (model, options, _token) => {
					try {
						const version = model.getVersionId();
						await this._syncWasmModel(model);
						const result = await wasmProvideFormattingAll(
							model.uri.toString(),
							model.getLanguageId(),
							version,
							options.tabSize,
							options.insertSpaces,
						);
						if (_token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId() || !Array.isArray(result) || !result.length) {
							return null;
						}
						return result.map((e: any) => ({ range: toVscRange(e.range), text: e.newText }));
					} catch {
						reportFormatDetails(_token, { result: 'failed' });
						return null;
					}
				},
			})
		);

		this.logService.info(`[ExtHost] WASM provider routes registered (not component readiness) for: ${(wasmLanguages as string[]).join(', ')}`);
		this._registerTsNavigationProviders();
		if (this._nativeTsEnabled) {
			this._registerNativeTsProviders();
		}
	}

	private _restartDesktopHost(): Promise<void> {
		if (!this._desktopRestart) {
			this._desktopRestart = (async () => {
				const status = await restartExtensionPlatform(this._profileExtensions);
				if (!this._acceptRestartedHost(status)) {
					throw new Error('SideX could not start the JavaScript extension host.');
				}
				// A slow bootstrap may finish while native restart is still queued.
				// Only wait on the replacement, which may already be ready via the native event.
				const ready = this._restartWorkerReady = new DeferredPromise<boolean>();
				if (!this._workerReady && !await raceTimeout(ready.p, 40000)) {
					throw new Error('The restarted JavaScript extension host did not respond. See the SideX logs for details.');
				}
				this.logService.info('[ExtHost] JavaScript extension host restarted');
			})().finally(() => {
				this._restartWorkerReady = undefined;
				this._desktopRestart = undefined;
			});
		}
		return this._desktopRestart;
	}

	private _acceptRestartedHost(status: IExtensionPlatformStatus): boolean {
		if (!status.running || !status.port || !status.sessionId) {
			return false;
		}
		// The native event and the command reply describe the same session.
		if (this._restartedSessionId !== status.sessionId) {
			this._restartedSessionId = status.sessionId;
			this._replaceHostConnection(status.port);
		}
		return true;
	}

	private _replaceHostConnection(port?: number): void {
		this._port = port;
		clearTimeout(this._reconnectTimer);
		this._reconnectTimer = undefined;
		clearTimeout(this._handshakeTimer);
		const oldSocket = this._ws;
		this._ws = undefined;
		this._connected = false;
		this._handshakeSeen = false;
		this._workerReady = false;
		this._reconnectAttempts = 0;
		oldSocket?.close();
		this._rejectPending('extension host restarted');
		this._extensionMessageRequests.clear();
		this._clearWorkerState();
		if (port) { this._connect(`ws://127.0.0.1:${port}/`); }
	}

	private _clearWorkerState(): void {
		this._workbenchProviders?.dispose();
		this._workbenchProviders = undefined;
		this._terminalBridge?.dispose();
		this._terminalBridge = undefined;
		this._executionBridge?.dispose();
		this._executionBridge = undefined;
		clearTimeout(this._capabilityRetryTimer);
		this._capabilityRetryTimer = undefined;
		this._registeredCommands.forEach(registration => registration.dispose());
		this._registeredCommands.clear();
		this._typeOverrideInstalled = false;
		this._providerRegistrations.forEach(group => group.forEach(registration => registration.dispose()));
		this._providerRegistrations = new Map();
		this._providerSnapshot = undefined;
		this._virtualDocuments.clearAndDisposeAll();
		for (const viewId of this._treeDataProviders.keys()) { this._onUnregisterTreeDataProvider(viewId); }
		this._decorationTypes.forEach(registration => registration.dispose());
		this._decorationTypes.clear();
		this._statusBarItems.forEach(item => item.dispose());
		this._statusBarItems.clear();
		this._langConfigDisposables.forEach(registration => registration.dispose());
		this._langConfigDisposables.clear();
		this._languageStatusItems?.clearAndDisposeAll();
		this._extensionOutput?.restore([]);
		this._webviewPanels.forEach(panel => panel.dispose());
		this._webviewPanels.clear();
		for (const viewId of this._webviewViewDisposables.keys()) {
			this._webviewViewsToRestore.add(viewId);
		}
		this._activeProgressResolvers.forEach(resolve => resolve());
		this._activeProgressResolvers.clear();
		for (const watcherId of this._activeWatches.keys()) {
			this._onStopFileWatch(watcherId);
		}
		// Native and WASM listeners share the map but outlive the JS worker.
		for (const uri of this._hostDocumentVersions.keys()) {
			this._modelContentListeners.get(uri)?.dispose();
			this._modelContentListeners.delete(uri);
		}
		this._hostDocumentVersions.clear();
		this._trackedEditors.forEach(entry => entry.listeners.forEach(listener => listener.dispose()));
		this._trackedEditors.clear();
		this._activeTrackedEditorId = null;
		this._initialEditorsDeltaSent = false;
	}

	private _connect(endpoint: string): void {
		try {
			const url = new URL(endpoint);
			this._port = Number(url.port) || undefined;
			const ws = new WebSocket(endpoint);
			this._ws = ws;
			this.logService.info('[ExtHost] JS host WebSocket connecting');
			this._handshakeTimer = setTimeout(() => {
				if (this._ws === ws && !this._handshakeSeen) {
					this.logService.warn(this._connected
						? '[ExtHost] handshake still pending after 10000ms'
						: '[ExtHost] WebSocket connection still pending after 10000ms');
					ws.close(4002, 'handshake timeout');
				}
			}, 10000);

			ws.onopen = () => {
				if (this._ws !== ws) { return; }
				this._connected = true;
				this._handshakeSeen = false;
				this._workerReady = false;
				this.logService.info('[ExtHost] WebSocket open; waiting for handshake');
				this._sendWorkspaceFolders();
				this._tabGroups?.sync(true);
			};

			ws.onmessage = (event) => {
				if (this._ws !== ws) { return; }
				try {
					this._handleMessage(JSON.parse(event.data as string));
				} catch (error) { runtimeErrors.record('extension.message', error); }
			};

			ws.onerror = () => { /* handled by onclose */ };

			ws.onclose = ({ code }) => {
				if (this._ws !== ws) { return; }
				clearTimeout(this._handshakeTimer);
				if (code !== 1000 && code !== 1001 && !this._store.isDisposed) {
					const stage = this._connected && !this._handshakeSeen ? 'extension.handshake' : 'extension.connect';
					runtimeErrors.record(stage, 'connection closed');
				}
				this.logService.info(`[ExtHost] WebSocket closed code=${code} opened=${this._connected} handshake_received=${this._handshakeSeen}`);
				this._ws = undefined;
				this._connected = false;
				this._handshakeSeen = false;
				// A worker can acknowledge readiness and then crash during activation.
				// Only a stable session replenishes the reconnect budget.
				if (this._workerReady && Date.now() - this._workerReadySince >= 30000) {
					this._reconnectAttempts = 0;
				}
				this._workerReady = false;
				this._capabilitiesQueried = false;
				this._extensionMessageRequests.clear();
				this._rejectPending('connection closed');
				this._workbenchProviders?.dispose();
				this._workbenchProviders = undefined;
				this._terminalBridge?.dispose();
				this._terminalBridge = undefined;
				this._executionBridge?.dispose();
				this._executionBridge = undefined;
				if (code === 4001) { // server.cjs lost the worker behind this socket
					this.logService.warn('[ExtHost] Extension worker disconnected; clearing stale registrations');
					this._clearWorkerState();
				}
				this._scheduleReconnect();
			};

		} catch (error) {
			runtimeErrors.record('extension.connect', error);
			this.logService.warn('[ExtHost] Could not open the JS extension host WebSocket');
			this._scheduleReconnect();
		}
	}

	private _scheduleReconnect(): void {
		if (this._reconnectTimer || !this._port || this._store.isDisposed) {
			return;
		}
		if (this._reconnectAttempts >= 3) {
			this.notificationService.status('扩展宿主多次断开，请运行 Developer: Restart Extension Host。', { hideAfter: 10000 });
			return;
		}
		this._reconnectAttempts++;
		const delay = Math.min(1000 * Math.pow(2, this._reconnectAttempts - 1), 30000);
		this._reconnectTimer = setTimeout(() => {
			this._reconnectTimer = undefined;
			if (this._port && (!this._ws || this._ws.readyState === WebSocket.CLOSED)) {
				this._connect(`ws://127.0.0.1:${this._port}`);
			}
		}, delay);
	}

	override dispose(): void {
		clearTimeout(this._reconnectTimer);
		clearTimeout(this._handshakeTimer);
		this._nativeDiagnosticTimers.forEach(timer => clearTimeout(timer));
		this._nativeDiagnosticTimers.clear();
		this._ws?.close();
		this._ws = undefined;
		this._connected = false;
		this._handshakeSeen = false;
		this._extensionMessageRequests.clear();
		this._rejectPending('disposed');
		this._workbenchProviders?.dispose();
		this._workbenchProviders = undefined;
		this._terminalBridge?.dispose();
		this._terminalBridge = undefined;
		this._executionBridge?.dispose();
		this._providerRegistrations.forEach(group => group.forEach(registration => registration.dispose()));
		this._wasmProviderRegistrations.forEach(d => d.dispose());
		this._langConfigDisposables.forEach(d => d.dispose());
		this._statusBarItems.forEach(a => a.dispose());
		this._statusBarItems.clear();
		this._extTerminals.forEach(t => { try { t.dispose(); } catch {} });
		this._extTerminals.clear();
		this._activeProgressResolvers.forEach(r => r());
		this._activeProgressResolvers.clear();
		this._webviewPanels.forEach(p => { try { p.dispose(); } catch {} });
		this._webviewPanels.clear();
		this._webviewViewDisposables.forEach(d => { try { d.dispose(); } catch {} });
		this._webviewViewDisposables.clear();
		for (const viewId of this._treeDataProviders.keys()) {
			this._onUnregisterTreeDataProvider(viewId);
		}
		this._treeViews.forEach(t => { try { t.dispose(); } catch {} });
		this._treeViews.clear();
		this._modelContentListeners.forEach(d => d.dispose());
		this._modelContentListeners.clear();
		this._hostDocumentVersions.clear();
		this._trackedEditors.forEach(entry => entry.listeners.forEach(l => l.dispose()));
		this._trackedEditors.clear();
		this._activeTrackedEditorId = null;
		this._decorationTypes.forEach(d => d.dispose());
		this._decorationTypes.clear();
		this._registeredCommands.forEach(d => d.dispose());
		this._registeredCommands.clear();
		this._typeOverrideInstalled = false;
		this._tauriWatchUnlisten?.();
		this._tauriWatchUnlisten = undefined;
		this._tauriWatchListenerPromise = undefined;
		clearTimeout(this._capabilityRetryTimer);
		this._capabilityRetryTimer = undefined;
		for (const [watcherId] of this._activeWatches) {
			this._onStopFileWatch(watcherId);
		}
		super.dispose();
	}

	private _nextId(): number {
		return ++this._msgId;
	}

	private _send(msg: Record<string, unknown>): void {
		if (this._ws?.readyState === WebSocket.OPEN) {
			this._ws.send(JSON.stringify(msg));
		}
	}

	private _rejectPending(reason: string): void {
		this._quickInputs?.dispose();
		this._quickInputs = undefined;
		for (const [, cb] of this._pendingCallbacks) {
			clearTimeout(cb.timeoutHandle);
			cb.reject(new Error(`ExtHost request '${cb.type}' failed: ${reason}`));
		}
		this._pendingCallbacks.clear();
	}

	private _shouldLogFailureBurst(key: string, burstMs = 5000): boolean {
		const now = Date.now();
		const last = this._failureBurstLog.get(key) ?? 0;
		if (now - last < burstMs) {
			return false;
		}
		this._failureBurstLog.set(key, now);
		return true;
	}

	private _request<T = unknown>(
		type: string,
		params?: Record<string, unknown>,
		options?: { timeoutMs?: number; allowBeforeHandshake?: boolean }
	): Promise<T> {
		if (!this._connected || this._ws?.readyState !== WebSocket.OPEN) {
			return Promise.reject(new Error(`ExtHost request '${type}' skipped: connection not ready`));
		}
		if (!options?.allowBeforeHandshake && !this._handshakeSeen) {
			return Promise.reject(new Error(`ExtHost request '${type}' skipped: handshake not ready`));
		}
		const timeoutMs = options?.timeoutMs ?? 10000;
		return new Promise((resolve, reject) => {
			const id = this._nextId();
			const timeoutHandle = setTimeout(() => {
				if (this._pendingCallbacks.delete(id)) {
					reject(new Error(`ExtHost request '${type}' timed out after ${timeoutMs}ms`));
				}
			}, timeoutMs);
			this._pendingCallbacks.set(id, {
				resolve: resolve as (v: unknown) => void,
				reject,
				timeoutHandle,
				type,
			});
			this._send({ id, type, params });
		});
	}

	private _extensionCount = 0;
	private _activatedCount = 0;
	private _providerSnapshot: Map<string, string[]> | undefined;
	private _capabilitiesQueried = false;
	private _capabilityRetryTimer: ReturnType<typeof setTimeout> | undefined;
	private _capabilityRetryCount = 0;

	private _handleMessage(msg: any): void {
		if (msg.type === 'statusBarItemShow' || msg.type === 'statusBarItemUpdate') {
			this.logService.info(`[ExtHost] RECV ${msg.type}: id=${msg.id} text="${msg.text}"`);
		}
		if (!msg.type && msg.id !== undefined && this._pendingCallbacks.has(msg.id)) {
			const cb = this._pendingCallbacks.get(msg.id)!;
			this._pendingCallbacks.delete(msg.id);
			clearTimeout(cb.timeoutHandle);
			msg.error
				? cb.reject(new Error(String(msg.error)))
				: cb.resolve(msg.result);
			return;
		}

		switch (msg.type) {
			case 'closeTabs': {
				if (!this._tabGroups || msg.windowId !== this._tabGroups.windowId) { break; }
				const socket = this._ws;
				void this._tabGroups.close(msg).catch(error => {
					this.logService.warn('[ExtHost] Failed to close editor tabs', error);
					return false;
				}).then(value => {
					if (socket === this._ws) {
						this._send({ type: 'messageResponse', params: { requestId: msg.requestId, value } });
					}
				});
				break;
			}
			case 'documentResyncRequired': {
				const model = this.modelService.getModels().find(model => model.uri.toString() === msg.uri);
				if (model && !model.isDisposed() && this._canSyncExtHostDocument(model.uri.scheme)) {
					this._notifyDocumentOpened(model);
				}
				break;
			}
			case 'sidex:handshake':
				void this._onHandshake(msg as HandshakeMessage).catch(error => this.logService.warn('[ExtHost] Handshake initialization failed', error));
				break;
			case 'languageProviderChanged':
				this._providerChanges.fire({ kind: msg.kind, providerId: msg.providerId });
				break;
			case 'providerCapabilitiesChanged':
				if (msg.capabilities) {
					this._acceptProviderSnapshot(msg.capabilities);
				} else {
					void this._queryAndRegisterProviders();
				}
				break;
			case 'extensionActivated':
				this._activatedCount++;
				if (this._workerReady && this._providerSnapshot === undefined) {
					void this._queryAndRegisterProviders();
				}
				break;
			case 'commandRegistered':
				this._onCommandRegistered(msg.commandId);
				break;
			case 'commandUnregistered':
				this._registeredCommands.get(msg.commandId)?.dispose();
				this._registeredCommands.delete(msg.commandId);
				if (msg.commandId === 'type') {
					this._typeOverrideInstalled = false;
				}
				break;
			case 'executeWorkbenchCommand':
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				this._onExecuteWorkbenchCommand(msg.reqId, msg.command, msg.args);
				break;
			case 'extensionOutput':
				if (!msg.windowId || msg.windowId === this._tabGroups?.windowId) {
					this._getExtensionOutput().handle(msg);
				}
				break;
			case 'diagnosticsChanged':
				this._onDiagnosticsChanged(msg.uri, msg.diagnostics);
				break;
			case 'updateWorkspaceFolders':
			case 'saveAll':
			case 'applyEdit': {
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				if (msg.type === 'updateWorkspaceFolders' && !msg.windowId) { break; }
				const token = msg.saveId && this._saveParticipants.get(msg.saveId);
				// Save participants are scoped to the requesting window and save.
				if (msg.saveId && !token) { break; }
				const socket = this._ws;
				const operation = msg.type === 'updateWorkspaceFolders'
					? this._updateWorkspaceFolders(msg)
					: msg.type === 'saveAll'
						? this.editorService.saveAll({ includeUntitled: msg.includeUntitled }).then(result => result.success)
						: this._onApplyEdit(msg.edits, token, undefined, msg.isRefactoring);
				void operation.catch(error => {
					this.logService.warn('[ExtHost] Workspace operation failed', error);
					return false;
				}).then(value => {
					if (msg.requestId !== undefined && socket === this._ws) {
						this._send({ type: 'messageResponse', params: { requestId: msg.requestId, value } });
					}
				});
				break;
			}
			case 'showMessage':
				this.logService.info(`[ExtHost] ${msg.severity}: ${msg.message}`);
				break;
			case 'registerVirtualDocument':
				this._onRegisterVirtualDocument(msg.scheme);
				break;
			case 'unregisterVirtualDocument':
				this._virtualDocuments.deleteAndDispose(msg.scheme);
				break;
			case 'virtualDocumentChanged': {
				const model = this.modelService.getModel(URI.parse(msg.uri));
				if (model) { this._refreshVirtualDocument(model); }
				break;
			}
			case 'setDocumentLanguage':
				this.modelService.getModel(URI.parse(msg.uri))?.setLanguage(msg.languageId);
				break;
			case 'hideTextEditor': {
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				const editor = this._trackedEditors.get(msg.editorId)?.editor;
				const pane = editor && this.editorService.visibleEditorPanes.find(p => getCodeEditor(p.getControl()) === editor);
				if (pane?.input) { void pane.group.closeEditor(pane.input); }
				break;
			}
			case 'notebookRenderer': {
				if (msg.windowId !== this._tabGroups?.windowId) { break; }
				const value = notebookRenderers.deliver(msg.frame, msg.message);
				this._send({ type: 'messageResponse', params: { requestId: msg.requestId, value } });
				break;
			}
			case 'showNotebookDocument': {
				if (msg.windowId !== this._tabGroups?.windowId) { break; }
				const socket = this._ws;
				void this._onShowNotebookDocument(msg.uri, msg.options).then(value => {
					if (socket === this._ws) { this._send({ type: 'messageResponse', params: { requestId: msg.requestId, value } }); }
				});
				break;
			}
			case 'showTextDocument': {
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				const socket = this._ws;
				void this._onShowTextDocument(msg.uri, msg.options, msg.contents, msg.languageId).then(value => {
					if (msg.requestId !== undefined && socket === this._ws) {
						this._send({ type: 'messageResponse', params: { requestId: msg.requestId, value } });
					}
				});
				break;
			}
			case 'quickInput':
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				this._quickInputs ??= new ExtensionQuickInputs(this.instantiationService, params => {
					this._send({ type: 'quickInputEvent', params });
				});
				this._quickInputs.handle(msg);
				break;
			case 'showQuickPick':
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				this._onShowQuickPick(msg.id, msg.items, msg.options);
				break;
			case 'showMessageRequest':
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				void this._onShowMessageRequest(msg.id, msg.severity, msg.message, msg.items, msg.modal, msg.detail, msg.closeIndex);
				break;
			case 'languageStatusChanged':
				this._setLanguageStatus(msg.status);
				break;
			case 'languageStatusRemoved':
				this._languageStatusItems.deleteAndDispose(msg.id);
				break;
			case 'languageConfigurationChanged':
				this._onLanguageConfigurationChanged(msg.language, msg.configuration);
				break;
			case 'startFileWatch':
				this._onStartFileWatch(msg.watcherId, msg.paths, msg.pattern, msg.recursive);
				break;
			case 'stopFileWatch':
				this._onStopFileWatch(msg.watcherId);
				break;
			case 'statusBarItemShow':
				this._onStatusBarItemShow(msg);
				break;
			case 'statusBarItemUpdate':
				this._onStatusBarItemUpdate(msg);
				break;
			case 'statusBarItemHide':
				this._onStatusBarItemHide(msg.id);
				break;
			case 'statusBarItemRemove':
				this._onStatusBarItemRemove(msg.id);
				break;
			case 'showOpenDialog':
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				this._onShowOpenDialog(msg.requestId, msg.options);
				break;
			case 'saveResource': {
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				const resource = URI.parse(msg.uri);
				const save = msg.saveAs ? this.textFileService.saveAs(resource) : this.textFileService.save(resource);
				save.then(
					uri => this._send({ id: this._nextId(), type: 'messageResponse', params: { requestId: msg.requestId, value: { uri: uri?.toString() } } }),
					error => this._send({ id: this._nextId(), type: 'messageResponse', params: { requestId: msg.requestId, value: { error: String(error) } } })
				);
				break;
			}
			case 'showSaveDialog':
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				this._onShowSaveDialog(msg.requestId, msg.options);
				break;
			case 'progressStart':
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				this._onProgressStart(msg);
				break;
			case 'progressEnd':
				this._activeProgressResolvers.get(msg.id)?.();
				break;
			case 'progress':
				this._activeProgressReports.get(msg.id)?.({ message: msg.message, increment: msg.increment });
				break;
			case 'terminalEnvironment':
				if (msg.windowId && msg.windowId === this._tabGroups?.windowId) {
					DesktopTerminalBridge.acceptEnvironment(this.environmentVariableService, msg);
				}
				break;
			case 'terminalPtyData':
			case 'terminalPtyProperty':
			case 'terminalPtyExit':
				if (!msg.windowId || msg.windowId === this._tabGroups?.windowId) { this._terminalBridge?.ptyMessage(msg); }
				break;
			case 'terminalRunCommand':
			case 'terminalHide':
			case 'createTerminal':
			case 'terminalSendText':
			case 'terminalShow':
			case 'terminalDispose': {
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				const socket = this._ws;
				const reply = (value: unknown) => {
					if (msg.requestId != null && socket === this._ws) {
						this._send({ type: 'messageResponse', params: { requestId: msg.requestId, value } });
					}
				};
				// Extensions can send activation and run commands before createTerminal resolves.
				void this._terminalOperations.queue(msg.terminalId, () => this._onTerminalMessage(msg))
					.then(() => reply(true), error => {
						this.logService.warn(`[ExtHost] ${msg.type} failed:`, error);
						reply({ error: String(error) });
					});
				break;
			}
			case 'customDocument':
				this._onCustomDocument(msg);
				break;
			case 'createWebviewPanel':
				if (!msg.windowId || msg.windowId === this._tabGroups?.windowId) { this._onCreateWebviewPanel(msg); }
				break;
			case 'webviewOptions': {
				const panel = this._webviewPanels.get(msg.panelId);
				if (panel) { panel.webview.contentOptions = this._webviewContentOptions(msg.options); }
				break;
			}
			case 'webviewHtmlUpdate':
				this._onWebviewHtmlUpdate(msg.panelId, msg.html);
				break;
			case 'webviewPanelUpdate':
				this._onWebviewPanelUpdate(msg.panelId, msg.title);
				break;
			case 'webviewPostMessage':
				this._onWebviewPostMessage(msg.panelId, msg.message);
				break;
			case 'webviewViewHtmlUpdate':
				this._onWebviewViewHtmlUpdate(msg.webviewHandle, msg.html);
				break;
			case 'webviewViewPostMessage':
				this._onWebviewViewPostMessage(msg.webviewHandle, msg.message);
				break;
			case 'webviewViewShow':
				this._findWebviewHandles(msg.webviewHandle)?.view.show(!!msg.preserveFocus);
				break;
			case 'webviewViewUpdate': {
				const view = this._findWebviewHandles(msg.webviewHandle)?.view;
				if (view) {
					view.title = msg.title;
					view.description = msg.description;
					view.badge = msg.badge;
				}
				break;
			}
			case 'webviewPanelReveal':
				this._onWebviewPanelReveal(msg.panelId, msg.viewColumn, msg.preserveFocus);
				break;
			case 'webviewPanelIcon':
				this._onWebviewPanelIcon(msg.panelId, msg.light, msg.dark);
				break;
			case 'webviewPanelDispose':
				this._onWebviewPanelDispose(msg.panelId);
				break;
			case 'registerTreeDataProvider':
			case 'createTreeView':
				this._onRegisterTreeDataProvider(msg.viewId, msg.canSelectMany, msg);
				break;
			case 'unregisterTreeDataProvider':
				this._onUnregisterTreeDataProvider(msg.viewId);
				break;
			case 'treeViewRefresh':
				this._treeDataProviders.get(msg.viewId)?.items.clear();
				void this._treeDataProviders.get(msg.viewId)?.tree.refresh();
				break;
			case 'treeViewUpdate':
				this._onTreeViewUpdate(msg.viewId, msg);
				break;
			case 'treeViewReveal': {
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				const socket = this._ws;
				void this._revealTreeElement(msg).catch(error => ({ error: String(error) })).then(value => {
					if (socket === this._ws) { this._send({ type: 'messageResponse', params: { requestId: msg.requestId, value } }); }
				});
				break;
			}
			case 'startDebugging':
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				void this._onStartDebugging(msg);
				break;
			case 'stopDebugging':
				if (!msg.windowId || msg.windowId === this._tabGroups?.windowId) { void this._onStopDebugging(msg.sessionId); }
				break;
			case 'workbenchProvider':
				if (!msg.windowId || msg.windowId === this._tabGroups?.windowId) { this._getWorkbenchProviders().accept(msg); }
				break;
			case 'extensionExecution':
				if (!msg.windowId || msg.windowId === this._tabGroups?.windowId) { this._getExecutionBridge().accept(msg); }
				break;
			case 'extensionClipboard': {
				if (!msg.windowId || msg.windowId !== this._tabGroups?.windowId) { break; }
				const socket = this._ws;
				const clipboard = this.instantiationService.invokeFunction(accessor => accessor.get(IClipboardService));
				const reply = (value: { ok: boolean; text?: string }) => {
					if (socket === this._ws) {
						this._send({ type: 'messageResponse', params: { requestId: msg.requestId, value } });
					}
				};
				if (msg.operation === 'readText') {
					void clipboard.readText().then(text => reply({ ok: true, text }), () => reply({ ok: false }));
				} else if (msg.operation === 'writeText' && typeof msg.text === 'string') {
					void clipboard.writeText(msg.text).then(() => reply({ ok: true }), () => reply({ ok: false }));
				} else {
					reply({ ok: false });
				}
				break;
			}
			case 'openExternal': {
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				const socket = this._ws;
				void this._onOpenExternal(msg.url).then(value => {
					if (msg.requestId != null && socket === this._ws) {
						this._send({ id: this._nextId(), type: 'messageResponse', params: { requestId: msg.requestId, value } });
					}
				});
				break;
			}
			case 'registerWebviewViewProvider':
				this._onRegisterWebviewViewProvider(msg.viewId);
				break;
			case 'registerLanguageModelTool':
				this.logService.info(`[ExtHost] registerLanguageModelTool: ${msg.name}`);
				break;
			case 'resolveTransferFile':
			case 'updateConfiguration': {
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				const socket = this._ws;
				const reply = (value: unknown) => {
					if (socket === this._ws) {
						this._send({ id: this._nextId(), type: 'messageResponse', params: { requestId: msg.requestId, value } });
					}
				};
				if (msg.type === 'resolveTransferFile') {
					void resolveTransferFile(msg.id).then(reply, () => reply(undefined));
					break;
				}
				void this._updateExtensionConfiguration(msg).then(() => reply(true), () => reply({ error: 'Cannot update this setting.' }));
				break;
			}
			case 'tryEditorEdit':
			case 'tryInsertSnippet': {
				if (msg.windowId && msg.windowId !== this._tabGroups?.windowId) { break; }
				let value = false;
				try {
					value = this._applyEditorOperation(msg);
				} catch (error) {
					this.logService.warn('[ExtHost] Editor operation failed', error);
				}
				this._send({ id: this._nextId(), type: 'messageResponse', params: { requestId: msg.requestId, value } });
				break;
			}
			case 'trySetSelections':
				this._onTrySetSelections(msg.editorId, msg.selections);
				break;
			case 'trySetOptions':
				this._onTrySetOptions(msg.editorId, msg.options);
				break;
			case 'tryRevealRange':
				this._onTryRevealRange(msg.editorId, msg.range, msg.revealType);
				break;
			case 'trySetDecorations':
				this._onTrySetDecorations(msg.editorId, msg.key, msg.ranges);
				break;
			case 'registerDecorationType':
				this._onRegisterDecorationType(msg.key, msg.options);
				break;
			case 'removeDecorationType':
				this._onRemoveDecorationType(msg.key);
				break;
		}
	}

	private _onRegisterVirtualDocument(scheme: string): void {
		if (this._virtualDocuments.has(scheme)) { return; }
		this._virtualDocuments.set(scheme, this.textModelResolver.registerTextModelContentProvider(scheme, {
			provideTextContent: async uri => {
				const doc = await this._request<{ text: string; languageId: string } | null>('resolveVirtualDocument', { uri: uri.toString(), initial: true });
				if (!doc) { return null; }
				const model = this.modelService.getModel(uri) ??
					this.modelService.createModel(doc.text, this.languageService.createById(doc.languageId), uri);
				this._refreshVirtualDocument(model);
				return model;
			},
		}));
	}

	private _onExecuteWorkbenchCommand(reqId: number, command: string, args: any[]): void {
		if (command === '_sidex.getCommands') {
			const result = [...CommandsRegistry.getCommands().keys()];
			this._send({ id: this._nextId(), type: 'workbenchCommandResult', params: { reqId, result } });
			return;
		}
		if (command.startsWith('_execute') && args?.[0]?.$mid === 1 && typeof args[0].scheme === 'string') {
			args = [URI.revive(args[0]), ...args.slice(1)];
		}
		const workbenchCommand = command === 'setContext' ? '_setContext' : command;
		this.commandService.executeCommand(workbenchCommand, ...(args || [])).then(
			(result) => {
				const editorState = this._getActiveEditorState();
				this._send({ id: this._nextId(), type: 'workbenchCommandResult', params: { reqId, result: result ?? null, editorState } });
			},
			(err: unknown) => {
				this._send({ id: this._nextId(), type: 'workbenchCommandResult', params: { reqId, error: err instanceof Error ? err.message : String(err) } });
			}
		);
	}

	private _getActiveEditorState(): { editorId: string; selections: any[] } | null {
		if (!this._activeTrackedEditorId) {return null;}
		const entry = this._trackedEditors.get(this._activeTrackedEditorId);
		if (!entry) {return null;}
		const allSelections = entry.editor.getSelections() || [];
		return {
			editorId: this._activeTrackedEditorId,
			selections: allSelections.map((s: any) => ({
				anchor: { line: s.selectionStartLineNumber - 1, character: s.selectionStartColumn - 1 },
				active: { line: s.positionLineNumber - 1, character: s.positionColumn - 1 },
			})),
		};
	}

	private _onCommandRegistered(commandId: string): void {
		if (!commandId || this._registeredCommands.has(commandId)) {
			return;
		}
		if (commandId === 'type') {
			this._installTypeCommandOverride();
			return;
		}
		if (commandId === 'default:type') {
			return;
		}
		if (commandId.startsWith('workbench.') || commandId.startsWith('editor.') || commandId.startsWith('_')) {
			return;
		}
		if (CommandsRegistry.getCommand(commandId)) {
			return;
		}
		const disposable = CommandsRegistry.registerCommand(commandId, (_accessor, ...args: any[]) => {
			this.logService.info(`[ExtHost] CMD INVOKE: ${commandId}`);
			return this._request('executeCommand', { command: commandId, args: args.map(a => {
				try { return JSON.parse(JSON.stringify(a)); } catch { return String(a); }
			}) }, commandId === 'python.setInterpreter' ? { timeoutMs: 120000 } : undefined);
		});
		this._registeredCommands.set(commandId, disposable);
	}

	private _typeOverrideInstalled = false;
	private _installTypeCommandOverride(): void {
		if (this._typeOverrideInstalled) {
			return;
		}
		this._typeOverrideInstalled = true;
		this.logService.info('[ExtHost] installing type command override (extension registered type handler)');
		const disposable = CommandsRegistry.registerCommand('type', (_accessor, args: { text: string }) => {
			if (!this._connected) {
				return this.commandService.executeCommand('default:type', args);
			}
			return this._request('executeCommand', {
				command: 'type',
				args: [args],
			}, { timeoutMs: 2000 }).catch(() => {
				return this.commandService.executeCommand('default:type', args);
			});
		});
		this._registeredCommands.set('type', disposable);
	}

	private _findTrackedEditor(editorId: string): ICodeEditor | undefined {
		return this._trackedEditors.get(editorId)?.editor;
	}

	private _applyEditorOperation(msg: {
		type: 'tryEditorEdit' | 'tryInsertSnippet'; editorId: string; version: number;
		options?: { undoStopBefore?: boolean; undoStopAfter?: boolean; keepWhitespace?: boolean };
		edits?: { range: Parameters<typeof toVscRange>[0]; text: string; forceMoveMarkers?: boolean }[];
		ranges?: Parameters<typeof toVscRange>[0][]; template?: string; eol?: 1 | 2;
	}): boolean {
		const editor = this._findTrackedEditor(msg.editorId);
		const model = editor?.getModel();
		if (!editor || !model || editor.getOption(EditorOption.readOnly) || model.getVersionId() !== msg.version) {
			return false;
		}
		const { undoStopBefore = true, undoStopAfter = true, keepWhitespace = false } = msg.options ?? {};
		if (msg.type === 'tryInsertSnippet') {
			const controller = SnippetController2.get(editor);
			const template = msg.template;
			if (!controller || !msg.ranges?.length || typeof template !== 'string') { return false; }
			controller.apply(msg.ranges.map(r => ({ range: Range.lift(toVscRange(r)), template, keepWhitespace })),
				{ undoStopBefore, undoStopAfter, adjustWhitespace: !keepWhitespace });
			return true;
		}
		const edits = (msg.edits ?? []).map(edit => ({
			range: toVscRange(edit.range), text: edit.text, forceMoveMarkers: edit.forceMoveMarkers,
		}));
		if (undoStopBefore) { editor.pushUndoStop(); }
		if (edits.length && !editor.executeEdits('extensionHost', edits)) { return false; }
		if (msg.eol !== undefined) { model.pushEOL(msg.eol === 1 ? EndOfLineSequence.LF : EndOfLineSequence.CRLF); }
		if (undoStopAfter) { editor.pushUndoStop(); }
		return true;
	}

	private _onTrySetSelections(editorId: string, selections: any[]): void {
		const editor = this._findTrackedEditor(editorId);
		if (!editor || !selections?.length) {return;}
		const editorSelections = selections.map((s: any) => ({
			selectionStartLineNumber: (s.anchor?.line ?? 0) + 1,
			selectionStartColumn: (s.anchor?.character ?? 0) + 1,
			positionLineNumber: (s.active?.line ?? 0) + 1,
			positionColumn: (s.active?.character ?? 0) + 1,
		}));
		editor.setSelections(editorSelections);
	}

	private _onTrySetOptions(editorId: string, options: any): void {
		const editor = this._findTrackedEditor(editorId);
		if (!editor || !options) {return;}
		const opts: Record<string, unknown> = {};
		if (options.cursorStyle !== undefined) { opts.cursorStyle = cursorStyleToString(options.cursorStyle); }
		if (options.lineNumbers !== undefined) {
			opts.lineNumbers = ['off', 'on', 'relative', 'interval'][options.lineNumbers] ?? 'off';
		}
		if (Object.keys(opts).length) { editor.updateOptions(opts); }
		const model = editor.getModel();
		if (!model) { return; }
		const { tabSize, insertSpaces, indentSize } = options;
		if (tabSize === 'auto' || insertSpaces === 'auto') {
			const current = model.getOptions();
			model.detectIndentation(typeof insertSpaces === 'boolean' ? insertSpaces : current.insertSpaces,
				typeof tabSize === 'number' ? tabSize : current.tabSize);
		} else if (tabSize !== undefined || insertSpaces !== undefined || indentSize !== undefined) {
			model.updateOptions({ tabSize, insertSpaces, indentSize });
		}
	}

	private _onTryRevealRange(editorId: string, range: any, revealType: number): void {
		const editor = this._findTrackedEditor(editorId);
		if (!editor || !range) {return;}
		const monacoRange = new Range(
			(range.start?.line ?? 0) + 1, (range.start?.character ?? 0) + 1,
			(range.end?.line ?? 0) + 1, (range.end?.character ?? 0) + 1,
		);
		switch (revealType) {
			case 1: editor.revealRangeInCenter(monacoRange); break;
			case 2: editor.revealRangeInCenterIfOutsideViewport(monacoRange); break;
			case 3: editor.revealRangeAtTop(monacoRange); break;
			default: editor.revealRange(monacoRange); break;
		}
	}

	private _refreshVirtualDocument(model: ITextModel): void {
		const request = {};
		this._virtualRefreshes.set(model, request);
		void this._request<{ text: string } | null>('resolveVirtualDocument', { uri: model.uri.toString() }).then(doc => {
			if (doc && !model.isDisposed() && this._virtualRefreshes.get(model) === request) {
				this.modelService.updateModel(model, doc.text);
			}
		}).catch(error => this.logService.warn('[ExtHost] Virtual document refresh failed', error));
	}

	private _onTrySetDecorations(editorId: string, key: string, ranges: any[]): void {
		const editor = this._findTrackedEditor(editorId);
		if (!editor || !key) {return;}
		const decorations = (ranges || []).map((r: any) => {
			const range = r.range || r;
			return {
				range: new Range(
					(range.start?.line ?? 0) + 1, (range.start?.character ?? 0) + 1,
					(range.end?.line ?? 0) + 1, (range.end?.character ?? 0) + 1,
				),
				renderOptions: r.renderOptions,
				hoverMessage: r.hoverMessage,
			};
		});
		(editor as any).setDecorationsByType('sidex-exthost', key, decorations);
	}

	private _onRegisterDecorationType(key: string, options: any): void {
		if (!key || this._decorationTypes.has(key)) {return;}
		try {
			this.codeEditorService.registerDecorationType('sidex-exthost', key, options || {});
			this._decorationTypes.set(key, { dispose: () => this.codeEditorService.removeDecorationType(key) });
		} catch (e) {
			this.logService.warn(`[ExtHost] registerDecorationType failed for ${key}:`, e);
		}
	}

	private _onRemoveDecorationType(key: string): void {
		const entry = this._decorationTypes.get(key);
		if (entry) {
			entry.dispose();
			this._decorationTypes.delete(key);
		}
	}

	private _onRegisterWebviewViewProvider(viewId: string): void {
		if (this._webviewViewDisposables.has(viewId)) {
			if (this._webviewViewsToRestore.delete(viewId)) {
				const handles = (this as any)[`_wvvHandles_${viewId}`] as Map<string, { title?: string }>;
				for (const [webviewHandle, { title }] of handles) {
					void this._request('resolveWebviewView', { viewId, webviewHandle, title }, { timeoutMs: 30000 })
						.catch(error => this.logService.warn(`[ExtHost] Could not restore webview ${viewId}`, error));
				}
			}
			return;
		}
		this.logService.info(`[ExtHost] registerWebviewViewProvider: ${viewId}`);

		const webviewHandles = new Map<string, { view: WebviewView; webview: WebviewView['webview']; title?: string; listeners: IDisposable[] }>();

		const registration = this.webviewViewService.register(viewId, {
			resolve: async (webviewView, _cancellation) => {
				const webviewHandle = generateUuid();
				const listeners: IDisposable[] = [];

				const rootUri = URI.from({ scheme: 'file', path: '/' });
				webviewView.webview.localResourcesRoot = [rootUri];
				webviewView.webview.contentOptions = {
					...webviewView.webview.contentOptions,
					allowScripts: true,
					localResourceRoots: [rootUri],
				};

				listeners.push(webviewView.webview.onMessage(e => {
					this._send({
						id: this._nextId(),
						type: 'webviewViewMessage',
						params: { webviewHandle, message: e.message },
					});
				}));

				listeners.push(webviewView.onDidChangeVisibility(visible => {
					this._send({ id: this._nextId(), type: 'webviewViewVisible', params: { webviewHandle, visible } });
				}));
				listeners.push(webviewView.onDispose(() => {
					this._send({ id: this._nextId(), type: 'webviewViewDispose', params: { webviewHandle } });
					webviewHandles.delete(webviewHandle);
					listeners.forEach(listener => listener.dispose());
				}));
				webviewHandles.set(webviewHandle, { view: webviewView, webview: webviewView.webview, title: webviewView.title, listeners });

				let state: unknown;
				if (webviewView.webview.state) {
					try { state = JSON.parse(webviewView.webview.state); } catch { /* Invalid persisted state. */ }
				}
				await this._request('resolveWebviewView', {
					viewId,
					webviewHandle,
					title: webviewView.title,
					state,
				}, { timeoutMs: 30000 });
			},
		});

		this._webviewViewDisposables.set(viewId, {
			dispose: () => {
				registration.dispose();
				for (const [, entry] of webviewHandles) {
					for (const l of entry.listeners) { l.dispose(); }
				}
				webviewHandles.clear();
			},
		});

		(this as any)[`_wvvHandles_${viewId}`] = webviewHandles;
	}

	private _onWebviewViewHtmlUpdate(webviewHandle: string, html: string): void {
		const handles = this._findWebviewHandles(webviewHandle);
		if (handles) {
			handles.webview.setHtml(html);
		} else {
			this.logService.warn(`[ExtHost] webviewViewHtmlUpdate: handle ${webviewHandle} not found`);
		}
	}

	private _onWebviewViewPostMessage(webviewHandle: string, message: any): void {
		const handles = this._findWebviewHandles(webviewHandle);
		if (handles) {
			handles.webview.postMessage(message);
		} else {
			this.logService.warn(`[ExtHost] webviewViewPostMessage: handle ${webviewHandle} not found`);
		}
	}

	private _onWebviewPostMessage(panelId: string, message: any): void {
		const panel = this._webviewPanels.get(panelId);
		if (panel) {
			panel.webview.postMessage(message);
		}
	}

	private _findWebviewHandles(webviewHandle: string): { view: WebviewView; webview: WebviewView['webview']; listeners: IDisposable[] } | undefined {
		for (const [viewId] of this._webviewViewDisposables) {
			const map = (this as any)[`_wvvHandles_${viewId}`] as Map<string, { view: WebviewView; webview: WebviewView['webview']; listeners: IDisposable[] }> | undefined;
			if (map?.has(webviewHandle)) {
				return map.get(webviewHandle);
			}
		}
		return undefined;
	}

	private _onHandshake(msg: HandshakeMessage): Promise<void> {
		this._restoringCustomEditors = new WeakSet<WebviewInput>();
		clearTimeout(this._handshakeTimer);
		this._handshakeSeen = true;
		this._extensionCount = msg.extensionCount;
		this._activatedCount = 0;
		this._providerSnapshot = undefined;
		this._capabilitiesQueried = false;
		this._completionColdStart = true;
		this._capabilityRetryCount = 0;
		clearTimeout(this._capabilityRetryTimer);
		this._capabilityRetryTimer = undefined;
		this.logService.info(`[ExtHost] handshake received extensions=${msg.extensionCount}; waiting for extension worker state`);

		// A fresh supervisor has no panels to clear. Resetting it from another
		// window would close panels that had already reopened after the restart.
		if (!this._restartedSessionId && !this._reconnectAttempts) {
			void this._request('resetPanels', {}, { timeoutMs: 3000, allowBeforeHandshake: true }).catch(() => {});
		}
		for (const extension of msg.extensions) {
			for (const command of extension.commands ?? []) {
				this._onCommandRegistered(command);
			}
		}

		const socket = this._ws;
		const waitForWorker = async (attempt: number): Promise<void> => {
			const ready = await this._syncExtensionState();
			if (socket !== this._ws || !this._handshakeSeen) { return; }
			if (!ready) {
				if (attempt < 5) {
					setTimeout(() => {
						if (socket === this._ws && this._handshakeSeen) {
							void waitForWorker(attempt + 1).catch(error => this.logService.warn('[ExtHost] Worker readiness retry failed', error));
						}
					}, 1000);
				} else {
					// Let the existing bounded reconnect policy retry this window.
					// Other windows may already be using the shared process.
					this.logService.warn('[ExtHost] Worker readiness timed out, reconnecting this window');
					socket?.close(4002, 'worker readiness timeout');
				}
				return;
			}
			this._syncOpenDocuments();
			this._syncActiveEditor();
			this._startEditorTracking();
			for (const ext of msg.extensions) {
				this._send({ id: this._nextId(), type: 'activateExtension', params: { extensionId: ext.id, startup: true } });
			}
			void this._restartWorkerReady?.complete(true);
			setTimeout(() => {
				if (socket === this._ws && this._handshakeSeen && !this._capabilitiesQueried) {
					this._queryAndRegisterProviders();
				}
			}, 3000);
		};
		return waitForWorker(0);
	}

	private _syncExtensionState(): Promise<boolean> {
		const trace = startupSpan('extension-client');
		const socket = this._ws;
		const started = Date.now();
		return this._request<WindowRegistrations & {
			commands: string[];
			webviewViewProviders: string[];
			customEditorProviders: string[];
			providerCapabilities?: ProviderCapabilities;
			virtualDocumentSchemes?: string[];
			treeDataProviders?: { viewId: string; canSelectMany: boolean; showCollapseAll?: boolean; manageCheckboxStateManually?: boolean; badge?: TreeView['badge']; transfer?: { dragMimeTypes: string[]; dropMimeTypes: string[] } }[];
		}>('getExtensionState', { workbenchCommands: true }, { timeoutMs: 5000, allowBeforeHandshake: true }).then(
			(state) => {
				if (socket !== this._ws) { trace.failed(); return false; }
				if (!state) {
					trace.failed();
					this.logService.warn('[ExtHost] JS extension host did not confirm readiness: empty extension state');
					return false;
				}
				for (const cmd of state.commands) {
					this._onCommandRegistered(cmd);
				}
				for (const viewId of state.webviewViewProviders) {
					try {
						this._onRegisterWebviewViewProvider(viewId);
					} catch (error) {
						this.logService.warn(`[ExtHost] Could not register webview ${viewId}`, error);
					}
				}
				// A shared worker can register or dispose providers while this window is disconnected.
				// Restore its document schemes before _syncOpenDocuments filters existing models.
				if (state.virtualDocumentSchemes) {
					const schemes = new Set(state.virtualDocumentSchemes);
					for (const scheme of this._virtualDocuments.keys()) {
						if (!schemes.has(scheme)) { this._virtualDocuments.deleteAndDispose(scheme); }
					}
					for (const scheme of schemes) { this._onRegisterVirtualDocument(scheme); }
				}
				if (state.treeDataProviders) {
					const views = new Set(state.treeDataProviders.map(provider => provider.viewId));
					for (const viewId of this._treeDataProviders.keys()) {
						if (!views.has(viewId)) { this._onUnregisterTreeDataProvider(viewId); }
					}
					for (const options of state.treeDataProviders) {
						this._onRegisterTreeDataProvider(options.viewId, options.canSelectMany, options);
					}
				}
				if (state.providerCapabilities) {
					this._acceptProviderSnapshot(state.providerCapabilities);
				}
				this._restoreWindowRegistrations(state);
				const kiloCmds = state.commands.filter(c => c.startsWith('kilo-code'));
				this._workerReady = true;
				if (this.terminalService?.onDidCreateInstance && this._tabGroups) { this._getTerminalBridge(); }
				this._workerReadySince = Date.now();
				for (const [key, result] of this._pendingInstalledExtensions) {
					this._pendingInstalledExtensions.delete(key);
					void this._hotLoadInstalledExtension(result);
				}
				trace.ready();
				this.logService.info(`[ExtHost] JS extension host ready commands=${state.commands.length} kilo_commands=${kiloCmds.length} webview_providers=${state.webviewViewProviders.length} elapsed_ms=${Date.now() - started}`);
				if (kiloCmds.length > 0) {
					this.logService.info(`[ExtHost] Kilo commands: ${kiloCmds.join(', ')}`);
				}
				return true;
			},
			(error) => {
				trace.failed();
				if (socket === this._ws) {
					this.logService.warn(`[ExtHost] JS extension host did not confirm readiness: getExtensionState failed elapsed_ms=${Date.now() - started}`, error);
				}
				return false;
			}
		);
	}

	private _getWorkbenchProviders(): WorkbenchProviders {
		const socket = this._ws;
		return this._workbenchProviders ??= this.instantiationService.createInstance(WorkbenchProviders,
			(params: Record<string, unknown>) => socket === this._ws
				? this._request('workbenchProvider', params, { timeoutMs: 300000 })
				: Promise.reject(new Error('Extension host disconnected')),
			(panelId: string, input: WebviewInput) => this._bindWebviewPanel(panelId, input));
	}

	private _getTerminalBridge(): DesktopTerminalBridge {
		const windowId = this._tabGroups!.windowId;
		return this._terminalBridge ??= new DesktopTerminalBridge(this.terminalService, windowId, event => {
			this._send({ type: 'terminalEvent', params: { ...event, windowId } });
		});
	}

	private _getExecutionBridge(): ExtensionExecutionBridge {
		const socket = this._ws;
		const windowId = this._tabGroups?.windowId;
		return this._executionBridge ??= this.instantiationService.createInstance(ExtensionExecutionBridge, {
			windowId,
			registerUriHandler: (owner, displayName) => this.instantiationService.invokeFunction(accessor => {
				// Initialize the extension consent handler first, as MainThreadUrls
				// does. OS callbacks must go through the normal URL service.
				const extensions = accessor.get(IExtensionUrlHandler);
				const urls = accessor.get(IURLService);
				const extensionId = new ExtensionIdentifier(owner);
				const handler = {
					extensionId, extensionDisplayName: displayName,
					handleURL: async (uri: URI) => {
						if (socket !== this._ws || uri.scheme !== 'sidex' || !ExtensionIdentifier.equals(extensionId, uri.authority)) {
							return false;
						}
						return this._request<boolean>('handleUri', { uri, windowId });
					}
				};
				const registration = urls.registerHandler(handler);
				extensions.registerExtensionHandler(extensionId, handler);
				return toDisposable(() => {
					extensions.unregisterExtensionHandler(extensionId);
					registration.dispose();
				});
			}),
			send: params => {
				if (socket === this._ws) { this._send({ type: 'extensionExecution', params: { ...params, windowId } }); }
			},
			request: (params, timeoutMs) => socket === this._ws
				? this._request('extensionExecution', { ...params, windowId }, { timeoutMs })
				: Promise.reject(new Error('Extension host disconnected')),
			reply: (requestId, value) => {
				if (socket === this._ws) { this._send({ type: 'messageResponse', params: { requestId, value } }); }
			},
		});
	}

	private _getExtensionOutput(): DesktopExtensionOutput {
		return this._extensionOutput ??= this._register(this.instantiationService.invokeFunction(accessor =>
			new DesktopExtensionOutput(accessor.get(IOutputService), accessor.get(IViewsService))));
	}

	private _setLanguageStatus(status: ILanguageStatus): void {
		this._languageStatusItems.set(status.id, this.languageStatusService.addStatus(status));
	}

	private _restoreWindowRegistrations(state: WindowRegistrations): void {
		if (state.outputChannels && (state.outputChannels.length || this._extensionOutput)) {
			this._getExtensionOutput().restore(state.outputChannels);
		}
		if (state.languageStatusItems) {
			const live = new Set(state.languageStatusItems.map(item => item.id));
			for (const id of this._languageStatusItems.keys()) {
				if (!live.has(id)) { this._languageStatusItems.deleteAndDispose(id); }
			}
			for (const item of state.languageStatusItems) { this._setLanguageStatus(item); }
		}
		if (state.workbenchProviders) { this._getWorkbenchProviders().restore(state.workbenchProviders); }
		if (state.executionRegistrations) { this._getExecutionBridge().restore(state.executionRegistrations); }
		// An older worker may omit a field. Only an explicit snapshot can
		// tell us which registrations disappeared while disconnected.
		if (state.statusBarItems) {
			const ids = new Set(state.statusBarItems.map(item => item.id));
			for (const id of this._statusBarItems.keys()) {
				if (!ids.has(id)) { this._onStatusBarItemHide(id); }
			}
			for (const item of state.statusBarItems) { this._onStatusBarItemShow(item); }
		}
		if (state.fileWatches) {
			const ids = new Set(state.fileWatches.map(watch => watch.watcherId));
			for (const id of this._activeWatches.keys()) {
				if (!ids.has(id)) { void this._onStopFileWatch(id); }
			}
			for (const { watcherId, paths, pattern, recursive } of state.fileWatches) {
				// A live startFileWatch can precede this reply. A pending start from
				// an older socket, however, will discard its result when it arrives.
				const watch = this._activeWatches.get(watcherId);
				if (!watch || (watch.pendingSocket && watch.pendingSocket !== this._ws)) {
					void this._onStartFileWatch(watcherId, paths, pattern, recursive);
				}
			}
		}
		if (state.languageConfigurations) {
			const languages = new Set(state.languageConfigurations.map(entry => entry.language));
			for (const language of this._langConfigDisposables.keys()) {
				if (!languages.has(language)) { this._onLanguageConfigurationChanged(language, null); }
			}
			for (const { language, configuration } of state.languageConfigurations) {
				this._onLanguageConfigurationChanged(language, configuration);
			}
		}
		if (state.decorationTypes) {
			const keys = new Set(state.decorationTypes.map(entry => entry.key));
			for (const key of this._decorationTypes.keys()) {
				if (!keys.has(key)) { this._onRemoveDecorationType(key); }
			}
			for (const { key, options } of state.decorationTypes) { this._onRegisterDecorationType(key, options); }
		}
	}

	private _acceptProviderSnapshot(caps: ProviderCapabilities): void {
		// Empty snapshots are authoritative too, including after a reconnect
		// where the previous worker may have disposed its last provider.
		const snapshot = new Map<string, string[]>();
		const updates = new Map<string, number>();
		for (const [kind, entries] of Object.entries(caps)) {
			// Most kinds share a selector across providers. Each formatter has
			// its own handle and priority, so preserve their ordered prefix.
			const keys = Array.isArray(entries) && (kind === 'formatting' || kind === 'rangeFormatting')
				? entries.map(entry => JSON.stringify(entry))
				: [JSON.stringify(entries)];
			snapshot.set(kind, keys);
			const previous = this._providerSnapshot?.get(kind);
			let keep = 0;
			while (keep < keys.length && previous?.[keep] === keys[keep]) { keep++; }
			if (keep !== keys.length || keep !== previous?.length) { updates.set(kind, keep); }
		}
		if (!updates.size && snapshot.size === this._providerSnapshot?.size) { return; }
		const trace = startupSpan('extension-providers');
		try {
			this._registerProviders(caps, updates);
			this._providerSnapshot = snapshot;
			this._capabilitiesQueried = true;
			clearTimeout(this._capabilityRetryTimer);
			this._capabilityRetryTimer = undefined;
			trace.ready();
		} catch (error) {
			// One broken provider must not block editor sync or worker readiness.
			this._providerSnapshot = undefined;
			this._capabilitiesQueried = false;
			trace.failed();
			this.logService.warn('[ExtHost] Failed to register language providers', error);
		}
	}

	private _queryAndRegisterProviders(): Promise<void> {
		return this._providerRequestQueue.run(() => this._queryProvidersOnce());
	}

	private async _queryProvidersOnce(): Promise<void> {
		if (!this._connected || !this._handshakeSeen || this._providerSnapshot !== undefined) { return; }
		const trace = startupSpan('extension-providers');
		const socket = this._ws;
		const started = Date.now();
		try {
			const caps = await this._request<ProviderCapabilities>('getProviderCapabilities');
			if (socket !== this._ws || !this._handshakeSeen) { trace.failed(); return; }
			if (!this._workerReady) {
				await this._syncExtensionState();
				if (socket !== this._ws || !this._handshakeSeen) { trace.failed(); return; }
			}
			if (this._providerSnapshot !== undefined) { trace.ready(); return; }
			this.logService.info(`[SideX-JS] provider capabilities kinds=${Object.keys(caps ?? {}).length} elapsed_ms=${Date.now() - started}`);
			if (!caps || Object.keys(caps).length === 0) {
				if (caps && this._providerRegistrations.size) { this._registerProviders(caps); }
				trace.failed();
				if (!this._capabilitiesQueried && this._connected && this._capabilityRetryCount < 5) {
					this._capabilityRetryCount++;
					clearTimeout(this._capabilityRetryTimer);
					this._capabilityRetryTimer = setTimeout(() => {
						this._capabilityRetryTimer = undefined;
						if (this._connected && !this._capabilitiesQueried) {
							this._queryAndRegisterProviders();
						}
					}, 1000);
				}
				return;
			}
			this._capabilitiesQueried = true;
			this._capabilityRetryCount = 0;
			clearTimeout(this._capabilityRetryTimer);
			this._capabilityRetryTimer = undefined;
			this._registerProviders(caps);
			trace.ready();
		} catch (e) {
			trace.failed();
			if (socket !== this._ws || !this._handshakeSeen || this._providerSnapshot !== undefined) { return; }
			this.logService.warn(`[ExtHost] Could not get provider capabilities elapsed_ms=${Date.now() - started}:`, e);
			if (socket === this._ws && this._connected && this._handshakeSeen && !this._capabilityRetryTimer && this._capabilityRetryCount < 5) {
				this._capabilityRetryCount++;
				this._capabilityRetryTimer = setTimeout(() => {
					this._capabilityRetryTimer = undefined;
					this._queryAndRegisterProviders();
				}, 1000);
			}
		}
	}

	private _registerProviders(
		caps: ProviderCapabilities,
		updates: Map<string, number> = new Map(Object.keys(caps).map(kind => [kind, 0])),
	): void {
		for (const [kind, registrations] of this._providerRegistrations) {
			if (!Object.prototype.hasOwnProperty.call(caps, kind)) {
				registrations.forEach(d => d.dispose());
				this._providerRegistrations.delete(kind);
			}
		}
		for (const [kind, keep] of updates) {
			const registrations = this._providerRegistrations.get(kind) ?? [];
			registrations.splice(keep).forEach(d => d.dispose());
			this._providerRegistrations.set(kind, registrations);
			const entries = caps[kind];
			if (Array.isArray(entries) && keep < entries.length) {
				this._registerProviderKind({ [kind]: keep ? entries.slice(keep) : entries }, registrations);
			}
		}
		this.logService.info(`[ExtHost] Registered providers for: ${Object.keys(caps).join(', ')}`);
	}

	private _registerProviderKind(caps: ProviderCapabilities, registrations: IDisposable[]): void {
		// SideX: New capability format — `{selector, extensionId, displayName}[]`.
		// Old format was just `selector[][]` (arrays of selectors). Normalize.
		const normalizeProviders = (raw: unknown): ProviderRegistration[] => {
			if (!Array.isArray(raw)) { return []; }
			return raw.map(entry => {
				if (entry && typeof entry === 'object' && 'selector' in entry) {
					return entry;
				}
				// Legacy: the entry IS the selector array
				return { selector: entry };
			});
		};

		const selectors = (entries: unknown[]): LanguageSelector => {
			const all = normalizeProviders(entries).flatMap(entry => entry.selector ?? '*');
			return all.length ? all as LanguageSelector : '*';
		};

		for (const kind of ['inlineCompletion', 'callHierarchy', 'typeHierarchy', 'onTypeFormatting', 'workspaceSymbol',
			'signatureHelp', 'linkedEditing', 'semanticTokens', 'semanticTokensRange', 'evaluatableExpression', 'inlineValues',
			'multiDocumentHighlight', 'documentPaste', 'documentDrop', 'color'] as const) {
			for (const entry of normalizeProviders(caps[kind])) {
				if (entry.providerId !== undefined) {
					registrations.push(registerDesktopLanguageProvider(kind, entry, this.languageFeatures, (type, params) => this._request(type, params), this._providerChanges));
				}
			}
		}

		if (caps.completion) {
			const triggers = caps.completion.flatMap((entry: any) => entry?.triggerCharacters ?? []);
			registrations.push(
				this.languageFeatures.completionProvider.register(selectors(caps.completion), {
					triggerCharacters: [...new Set<string>(triggers)],
					_debugDisplayName: 'tauriExtHost',
					provideCompletionItems: (model, position, context, _token) =>
						this._provideCompletionItems(model, position, context),
					resolveCompletionItem: async (item, token) => {
						const dto = await this._resolveLanguageItem(item, token);
						const detail = dto && this._tryConvertCompletionItem(dto);
						return detail ? {
							...item, detail: detail.detail, documentation: detail.documentation,
							additionalTextEdits: detail.additionalTextEdits, command: detail.command
						} : item;
					},
				})
			);
		}

		if (caps.hover) {
			// Monaco renders each provider as soon as it resolves. Keep file-wide
			// annotations independent of slower language-specific requests.
			for (const documentWide of [true, false]) {
				const group = caps.hover.filter(entry => (!Array.isArray(entry) && !!entry.documentWide) === documentWide);
				if (group.length) {
					registrations.push(
						this.languageFeatures.hoverProvider.register(selectors(group), {
							provideHover: (model, position) => this._provideHover(model, position, documentWide),
						})
					);
				}
			}
		}

		if (caps.definition) {
			registrations.push(
				this.languageFeatures.definitionProvider.register(selectors(caps.definition), {
					provideDefinition: (model, position, _token) =>
						this._provideDefinition(model, position),
				})
			);
		}

		if (caps.typeDefinition) {
			registrations.push(
				this.languageFeatures.typeDefinitionProvider.register(selectors(caps.typeDefinition), {
					provideTypeDefinition: (model, position, _token) =>
						this._provideGenericLocations('provideTypeDefinition', model, position),
				})
			);
		}

		if (caps.implementation) {
			registrations.push(
				this.languageFeatures.implementationProvider.register(selectors(caps.implementation), {
					provideImplementation: (model, position, _token) =>
						this._provideGenericLocations('provideImplementation', model, position),
				})
			);
		}

		if (caps.declaration) {
			registrations.push(
				this.languageFeatures.declarationProvider.register(selectors(caps.declaration), {
					provideDeclaration: (model, position, _token) =>
						this._provideGenericLocations('provideDeclaration', model, position),
				})
			);
		}

		if (caps.references) {
			registrations.push(
				this.languageFeatures.referenceProvider.register(selectors(caps.references), {
					provideReferences: (model, position, context, _token) =>
						this._provideReferences(model, position, context),
				})
			);
		}

		for (const entry of normalizeProviders(caps.documentSymbol)) {
			registrations.push(this.languageFeatures.documentSymbolProvider.register(selectors([entry]), {
				displayName: typeof entry.metadata?.label === 'string' ? entry.metadata.label : entry.displayName,
				provideDocumentSymbols: model => this._provideDocumentSymbols(model, entry.providerId),
			}));
		}

		for (const entry of normalizeProviders(caps.codeAction)) {
			const kinds = entry.metadata?.providedCodeActionKinds;
			const documentation = entry.metadata?.documentation;
			registrations.push(this.languageFeatures.codeActionProvider.register(selectors([entry]), {
				displayName: entry.displayName, extensionId: entry.extensionId,
				providedCodeActionKinds: Array.isArray(kinds) ? kinds.map(kind => kind.value) : undefined,
				documentation: Array.isArray(documentation) ? documentation.flatMap(item => {
					const command = item?.command;
					return typeof item?.kind?.value === 'string' && typeof command?.command === 'string' ? [{
						kind: item.kind.value,
						command: { id: command.command, title: command.title, arguments: command.arguments },
					}] : [];
				}) : undefined,
				provideCodeActions: (model, range, context) => this._provideCodeActions(model, range, context, entry.providerId),
				resolveCodeAction: async (item, token) => {
					const dto = await this._resolveLanguageItem(item, token);
					return dto ? { ...item, command: dto.command, edit: dto.edit ? this._convertWorkspaceEdit(dto.edit) : item.edit } : item;
				},
			}));
		}

		const changes = this._providerChanges;
		if (caps.codeLens) {
			registrations.push(
				this.languageFeatures.codeLensProvider.register(selectors(caps.codeLens), {
						get onDidChange() { return changes?.forProvider('codeLens', undefined, this); },
					provideCodeLenses: (model, _token) =>
						this._provideCodeLenses(model),
					resolveCodeLens: async (_model, item, token) => {
						const dto = await this._resolveLanguageItem(item, token);
						return dto?.command ? { ...item, command: { id: dto.command.command, title: dto.command.title, arguments: dto.command.arguments } } : item;
					},
				})
			);
		}

		if (caps.formatting) {
			const formatters = normalizeProviders(caps.formatting);
			for (const f of formatters) {
				registrations.push(
					this.languageFeatures.documentFormattingEditProvider.register(selectors([f]), {
						extensionId: f.extensionId ? new ExtensionIdentifier(f.extensionId) : undefined,
						displayName: f.displayName,
						provideDocumentFormattingEdits: (model, options, token) =>
							this._provideFormatting(f, model, options, token),
					})
				);
			}
		}

		if (caps.rangeFormatting) {
			const formatters = normalizeProviders(caps.rangeFormatting);
			for (const f of formatters) {
				registrations.push(
					this.languageFeatures.documentRangeFormattingEditProvider.register(selectors([f]), {
						extensionId: f.extensionId ? new ExtensionIdentifier(f.extensionId) : undefined,
						displayName: f.displayName,
						provideDocumentRangeFormattingEdits: (model, range, options, token) =>
							this._provideFormatting(f, model, options, token, range),
						provideDocumentRangesFormattingEdits: f.supportsRanges
							? (model, ranges, options, token) => this._provideFormatting(f, model, options, token, ranges)
							: undefined,
					})
				);
			}
		}

		if (caps.signatureHelp && normalizeProviders(caps.signatureHelp).every(entry => entry.providerId === undefined)) {
			registrations.push(
				this.languageFeatures.signatureHelpProvider.register(selectors(caps.signatureHelp), {
					signatureHelpTriggerCharacters: ['(', ','],
					signatureHelpRetriggerCharacters: [','],
					provideSignatureHelp: (model, position, _token, context) =>
						this._provideSignatureHelp(model, position, context),
				})
			);
		}

		if (caps.documentHighlight) {
			registrations.push(
				this.languageFeatures.documentHighlightProvider.register(selectors(caps.documentHighlight), {
					provideDocumentHighlights: (model, position, _token) =>
						this._provideDocumentHighlights(model, position),
				})
			);
		}

		if (caps.rename) {
			registrations.push(
				this.languageFeatures.renameProvider.register(selectors(caps.rename), {
					provideRenameEdits: (model, position, newName, _token) =>
						this._provideRenameEdits(model, position, newName),
					resolveRenameLocation: (model, position, _token) =>
						this._resolveRenameLocation(model, position),
				})
			);
		}

		if (caps.documentLink) {
			registrations.push(
				this.languageFeatures.linkProvider.register(selectors(caps.documentLink), {
					provideLinks: (model, _token) =>
						this._provideDocumentLinks(model),
					resolveLink: async (item, token) => {
						const dto = await this._resolveLanguageItem(item, token);
						return dto?.target ? { ...item, url: URI.parse(dto.target), tooltip: dto.tooltip } : item;
					},
				})
			);
		}

		if (caps.foldingRange) {
			registrations.push(
				this.languageFeatures.foldingRangeProvider.register(selectors(caps.foldingRange), {
						get onDidChange() { return changes?.forProvider('foldingRange', undefined, this); },
					provideFoldingRanges: (model, _context, _token) =>
						this._provideFoldingRanges(model),
				})
			);
		}

		if (caps.inlayHint) {
			registrations.push(
				this.languageFeatures.inlayHintsProvider.register(selectors(caps.inlayHint), {
					onDidChangeInlayHints: changes?.forProvider('inlayHint'),
					provideInlayHints: (model, range, _token) =>
						this._provideInlayHints(model, range),
					resolveInlayHint: async (item, token) => {
						const dto = await this._resolveLanguageItem(item, token);
						return dto ? { ...item, ...this._inlayHintDetails(dto) } : item;
					},
				})
			);
		}

		if (caps.selectionRange) {
			registrations.push(
				this.languageFeatures.selectionRangeProvider.register(selectors(caps.selectionRange), {
					provideSelectionRanges: (model, positions, _token) =>
						this._provideSelectionRanges(model, positions),
				})
			);
		}

		if (caps.semanticTokens && normalizeProviders(caps.semanticTokens).every(entry => entry.providerId === undefined)) {
			registrations.push(
				this.languageFeatures.documentSemanticTokensProvider.register(selectors(caps.semanticTokens), {
					getLegend: () => this._semanticTokensLegend,
					provideDocumentSemanticTokens: (model, _lastResultId, _token) =>
						this._provideSemanticTokens(model),
					releaseDocumentSemanticTokens: () => {},
				})
			);
		}

		if (caps.color && normalizeProviders(caps.color).every(entry => entry.providerId === undefined)) {
			registrations.push(
				this.languageFeatures.colorProvider.register(selectors(caps.color), {
					provideDocumentColors: (model, _token) =>
						this._provideDocumentColors(model),
					provideColorPresentations: (_model, _colorInfo, _token) =>
						Promise.resolve([]),
				})
			);
		}
	}


	private _languageListDisposer(items: readonly unknown[]): () => void {
		const socket = this._ws;
		const ids = new Set<number>();
		for (const item of items) {
			const id = (item as { resolveHandle?: { sessionId: number } }).resolveHandle?.sessionId;
			if (id !== undefined) { ids.add(id); }
		}
		return () => {
			if (socket === this._ws) {
				for (const sessionId of ids) {
					this._send({ type: 'desktopLanguageFeature', params: { action: 'release', sessionId } });
				}
			}
			ids.clear();
		};
	}

	private async _resolveLanguageItem(item: unknown, token: _CancellationToken): Promise<any> {
		const handle = (item as { resolveHandle?: { sessionId: number; index: number } }).resolveHandle;
		if (!handle || token.isCancellationRequested) { return undefined; }
		const requestId = generateUuid();
		const listener = token.onCancellationRequested(() => {
			this._send({ type: 'desktopLanguageFeature', params: { action: 'cancel', requestId } });
		});
		try {
			return await raceCancellation(this._request('desktopLanguageFeature', {
				action: 'resolveItem', requestId, sessionId: handle.sessionId, index: handle.index
			}), token);
		} finally {
			listener.dispose();
		}
	}

	private async _provideCompletionItems(
		model: ITextModel,
		position: Position,
		context: CompletionContext,
	): Promise<CompletionList | null> {
		const startedAt = Date.now();
		const languageId = model.getLanguageId();
		const uri = model.uri.toString();
		const uriScheme = model.uri.scheme;
		const pos = `${position.lineNumber}:${position.column}`;
		if (!this._connected || !this._handshakeSeen) {
			if (this._shouldLogFailureBurst('completion-skipped-not-ready')) {
				this.logService.warn(`[ExtHost] completion skipped ${JSON.stringify({ languageId, uriScheme, uri, pos, reason: 'host-not-ready' })}`);
			}
			return null;
		}

		try {
			const timeoutMs = this._completionColdStart ? 20000 : 10000;
			const result = await this._request<{ items: any[]; isIncomplete?: boolean } | null>('provideCompletionItems', {
				...modelToParams(model, position),
				triggerCharacter: context.triggerCharacter,
				triggerKind: context.triggerKind,
			}, { timeoutMs });
			let suggestions = this._normalizeCompletionItems(result?.items ?? [], position);
			let incomplete = !!result?.isIncomplete;
			if (suggestions.length === 0) {
				const fallbackPositions = this._completionFallbackPositions(model, position);
				for (const fallbackPos of fallbackPositions) {
					const fallbackResult = await this._request<{ items: any[]; isIncomplete?: boolean } | null>('provideCompletionItems', {
						...modelToParams(model, fallbackPos),
						triggerCharacter: undefined,
						triggerKind: context.triggerKind,
					}, { timeoutMs: Math.min(timeoutMs, 4000) });
					suggestions = this._normalizeCompletionItems(fallbackResult?.items ?? [], position);
					incomplete ||= !!fallbackResult?.isIncomplete;
					if (suggestions.length > 0) {
						break;
					}
				}
			}
			if (suggestions.length === 0) {
				suggestions = this._fallbackCompletions(model, position);
			}
			this._completionColdStart = false;
			if (!suggestions.length) {
				return null;
			}
			return {
				suggestions,
				incomplete,
				dispose: this._languageListDisposer(suggestions),
			};
		} catch (error) {
			const latencyMs = Date.now() - startedAt;
			if (this._shouldLogFailureBurst('completion-error')) {
				this.logService.warn(`[ExtHost] completion error ${JSON.stringify({
					languageId,
					uriScheme,
					pos,
					latencyMs,
					error: error instanceof Error ? error.message : String(error),
				})}`);
			}
			return null;
		}
	}

	private _completionFallbackPositions(model: ITextModel, position: Position): Position[] {
		const positions: Position[] = [];
		const seen = new Set<string>();
		const push = (lineNumber: number, column: number) => {
			if (lineNumber < 1 || lineNumber > model.getLineCount()) {
				return;
			}
			const maxCol = model.getLineMaxColumn(lineNumber);
			const clampedCol = Math.max(1, Math.min(column, maxCol));
			const key = `${lineNumber}:${clampedCol}`;
			if (seen.has(key)) {
				return;
			}
			seen.add(key);
			positions.push({ lineNumber, column: clampedCol } as Position);
		};

		const wordUntil = model.getWordUntilPosition(position);
		if (wordUntil && wordUntil.startColumn > 0 && wordUntil.startColumn < position.column) {
			push(position.lineNumber, wordUntil.startColumn);
		}
		if (position.column > 2) {
			push(position.lineNumber, position.column - 1);
		}
		const lineContent = model.getLineContent(position.lineNumber);
		const trimmed = lineContent.trim();
		if (trimmed.includes('{') && !trimmed.includes(':')) {
			const firstSelectorChar = lineContent.search(/\S/);
			if (firstSelectorChar >= 0) {
				push(position.lineNumber, firstSelectorChar + 2);
			}
			const braceIndex = lineContent.indexOf('{');
			if (braceIndex > 0) {
				push(position.lineNumber, braceIndex + 1);
			}
		}
		return positions;
	}

	private _fallbackCompletions(model: ITextModel, position: Position): CompletionItem[] {
		const languageId = model.getLanguageId();
		const word = model.getWordUntilPosition(position);
		const prefix = (word?.word ?? '').toLowerCase();
		if (prefix.length === 0) {
			return [];
		}

		const seen = new Set<string>();
		const out: CompletionItem[] = [];
		const push = (label: string, kind = CompletionItemKind.Text) => {
			if (!label || label.toLowerCase() === prefix || seen.has(label)) {
				return;
			}
			if (!label.toLowerCase().startsWith(prefix)) {
				return;
			}
			seen.add(label);
			out.push({
				label,
				kind,
				insertText: label,
				range: {
					startLineNumber: position.lineNumber,
					startColumn: word.startColumn,
					endLineNumber: position.lineNumber,
					endColumn: word.endColumn,
				},
			} as CompletionItem);
		};

		const text = sanitizeForExtHost(model.getValue());
		const re = /[A-Za-z_][$\w-]{2,}/g;
		let m: RegExpExecArray | null = null;
		while ((m = re.exec(text)) !== null) {
			push(m[0], CompletionItemKind.Text);
			if (out.length >= 300) {
				break;
			}
		}

		if (languageId === 'typescript' || languageId === 'typescriptreact' || languageId === 'javascript' || languageId === 'javascriptreact') {
			for (const kw of ['const', 'let', 'var', 'function', 'return', 'import', 'from', 'export', 'default', 'if', 'else', 'for', 'while', 'switch', 'case', 'break', 'continue', 'try', 'catch', 'finally', 'class', 'extends', 'implements', 'interface', 'type', 'async', 'await', 'new', 'this', 'super']) {
				push(kw, CompletionItemKind.Keyword);
			}
		}

		if (out.length > 0 && this._shouldLogFailureBurst('completion-local-fallback', 3000)) {
			this.logService.info(`[ExtHost] completion local-fallback ${JSON.stringify({ languageId, prefix, count: out.length })}`);
		}
		return out;
	}

	private _escapeForRegExp(value: string): string {
		return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	}

	private _fallbackHover(model: ITextModel, position: Position): Hover | null {
		const word = model.getWordAtPosition(position);
		if (!word?.word) {
			return null;
		}

		const escaped = this._escapeForRegExp(word.word);
		const occurrenceCount = (sanitizeForExtHost(model.getValue()).match(new RegExp(`\\b${escaped}\\b`, 'g')) || []).length;
		const label = occurrenceCount === 1 ? 'occurrence' : 'occurrences';
		const hover: Hover = {
			contents: [
				{ value: `\`${word.word}\`` },
				{ value: `${occurrenceCount} ${label} in file` },
			],
			range: {
				startLineNumber: position.lineNumber,
				startColumn: word.startColumn,
				endLineNumber: position.lineNumber,
				endColumn: word.endColumn,
			},
		};

		if (this._shouldLogFailureBurst('hover-local-fallback', 3000)) {
			this.logService.info(`[ExtHost] hover local-fallback ${JSON.stringify({ languageId: model.getLanguageId(), word: word.word })}`);
		}
		return hover;
	}

	private _fallbackDefinition(model: ITextModel, position: Position): Location | Location[] | null {
		const word = model.getWordAtPosition(position);
		if (!word?.word) {
			return null;
		}

		const escaped = this._escapeForRegExp(word.word);
		const declarationPatterns = [
			new RegExp(`\\b(?:const|let|var)\\s+${escaped}\\b`),
			new RegExp(`\\bfunction\\s+${escaped}\\b`),
			new RegExp(`\\bclass\\s+${escaped}\\b`),
			new RegExp(`\\binterface\\s+${escaped}\\b`),
			new RegExp(`\\btype\\s+${escaped}\\b`),
			new RegExp(`\\b(?:export\\s+)?(?:default\\s+)?${escaped}\\s*[:=]\\s*`),
		];

		for (let lineNumber = 1; lineNumber <= model.getLineCount(); lineNumber++) {
			const line = model.getLineContent(lineNumber);
			for (const pattern of declarationPatterns) {
				const match = pattern.exec(line);
				if (!match) {
					continue;
				}

				const symbolIndex = line.indexOf(word.word, match.index);
				if (symbolIndex < 0) {
					continue;
				}

				const location: Location = {
					uri: model.uri,
					range: new Range(lineNumber, symbolIndex + 1, lineNumber, symbolIndex + 1 + word.word.length),
				};
				if (this._shouldLogFailureBurst('definition-local-fallback', 3000)) {
					this.logService.info(`[ExtHost] definition local-fallback ${JSON.stringify({ languageId: model.getLanguageId(), word: word.word, lineNumber })}`);
				}
				return location;
			}
		}

		return null;
	}

	private async _provideHover(model: ITextModel, position: Position, documentWide = false): Promise<Hover | null> {
		try {
			const result = await this._request<{ contents: Array<Hover['contents'][number] | string>; range?: any } | null>('provideHover', {
				...modelToParams(model, position), documentWide,
			});
			if (!result?.contents?.length) {
				return documentWide ? null : this._fallbackHover(model, position);
			}
			const word = result.range ? null : model.getWordAtPosition(position);
			return {
				contents: result.contents.map(content => typeof content === 'string' ? { value: content } : content),
				range: result.range ? toVscRange(result.range) : new Range(
					position.lineNumber, word?.startColumn ?? position.column,
					position.lineNumber, word?.endColumn ?? position.column,
				),
			};
		} catch (error) {
			if (this._shouldLogFailureBurst('hover-error', 3000)) {
				this.logService.warn(`[ExtHost] hover error ${(error as Error)?.message ?? String(error)}`);
			}
			return documentWide ? null : this._fallbackHover(model, position);
		}
	}

	private async _provideDefinition(model: ITextModel, position: Position): Promise<Location | Location[] | null> {
		try {
			const result = await this._request<any>('provideDefinition', modelToParams(model, position));
			const locations = this._convertLocations(result);
			return locations.length ? locations : isTypeScriptModel(model) ? null : this._fallbackDefinition(model, position);
		} catch (error) {
			if (this._shouldLogFailureBurst('definition-error', 3000)) {
				this.logService.warn(`[ExtHost] definition error ${(error as Error)?.message ?? String(error)}`);
			}
			return isTypeScriptModel(model) ? null : this._fallbackDefinition(model, position);
		}
	}

	private async _provideGenericLocations(method: string, model: ITextModel, position: Position): Promise<Location | Location[] | null> {
		try {
			const result = await this._request<any>(method, modelToParams(model, position));
			return result ? this._convertLocations(result) : null;
		} catch {
			return null;
		}
	}

	private async _provideReferences(model: ITextModel, position: Position, context: { includeDeclaration: boolean }): Promise<Location[]> {
		try {
			const result = await this._request<any[]>('provideReferences', { ...modelToParams(model, position), context });
			return this._convertLocations(result);
		} catch {
			return [];
		}
	}

	private async _provideDocumentSymbols(model: ITextModel, providerId?: number): Promise<DocumentSymbol[] | null> {
		try {
			const result = await this._request<any[]>('provideDocumentSymbols', {
				providerId,
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
			});
			if (!Array.isArray(result) || !result.length) {
				return null;
			}
			return result.map(s => this._convertDocumentSymbol(s));
		} catch {
			return null;
		}
	}

	private async _provideCodeActions(
		model: ITextModel,
		rangeOrSelection: any,
		context: any,
		providerId?: number,
	): Promise<CodeActionList | null> {
		try {
			const range = {
				start: { line: rangeOrSelection.startLineNumber - 1, character: rangeOrSelection.startColumn - 1 },
				end: { line: rangeOrSelection.endLineNumber - 1, character: rangeOrSelection.endColumn - 1 },
			};
			const result = await this._request<any[]>('provideCodeActions', {
				providerId,
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
				range,
				context: { diagnostics: context.markers, triggerKind: context.trigger, only: typeof context.only === 'string' ? context.only : context.only?.value },
			});
			if (!Array.isArray(result) || !result.length) {
				return null;
			}
			return {
				actions: result.map(a => ({
					resolveHandle: a.resolveHandle,
					title: a.title,
					kind: a.kind,
					diagnostics: a.diagnostics || [],
					isPreferred: a.isPreferred || false,
					disabled: a.disabled,
					edit: a.edit ? this._convertWorkspaceEdit(a.edit) : undefined,
					command: a.command,
				})),
				dispose: this._languageListDisposer(result),
			} as CodeActionList;
		} catch {
			return null;
		}
	}

	private async _provideCodeLenses(model: ITextModel): Promise<CodeLensList | null> {
		try {
			const result = await this._request<any[]>('provideCodeLenses', {
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
			});
			if (!Array.isArray(result) || !result.length) {
				return null;
			}
			return {
				lenses: result.map(l => ({
					resolveHandle: l.resolveHandle,
					range: toVscRange(l.range),
					command: l.command ? { id: l.command.command || l.command.id, title: l.command.title, arguments: l.command.arguments } : undefined,
				})),
				dispose: this._languageListDisposer(result),
			};
		} catch {
			return null;
		}
	}

	private async _provideFormatting(
		formatter: ProviderRegistration, model: ITextModel, options: FormattingOptions, token: _CancellationToken, range?: Range | Range[]
	): Promise<TextEdit[] | null> {
		const version = model.getVersionId();
		const stale = () => token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version;
		if (stale()) { return null; }
		const requestId = generateUuid();
		const languageId = model.getLanguageId();
		const scope = { resource: model.uri, overrideIdentifier: languageId };
		const settings = () => {
			const path = this.configurationService.getValue<string | null>('oxc.fmt.configPath', scope);
			return {
				'oxc.fmt.configPath': path?.trim() || null,
				'oxc.fmt.disableNestedConfig': this.configurationService.getValue<boolean>('oxc.fmt.disableNestedConfig', scope) === true
			};
		};
		const cancel = () => this._send({ type: 'cancelFormatting', params: { requestId, windowId: this._tabGroups?.windowId } });
		const listener = token.onCancellationRequested(cancel);
		try {
			const scopedSettings = formatter.extensionId?.toLowerCase() === 'oxc.oxc-vscode' ? settings() : undefined;
			if (scopedSettings) {
				// External formatters report no resolved path. Only claim the setting we supplied.
				reportFormatDetails(token, {
					source: 'extension-setting', requestedConfigPath: scopedSettings['oxc.fmt.configPath'],
					disableNestedConfig: scopedSettings['oxc.fmt.disableNestedConfig']
				});
			}
			const serializeRange = (r: Range) => ({
				start: { line: r.startLineNumber - 1, character: r.startColumn - 1 },
				end: { line: r.endLineNumber - 1, character: r.endColumn - 1 },
			});
			const result = await this._request<any[]>(range ? 'provideRangeFormatting' : 'provideFormatting', {
				requestId, scopedSettings, windowId: this._tabGroups?.windowId, text: model.getValue(),
				providerId: formatter.providerId,
				extensionId: formatter.extensionId,
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version,
				options,
				range: range && !Array.isArray(range) ? serializeRange(range) : undefined,
				ranges: Array.isArray(range) ? range.map(serializeRange) : undefined,
			});
			if (stale() || languageId !== model.getLanguageId() || (scopedSettings && JSON.stringify(settings()) !== JSON.stringify(scopedSettings))) {
				reportFormatDetails(token, { result: 'cancelled', reason: 'stale' });
				return null;
			}
			if (!result) { return null; }
			if (!Array.isArray(result) || result.some(edit => !isWireRange(edit?.range) || typeof edit.newText !== 'string')) {
				throw new Error(localize('invalidFormatEdits', 'The formatter returned invalid text edits.'));
			}
			return result.map(e => ({ range: toVscRange(e.range), text: e.newText }));
		} catch (error) {
			const timeout = error instanceof Error && error.message.startsWith('ExtHost request') && error.message.includes('timed out');
			if (timeout) { cancel(); }
			reportFormatDetails(token, { result: stale() ? 'cancelled' : 'failed', reason: timeout ? 'timeout' : 'provider-error' });
			if (!stale()) {
				const name = formatter.displayName || formatter.extensionId || model.getLanguageId();
				this.notificationService.error(localize('formatterFailed', 'Formatting with {0} failed: {1}', name,
					error instanceof Error ? error.message : String(error)));
			}
			return null;
		} finally {
			listener.dispose();
		}
	}

	private async _provideSignatureHelp(model: ITextModel, position: Position, context: any): Promise<SignatureHelpResult | null> {
		try {
			const result = await this._request<any>('provideSignatureHelp', {
				...modelToParams(model, position),
				context: { triggerKind: context.triggerKind, triggerCharacter: context.triggerCharacter, isRetrigger: context.isRetrigger },
			});
			if (!result?.signatures?.length) {
				return null;
			}
			return {
				value: {
					signatures: result.signatures.map((s: any) => ({
						label: s.label,
						activeParameter: s.activeParameter,
						documentation: s.documentation ? { value: typeof s.documentation === 'string' ? s.documentation : s.documentation.value || '' } : undefined,
						parameters: (s.parameters || []).map((p: any) => ({
							label: p.label,
							documentation: p.documentation ? { value: typeof p.documentation === 'string' ? p.documentation : p.documentation.value || '' } : undefined,
						})),
					})),
					activeSignature: result.activeSignature ?? 0,
					activeParameter: result.activeParameter ?? 0,
				},
				dispose: () => {},
			};
		} catch {
			return null;
		}
	}

	private async _provideDocumentHighlights(model: ITextModel, position: Position): Promise<DocumentHighlight[] | null> {
		try {
			const result = await this._request<any[]>('provideDocumentHighlight', modelToParams(model, position));
			if (!Array.isArray(result) || !result.length) {
				return null;
			}
			return result.map(h => ({
				range: toVscRange(h.range),
				kind: h.kind ?? DocumentHighlightKind.Text,
			}));
		} catch {
			return null;
		}
	}

	private async _provideRenameEdits(model: ITextModel, position: Position, newName: string): Promise<WorkspaceEdit & Rejection | null> {
		try {
			const result = await this._request<any>('provideRename', {
				...modelToParams(model, position),
				newName,
			});
			if (!result?.edits?.length) {
				return null;
			}
			return this._convertWorkspaceEdit(result);
		} catch {
			return null;
		}
	}

	private async _resolveRenameLocation(model: ITextModel, position: Position): Promise<RenameLocation | null> {
		try {
			const result = await this._request<any>('prepareRename', modelToParams(model, position));
			if (!result?.range) {
				return null;
			}
			return {
				range: toVscRange(result.range),
				text: result.placeholder || model.getWordAtPosition(position)?.word || '',
			};
		} catch {
			return null;
		}
	}

	private async _provideDocumentLinks(model: ITextModel): Promise<ILinksList | null> {
		try {
			const result = await this._request<any[]>('provideDocumentLinks', {
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
			});
			if (!Array.isArray(result) || !result.length) {
				return null;
			}
			return {
				dispose: this._languageListDisposer(result),
				links: result.map(l => ({
					resolveHandle: l.resolveHandle,
					tooltip: l.tooltip,
					range: toVscRange(l.range),
					url: l.target ? URI.parse(l.target) : undefined,
				})),
			};
		} catch {
			return null;
		}
	}

	private async _provideFoldingRanges(model: ITextModel): Promise<FoldingRange[] | null> {
		try {
			const result = await this._request<any[]>('provideFoldingRanges', {
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
			});
			if (!Array.isArray(result) || !result.length) {
				return null;
			}
			return result.map(f => ({
				start: f.start + 1,
				end: f.end + 1,
				kind: f.kind !== undefined ? { value: f.kind } : undefined,
			}));
		} catch {
			return null;
		}
	}

	private _inlayHintDetails(hint: any) {
		return {
			tooltip: hint.tooltip,
			textEdits: hint.textEdits?.map((edit: any) => ({ range: toVscRange(edit.range), text: edit.newText })),
		};
	}

	private async _provideInlayHints(model: ITextModel, range: any): Promise<InlayHintList | null> {
		try {
			const r = {
				start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
				end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
			};
			const result = await this._request<any[]>('provideInlayHints', {
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
				range: r,
			});
			if (!Array.isArray(result) || !result.length) {
				return null;
			}
			return {
				hints: result.map(h => ({
					resolveHandle: h.resolveHandle,
					...this._inlayHintDetails(h),
					label: typeof h.label === 'string' ? h.label : (Array.isArray(h.label) ? h.label.map((p: any) => ({ label: p.value || '' })) : String(h.label)),
					position: toVscPosition(h.position),
					kind: h.kind,
					paddingLeft: h.paddingLeft,
					paddingRight: h.paddingRight,
				})),
				dispose: this._languageListDisposer(result),
			};
		} catch {
			return null;
		}
	}


	private _canSyncExtHostDocument(scheme: string): boolean {
		return scheme === 'untitled' || isSyncedModelScheme(scheme) || this._virtualDocuments.has(scheme);
	}

	private _syncOpenDocuments(): void {
		if (!this._documentsSyncInitialized) {
			this._documentsSyncInitialized = true;
			this._register(this.modelService.onModelAdded(model => {
				if (this._canSyncExtHostDocument(model.uri.scheme)) {
					this._notifyDocumentOpened(model);
					this._trackDocumentChanges(model);
				}
			}));
			if (this.modelService.onModelLanguageChanged) {
				this._register(this.modelService.onModelLanguageChanged(({ model }) => {
					const uri = model.uri.toString();
					if (this._hostDocumentVersions.has(uri)) {
						this._send({ id: this._nextId(), type: 'documentLanguageChanged', params: { uri, languageId: model.getLanguageId() } });
					}
				}));
			}
			this._register(this.modelService.onModelRemoved(model => {
				const uri = model.uri.toString();
				if (!this._hostDocumentVersions.has(uri)) {
					return;
				}
				this._hostDocumentVersions.delete(uri);
				const listener = this._modelContentListeners.get(uri);
				if (listener) {
					listener.dispose();
					this._modelContentListeners.delete(uri);
				}
				this._send({ id: this._nextId(), type: 'documentClosed', params: { uri } });
			}));
			this._register(this.textFileService.files.onDidSave((e) => {
				this._send({
					id: this._nextId(),
					type: 'documentSaved',
					params: { uri: e.model.resource.toString() },
				});
			}));
		}

		for (const model of this.modelService.getModels()) {
			if (this._canSyncExtHostDocument(model.uri.scheme)) {
				this._notifyDocumentOpened(model);
				this._trackDocumentChanges(model);
			}
		}
	}

	private _notifyDocumentOpened(model: ITextModel): void {
		// Preserve exact UTF-16 offsets, including CRLF and invisible characters.
		const text = model.getValue();
		this._hostDocumentVersions.set(model.uri.toString(), model.getVersionId());
		this._send({
			id: this._nextId(),
			type: 'documentOpened',
			params: {
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
				text,
				encoding: this.textFileService.getEncoding?.(model.uri),
				isDirty: this.textFileService.isDirty(model.uri),
			},
		});
	}

	private _trackDocumentChanges(model: ITextModel): void {
		const uri = model.uri.toString();
		if (this._modelContentListeners.has(uri)) {
			return;
		}
		const disposable = model.onDidChangeContent(e => {
			if (!this._connected) {
				return;
			}
			const changes = e.changes.map(c => ({
				range: {
					start: { line: c.range.startLineNumber - 1, character: c.range.startColumn - 1 },
					end: { line: c.range.endLineNumber - 1, character: c.range.endColumn - 1 },
				},
				rangeOffset: c.rangeOffset,
				rangeLength: c.rangeLength,
				text: c.text,
			}));
			const previousVersion = this._hostDocumentVersions.get(uri);
			const version = model.getVersionId();
			const snapshot = previousVersion === undefined || e.isFlush || e.isEolChange || version <= previousVersion;
			this._hostDocumentVersions.set(uri, version);
			this._send({
				id: this._nextId(),
				type: 'documentChanged',
				params: {
					uri: model.uri.toString(),
					version,
					isDirty: this.textFileService.isDirty(model.uri),
					reason: e.isUndoing ? 1 : e.isRedoing ? 2 : undefined,
					...(snapshot ? { text: model.getValue() } : { previousVersion }),
					changes,
				},
			});
		});
		this._modelContentListeners.set(uri, disposable);
	}

	private async _updateExtensionConfiguration(msg: {
		key: string; value?: unknown; resource?: string; target?: number; languageId?: string; overrideInLanguage?: boolean;
	}): Promise<void> {
		const { key, languageId } = msg;
		if (typeof key !== 'string' || !key || /^telemetry(?:\.|$)/i.test(key) || (msg.target != null && ![1, 2, 3].includes(msg.target))) {
			throw new Error('Invalid setting');
		}
		const resource = msg.resource ? URI.parse(msg.resource, true) : undefined;
		const scope = Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).getConfigurationProperties()[key]?.scope;
		const folderDefault = resource && this.workspaceContextService.getWorkbenchState() === WorkbenchState.WORKSPACE &&
			(scope === ConfigurationScope.RESOURCE || scope === ConfigurationScope.LANGUAGE_OVERRIDABLE);
		const target = msg.target === 1 ? ConfigurationTarget.USER :
			msg.target === 3 || (msg.target == null && folderDefault) ? ConfigurationTarget.WORKSPACE_FOLDER : ConfigurationTarget.WORKSPACE;
		if (target === ConfigurationTarget.WORKSPACE_FOLDER && (!resource || !this.workspaceContextService.getWorkspaceFolder(resource))) {
			throw new Error('Unknown workspace folder');
		}
		const current = this.configurationService.inspect(key, { resource, overrideIdentifier: languageId });
		const layer = target === ConfigurationTarget.USER ? current.user : target === ConfigurationTarget.WORKSPACE ? current.workspace : current.workspaceFolder;
		const applyLanguage = msg.overrideInLanguage ?? (layer?.override !== undefined);
		await this.configurationService.updateValue(key, msg.value, { resource, overrideIdentifier: applyLanguage ? languageId : undefined }, target, { donotNotifyError: true });
		// Publish before resolving update(), including when the write was a no-op.
		this._sendExtensionSettings();
	}

	private _syncActiveEditor(): void {
		const activateCustomEditors = () => {
			for (const editor of this.editorService.visibleEditors) {
				const panel = editor as WebviewInput;
				if (panel.extensionCustomEditor && !this._restoringCustomEditors.has(panel)) {
					this._restoringCustomEditors.add(panel);
					this._send({ type: 'activateByEvent', params: { event: 'onCustomEditor:' + panel.viewType } });
				}
			}
		};
		activateCustomEditors();
		if (this._activeEditorSyncInitialized) {
			return;
		}
		this._activeEditorSyncInitialized = true;
		this._register(this.editorService.onDidVisibleEditorsChange(activateCustomEditors));
		const profiles = this.instantiationService.invokeFunction(a => a.get(ITerminalProfileService));
		const syncShell = () => {
			const shell = profiles.getDefaultProfile()?.path ?? profiles.availableProfiles.find(profile => profile.isDefault)?.path;
			if (shell && this._connected) { this._send({ type: 'defaultShellChanged', params: { shell } }); }
		};
		this._register(profiles.onDidChangeAvailableProfiles(syncShell));
		this._register(this.configurationService.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('terminal.integrated.defaultProfile')) { syncShell(); }
		}));
		void profiles.profilesReady.then(syncShell);
		if (this.logService?.onDidChangeLogLevel) {
			this._register(this.logService.onDidChangeLogLevel(level => {
				if (this._connected) { this._send({ type: 'logLevelChanged', params: { level } }); }
			}));
		}
		if (this.userDataProfileService?.onDidChangeCurrentProfile) {
			this._register(this.userDataProfileService.onDidChangeCurrentProfile(() => {
				if (this._connected) { this._sendWorkspaceFolders(); }
			}));
		}
		if (this.themeService) {
			this._register(this.themeService.onDidColorThemeChange(theme => {
				if (this._connected) {
					this._send({ type: 'colorThemeChanged', params: { kind: this._colorThemeKind(theme.type), windowId: this._tabGroups?.windowId } });
				}
			}));
		}
		if (this.workspaceTrustManagementService) {
			this._register(this.workspaceTrustManagementService.onDidChangeTrust(() => {
				if (this._connected) { this._sendWorkspaceFolders(); }
			}));
		}
		this._register(this.workspaceContextService.onDidChangeWorkspaceFolders(() => this._sendWorkspaceFolders()));
		this._register(this.configurationService.onDidChangeConfiguration(() => {
			if (this._connected) {
				this._sendExtensionSettings();
			}
		}));
		this._register(this.editorService.onDidActiveEditorChange(() => {
			if (this._connected) {
				this._sendActiveEditor();
			}
		}));
	}

	private _colorThemeKind(type?: string): number {
		return type === 'light' ? 1 : type === 'hcDark' ? 3 : type === 'hcLight' ? 4 : 2;
	}

	private async _updateWorkspaceFolders(msg: {
		windowId: string; start: number; deleteCount: number; expectedRoots: string[];
		foldersToAdd: { uri: string; name?: string }[];
	}): Promise<boolean> {
		if (!msg.windowId || msg.windowId !== this._tabGroups?.windowId) { return false; }
		// Compare every index, including the scheme and authority of virtual roots.
		// A stale request must never remove the folder now occupying that index.
		const current = this.workspaceContextService.getWorkspace().folders;
		if (current.length !== msg.expectedRoots.length || current.some((f, i) =>
			(f.uri.scheme === 'file' ? f.uri.fsPath : f.uri.toString()) !== msg.expectedRoots[i])) { return false; }
		if (![msg.start, msg.deleteCount].every(n => Number.isInteger(n) && n >= 0) ||
			msg.start + msg.deleteCount > current.length) { return false; }
		const additions = msg.foldersToAdd.map(f => ({ uri: URI.parse(f.uri, true), name: f.name }));
		if (additions.some(f => f.uri.scheme !== 'file' && !this.fileService?.hasProvider(f.uri) &&
			!current.some(item => item.uri.scheme === f.uri.scheme && item.uri.authority === f.uri.authority))) { return false; }
		await this.instantiationService.invokeFunction(accessor =>
			accessor.get(IWorkspaceEditingService).updateFolders(msg.start, msg.deleteCount, additions, true));
		return true;
	}

	private _sendWorkspaceFolders(): void {
		// A workspaceContains activation can read settings as soon as initialize arrives.
		this._sendExtensionSettings();
		const workspace = this.workspaceContextService.getWorkspace();
		const localFolders = workspace.folders.filter(folder => folder.uri.scheme === 'file');
		const workspaceFolders = localFolders.map(folder => folder.uri.fsPath);
		const profile = this.userDataProfileService?.currentProfile;
		this._send({ id: this._nextId(), type: 'initialize', params: {
			workspaceFolders, windowId: this._tabGroups?.windowId, workspaceId: workspace.id, appLanguage: this._appLanguage,
			...(workspace.configuration || workspace.folders.length ? {
				workspaceFolderNames: localFolders.map(folder => folder.name),
				// Workspace activation, local file searches and OS watches only get
				// local paths. The extension API also needs the full ordered URI list.
				...(localFolders.length === workspace.folders.length ? {} : {
					workspaceRoots: workspace.folders.map(folder => ({ uri: folder.uri.toString(), name: folder.name }))
				}),
				workspaceFoldersEditable: true,
				workspaceName: this.instantiationService?.invokeFunction(accessor => accessor.get(ILabelService).getWorkspaceLabel(workspace)),
				workspaceFile: workspace.configuration?.toString()
			} : {}),
			profileId: profile?.id, isDefaultProfile: profile?.isDefault,
			...(this.environmentVariableService ? { environmentVariableCollections: DesktopTerminalBridge.environmentSnapshot(this.environmentVariableService) } : {}),
			isTrusted: this.workspaceTrustManagementService?.isWorkspaceTrusted() ?? false
		} });
	}

	private _sendExtensionSettings(): void {
		const { default: registered, user, workspace, workspaceFolder, memory } = this.configurationService.keys();
		const data = this.configurationService.getConfigurationData();
		const folders = data?.folders.map(([, model]) => model) ?? [];
		const registry = new Set(registered);
		// Keep unregistered application data out of the worker. Python and Oxc
		// can activate before their contribution points have been processed.
		const allowed = (key: string) => !key.startsWith('[') && !/^telemetry(?:\.|$)/i.test(key) &&
			(registry.has(key) || /^(python|python-envs|oxc)\./.test(key));
		const keys = new Set([...user, ...workspace, ...workspaceFolder, ...memory ?? [], ...folders.flatMap(model => model.keys)].filter(allowed));
		const languages = new Map<string, Set<string>>();
		if (data) {
			for (const model of [data.defaults, data.application, data.userLocal, data.userRemote, data.workspace, ...folders]) {
				for (const override of model?.overrides ?? []) {
					for (const id of override.identifiers) {
						for (const key of override.keys.filter(allowed)) {
							keys.add(key);
							if (!languages.has(id)) { languages.set(id, new Set()); }
							languages.get(id)!.add(key);
						}
					}
				}
			}
		}
		// Share defaults across folders. Only inspect resource-specific keys per folder.
		const defaults = Object.fromEntries((data?.defaults?.keys ?? []).filter(allowed).map(key => [
			key, key.split('.').reduce<unknown>((obj, part) => (obj as Record<string, unknown>)?.[part], data?.defaults.contents)
		]));
		const resources = this.workspaceContextService.getWorkspace().folders
			.map(folder => folder.uri).filter(uri => uri.scheme === 'file');
		const scopes = [undefined, ...resources].map(resource => ({
			folder: resource?.fsPath,
			settings: Object.fromEntries([...keys].map(key => {
				const { value, defaultValue, userValue, workspaceValue, workspaceFolderValue } =
					this.configurationService.inspect(key, { resource });
				return [key, { value, defaultValue, globalValue: userValue, workspaceValue, workspaceFolderValue }];
			})),
			languages: Object.fromEntries([...languages].map(([id, names]) => [id, Object.fromEntries([...names].map(key => {
				const config = this.configurationService.inspect(key, { resource, overrideIdentifier: id });
				return [key, {
					value: config.value, defaultLanguageValue: config.default?.override, globalLanguageValue: config.user?.override,
					workspaceLanguageValue: config.workspace?.override, workspaceFolderLanguageValue: config.workspaceFolder?.override
				}];
			}))])),
		}));
		this._send({ type: 'setConfiguration', params: {
			scopes, defaults, logLevel: this.logService?.getLevel?.(), windowId: this._tabGroups?.windowId, colorThemeKind: this._colorThemeKind(this.themeService?.getColorTheme().type),
			supportsConfigurationUpdate: typeof this.configurationService.updateValue === 'function'
		} });
	}

	private _sendActiveEditor(): void {
		const model = getCodeEditor(this.editorService.activeTextEditorControl)?.getModel();
		if (model && this._canSyncExtHostDocument(model.uri.scheme)) {
			this._send({
				id: this._nextId(),
				type: 'activeEditorChanged',
				params: {
					uri: model.uri.toString(),
					languageId: model.getLanguageId(),
				},
			});
		} else {
			this._send({ id: this._nextId(), type: 'activeEditorChanged', params: { uri: null } });
		}
	}

	private _startEditorTracking(): void {
		if (this._updateTrackedEditors) {
			this._updateTrackedEditors();
			return;
		}

		const getEditorId = (editor: ICodeEditor): string => {
			const model = editor.getModel();
			return `${editor.getId()},${model?.id ?? 'null'}`;
		};

		const shouldTrack = (editor: ICodeEditor): boolean => {
			if ((editor as any).isSimpleWidget) {return false;}
			const model = editor.getModel();
			return !!model && this._canSyncExtHostDocument(model.uri.scheme);
		};

		const getEditorState = (editor: ICodeEditor) => {
			const model = editor.getModel()!;
			const selections = editor.getSelections() || [];
			const pane = this.editorService.visibleEditorPanes.find(p => getCodeEditor(p.getControl()) === editor);
			const visibleRanges = editor.getVisibleRanges() || [];
			return {
				id: getEditorId(editor),
				documentUri: model.uri.toString(),
				selections: selections.map((s: any) => ({
					anchor: { line: s.selectionStartLineNumber - 1, character: s.selectionStartColumn - 1 },
					active: { line: s.positionLineNumber - 1, character: s.positionColumn - 1 },
				})),
				options: {
					tabSize: model.getOptions().tabSize,
					insertSpaces: model.getOptions().insertSpaces,
					indentSize: model.getOptions().indentSize,
					cursorStyle: editor.getOption?.(EditorOption.cursorStyle) ?? 1,
					lineNumbers: editor.getOption?.(EditorOption.lineNumbers)?.renderType ?? 1,
				},
				visibleRanges: visibleRanges.map((r: any) => ({
					start: { line: r.startLineNumber - 1, character: r.startColumn - 1 },
					end: { line: r.endLineNumber - 1, character: r.endColumn - 1 },
				})),
				viewColumn: pane ? editorGroupToColumn(this.editorGroupsService, pane.group) + 1 : 1,
			};
		};

		const sendDelta = (removed: string[], added: any[], newActive: string | null | undefined) => {
			if (!this._connected) {return;}
			const delta: any = {};
			if (removed.length) {delta.removedEditors = removed;}
			if (added.length) {delta.addedEditors = added;}
			if (newActive !== undefined) {delta.newActiveEditor = newActive;}
			if (Object.keys(delta).length > 0) {
				this._send({ id: this._nextId(), type: 'editorsDelta', params: delta });
			}
		};

		const trackEditor = (editor: ICodeEditor) => {
			if (!shouldTrack(editor)) {return;}
			const editorId = getEditorId(editor);
			if (this._trackedEditors.has(editorId)) {return;}

			const listeners: IDisposable[] = [];

			listeners.push(editor.onDidChangeCursorSelection((e) => {
				if (!this._connected) {return;}
				const model = editor.getModel();
				if (!model || !this._canSyncExtHostDocument(model.uri.scheme)) {return;}
				const allSelections = editor.getSelections() || [];
				this._send({
					id: this._nextId(),
					type: 'editorPropertiesChanged',
					params: {
						editorId,
						selections: {
							selections: allSelections.map((s: any) => ({
								anchor: { line: s.selectionStartLineNumber - 1, character: s.selectionStartColumn - 1 },
								active: { line: s.positionLineNumber - 1, character: s.positionColumn - 1 },
							})),
							source: e.source || 'keyboard',
						},
						options: null,
						visibleRanges: null,
					},
				});
			}));

			const sendOptions = () => {
				if (!this._connected) {return;}
				const model = editor.getModel();
				if (!model) {return;}
				this._send({
					id: this._nextId(),
					type: 'editorPropertiesChanged',
					params: {
						editorId,
						selections: null,
						options: {
							tabSize: model.getOptions().tabSize,
							insertSpaces: model.getOptions().insertSpaces,
							indentSize: model.getOptions().indentSize,
							cursorStyle: editor.getOption?.(EditorOption.cursorStyle) ?? 1,
							lineNumbers: editor.getOption?.(EditorOption.lineNumbers)?.renderType ?? 1,
						},
						visibleRanges: null,
					},
				});
			};
			listeners.push(editor.onDidChangeConfiguration(sendOptions));
			if (editor.onDidChangeModelOptions) { listeners.push(editor.onDidChangeModelOptions(sendOptions)); }

			listeners.push(editor.onDidScrollChange(() => {
				if (!this._connected) {return;}
				const vr = editor.getVisibleRanges() || [];
				this._send({
					id: this._nextId(),
					type: 'editorPropertiesChanged',
					params: {
						editorId,
						selections: null,
						options: null,
						visibleRanges: vr.map((r: any) => ({
							start: { line: r.startLineNumber - 1, character: r.startColumn - 1 },
							end: { line: r.endLineNumber - 1, character: r.endColumn - 1 },
						})),
					},
				});
			}));

			listeners.push(editor.onKeyDown((e: any) => {
				if (!this._connected) {return;}
				if (e.keyCode === 9 /* Escape */) {
					const cmd = this._registeredCommands.has('extension.vim_escape') ? 'extension.vim_escape' : null;
					if (cmd) {
						e.preventDefault();
						e.stopPropagation();
						this._request('executeCommand', { command: cmd, args: [] }, { timeoutMs: 1000 }).catch(() => {});
					}
				}
			}));

			const model = editor.getModel()!;
			this._trackedEditors.set(editorId, { editor, uri: model.uri.toString(), listeners });
		};

		const _untrackEditor = (editor: ICodeEditor) => {
			const editorId = getEditorId(editor);
			const entry = this._trackedEditors.get(editorId);
			if (entry) {
				entry.listeners.forEach(l => l.dispose());
				this._trackedEditors.delete(editorId);
			}
			return editorId;
		};

		const updateState = () => {
			if (!this._connected) {return;}

			const currentEditors = new Map<string, ICodeEditor>();
			for (const editor of this.codeEditorService.listCodeEditors()) {
				if (shouldTrack(editor)) {
					currentEditors.set(getEditorId(editor), editor);
				}
			}

			const removed: string[] = [];
			for (const [id] of this._trackedEditors) {
				if (!currentEditors.has(id)) {
					const entry = this._trackedEditors.get(id)!;
					entry.listeners.forEach(l => l.dispose());
					this._trackedEditors.delete(id);
					removed.push(id);
				}
			}

			const added: any[] = [];
			for (const [id, editor] of currentEditors) {
				if (!this._trackedEditors.has(id)) {
					trackEditor(editor);
					added.push(getEditorState(editor));
				}
			}

			let activeId: string | null = null;
			for (const [id, editor] of currentEditors) {
				if (editor.hasTextFocus()) {
					activeId = id;
					break;
				}
			}
			if (!activeId) {
				// When focus is in the sidebar, use the modified side of a diff.
				// The diff control itself has a pair of models and no document URI.
				const editor = getCodeEditor(this.editorService.activeTextEditorControl);
				if (editor) {
					const id = getEditorId(editor);
					if (currentEditors.has(id)) {
						activeId = id;
					}
				}
			}

			let activeChanged: string | null | undefined;
			if (!this._initialEditorsDeltaSent) {
				activeChanged = activeId;
				this._activeTrackedEditorId = activeId;
				this._initialEditorsDeltaSent = true;
			} else {
				activeChanged = activeId !== this._activeTrackedEditorId ? activeId : undefined;
				if (activeChanged !== undefined) {this._activeTrackedEditorId = activeId;}
			}

			sendDelta(removed, added, activeChanged);
		};

		this._updateTrackedEditors = updateState;

		const handleAddedEditor = (editor: ICodeEditor) => {
			const listeners: IDisposable[] = [];
			listeners.push(editor.onDidChangeModel(() => updateState()));
			listeners.push(editor.onDidFocusEditorText(() => updateState()));
			updateState();
			return listeners;
		};

		for (const existingEditor of this.codeEditorService.listCodeEditors()) {
			handleAddedEditor(existingEditor);
		}

		this._register(this.codeEditorService.onCodeEditorAdd((editor) => {
			handleAddedEditor(editor);
		}));
		this._register(this.codeEditorService.onCodeEditorRemove(() => updateState()));
		this._register(this.editorService.onDidActiveEditorChange(() => updateState()));
		const syncViewColumns = () => {
			if (!this._connected) { return; }
			for (const pane of this.editorService.visibleEditorPanes) {
				const editor = getCodeEditor(pane.getControl());
				if (!editor || !this._trackedEditors.has(getEditorId(editor))) { continue; }
				this._send({ type: 'editorPropertiesChanged', params: {
					editorId: getEditorId(editor), viewColumn: editorGroupToColumn(this.editorGroupsService, pane.group) + 1
				} });
			}
		};
		this._register(this.editorGroupsService.onDidMoveGroup(syncViewColumns));
		this._register(this.editorService.onDidVisibleEditorsChange(syncViewColumns));

		updateState();
	}


	private static readonly _DIAG_OWNER = 'tauriExtHost';

	private _onDiagnosticsChanged(uri: string, diagnostics: any[], owner = TauriExtensionHostContribution._DIAG_OWNER): void {
		if (!uri) {
			return;
		}
		const resource = URI.parse(uri);
		const markers: IMarkerData[] = (diagnostics || []).map(d => {
			const sev = d.severity === 0 ? MarkerSeverity.Error
				: d.severity === 1 ? MarkerSeverity.Warning
				: d.severity === 2 ? MarkerSeverity.Info
				: MarkerSeverity.Hint;
			const value = d.code?.value ?? d.code;
			let code: IMarkerData['code'];
			if (typeof value === 'string' || typeof value === 'number') {
				const target = d.code?.target;
				code = typeof target?.scheme === 'string' && target.scheme
					? { value: String(value), target: URI.revive(target) }
					: String(value);
			}
			return {
				severity: sev,
				message: d.message || '',
				source: d.source || '',
				code,
				tags: d.tags,
				relatedInformation: d.relatedInformation?.flatMap((info: any) => {
					const { uri, range } = info.location ?? {};
					if (!uri?.scheme || !range?.start || !range?.end) { return []; }
					return [{
						message: info.message, resource: URI.revive(uri),
						startLineNumber: range.start.line + 1, startColumn: range.start.character + 1,
						endLineNumber: range.end.line + 1, endColumn: range.end.character + 1,
					}];
				}),
				startLineNumber: (d.range?.start?.line ?? 0) + 1,
				startColumn: (d.range?.start?.character ?? 0) + 1,
				endLineNumber: (d.range?.end?.line ?? 0) + 1,
				endColumn: (d.range?.end?.character ?? 0) + 1,
			};
		});
		this.markerService.changeOne(owner, resource, markers);
	}


	private async _onApplyEdit(edits: any[], token?: _CancellationToken, undoRedoGroupId?: number, isRefactoring?: boolean): Promise<boolean> {
		if (token?.isCancellationRequested || !edits?.length) { return false; }
		const resources = edits.map(e => {
			if (e.oldUri || e.newUri) {
				const options = { ...e.options };
				if (typeof e.contents === 'string') { options.contents = Promise.resolve(decodeBase64(e.contents)); }
				return new ResourceFileEdit(e.oldUri ? URI.parse(e.oldUri) : undefined,
					e.newUri ? URI.parse(e.newUri) : undefined, options, e.metadata);
			}
			if (!e.uri || !isWireRange(e.range) || typeof e.newText !== 'string') {
				throw new Error('Invalid workspace text edit');
			}
			return new ResourceTextEdit(URI.parse(e.uri), {
				range: toVscRange(e.range), text: e.newText, insertAsSnippet: e.insertAsSnippet,
				eol: e.newEol === 1 || e.newEol === 2 ? e.newEol - 1 : undefined,
			}, e.versionId, e.metadata);
		});
		return (await this.bulkEditService.apply(resources, { token, undoRedoGroupId, respectAutoSaveConfig: isRefactoring })).isApplied;
	}

	private readonly _saveParticipants = new Map<string, _CancellationToken>();

	private _registerWorkspaceParticipants(): void {
		this._register(this.textFileService.files.addSaveParticipant({
			participate: async (model, context, _progress, token) => {
				const uri = model.resource.toString();
				if (!this._workerReady || !model.textEditorModel || !this._hostDocumentVersions.has(uri) || token.isCancellationRequested) { return; }
				const saveId = generateUuid();
				this._saveParticipants.set(saveId, token);
				try {
					await this._request('documentWillSave', {
						saveId, uri, version: model.textEditorModel.getVersionId(), reason: context.reason,
					}, { timeoutMs: 1750 });
				} finally { this._saveParticipants.delete(saveId); }
			},
		}));

		// Working-copy operations include explorer actions and bulk edits. Raw
		// file-service events also include external writes and workspace.fs.
		const describe = (operation: FileOperation, files: readonly SourceTargetPair[]) => {
			if (!this._workerReady || !files.length || operation === FileOperation.WRITE) { return undefined; }
			const kind = operation === FileOperation.MOVE ? 'rename' : operation === FileOperation.DELETE ? 'delete' : 'create';
			return { kind, files: files.map(f => ({ source: f.source?.toString(), target: f.target.toString() })) };
		};
		const participating = new Set<string>();
		this._register(this.workingCopyFileService.addFileOperationParticipant({
			participate: async (files, operation, undoInfo, timeout, token) => {
				const data = describe(operation, files);
				if (!data || undoInfo?.isUndoing || token.isCancellationRequested || data.files.some(f => participating.has(f.target))) { return; }
				const operationId = generateUuid();
				const edits = await raceCancellation(
					this._request<any[]>('fileOperationWillRun', { ...data, timeout, operationId }, { timeoutMs: timeout }), token
				).finally(() => {
					if (token.isCancellationRequested) { this._send({ type: 'cancelFileOperation', params: { operationId } }); }
				});
				if (!edits?.length || token.isCancellationRequested) { return; }
				// Additional file edits must not re-enter the same will-event indefinitely.
				const targets = edits.map(e => e.newUri ?? e.oldUri).filter(Boolean);
				targets.forEach(uri => participating.add(uri));
				try {
					await this._onApplyEdit(edits, token, undoInfo?.undoRedoGroupId);
				} finally { targets.forEach(uri => participating.delete(uri)); }
			},
		}));
		this._register(this.workingCopyFileService.onDidRunWorkingCopyFileOperation(e => {
			const data = describe(e.operation, e.files);
			if (data) { this._send({ type: 'fileOperationDidRun', params: data }); }
		}));
	}


	private async _onShowNotebookDocument(uri: string, options?: { preview?: boolean; preserveFocus?: boolean; viewColumn?: number }): Promise<boolean> {
		try {
			const column = options?.viewColumn;
			const group = column ? columnToEditorGroup(this.editorGroupsService, this.configurationService, column > 0 ? column - 1 : column) : undefined;
			return !!await this.editorService.openEditor({
				resource: URI.parse(uri),
				options: {
					override: 'sidex.ipynb',
					pinned: options?.preview === undefined ? undefined : !options.preview,
					preserveFocus: options?.preserveFocus,
				},
			}, group);
		} catch { return false; }
	}

	private async _onShowTextDocument(
		uri: string, options?: { preview?: boolean; preserveFocus?: boolean; viewColumn?: number; selection?: Parameters<typeof toVscRange>[0] },
		contents?: string, languageId?: string
	): Promise<{ editorId: string } | { error: string }> {
		try {
			const resource = URI.parse(uri);
			const initialize = resource.scheme === 'untitled' && typeof contents === 'string' && !this.modelService.getModel(resource);
			const column = options?.viewColumn;
			const group = column ? columnToEditorGroup(this.editorGroupsService, this.configurationService, column > 0 ? column - 1 : column) : undefined;
			const pane = await this.editorService.openEditor({
				resource,
				...(initialize ? { contents, languageId } : {}),
				options: {
					pinned: options?.preview === undefined ? undefined : !options.preview,
					preserveFocus: options?.preserveFocus,
					selection: options?.selection && toVscRange(options.selection),
				},
			}, group);
			if (!pane) { return { error: 'Opening editor cancelled' }; }
			const editor = getCodeEditor(pane.getControl());
			// Enqueue the editor delta on this socket before acknowledging the open.
			this._updateTrackedEditors?.();
			for (const [editorId, entry] of this._trackedEditors) {
				if (entry.editor === editor) { return { editorId }; }
			}
			return { error: 'No text editor available for ' + uri };
		} catch (error) {
			return { error: String(error) };
		}
	}

	private async _onShowQuickPick(requestId: number, items: { label: string; detail?: string; description?: string; picked?: boolean }[], options: any): Promise<void> {
		const socket = this._ws;
		let value: number | number[] | undefined;
		try {
			const pickItems = items.map((item, index) => ({ ...item, index }));
			const pickOptions = {
				title: options.title, prompt: options.prompt, placeHolder: options.placeHolder ?? options.placeholder,
				matchOnDetail: options.matchOnDetail, matchOnDescription: options.matchOnDescription, ignoreFocusLost: options.ignoreFocusOut,
			};
			value = options.canPickMany
				? (await this.quickInputService.pick(pickItems, { ...pickOptions, canPickMany: true }))?.map(item => item.index)
				: (await this.quickInputService.pick(pickItems, pickOptions))?.index;
		} catch (error) {
			this.logService.warn('[ExtHost] Quick pick failed', error);
		} finally {
			if (socket === this._ws) {
				this._send({ id: this._nextId(), type: 'messageResponse', params: { requestId, value } });
			}
		}
	}

	private readonly _extensionMessageRequests = new Map<string, Promise<number | undefined>>();

	private async _onShowMessageRequest(
		requestId: number, severity: string, message: string, items: string[],
		modal = false, detail?: string, closeIndex = -1,
	): Promise<void> {
		const socket = this._ws;
		const key = JSON.stringify([severity, message, items, modal, detail, closeIndex]);
		let value: number | undefined;
		if (modal || message.trim()) {
			let pending = this._extensionMessageRequests.get(key);
			if (!pending) {
				const level = severity === 'error' ? _Severity.Error : severity === 'warning' ? _Severity.Warning : _Severity.Info;
				const choices = items.map((label, index) => ({ label, run: () => index }));
				if (modal) {
					pending = this.dialogService.prompt<number>({
						type: level,
						message,
						detail,
						buttons: choices.filter((_, index) => index !== closeIndex),
						cancelButton: choices[closeIndex] ?? (choices.length > 0 ? true : undefined),
					}).then(result => result.result);
				} else {
					pending = new Promise(resolve => {
						this.notificationService.prompt(level, message, items.map((label, index) => ({
							label, run: () => resolve(index),
						})), {
							priority: level === _Severity.Info ? NotificationPriority.DEFAULT : NotificationPriority.SILENT,
							onCancel: () => resolve(undefined),
						});
					});
				}
				this._extensionMessageRequests.set(key, pending);
			}
			try {
				value = await pending;
			} catch {
				value = undefined;
			} finally {
				if (this._extensionMessageRequests.get(key) === pending) {
					this._extensionMessageRequests.delete(key);
				}
			}
		}
		if (socket === this._ws) {
			this._send({ id: this._nextId(), type: 'messageResponse', params: { requestId, value } });
		}
	}

	private _langConfigDisposables = new Map<string, IDisposable>();

	private _onLanguageConfigurationChanged(language: string, config: any): void {
		if (!language) {
			return;
		}
		this._langConfigDisposables.get(language)?.dispose();
		this._langConfigDisposables.delete(language);
		if (!config) {
			return;
		}

		const langConfig: LanguageConfiguration = {};
		if (config.comments) {
			langConfig.comments = {
				lineComment: config.comments.lineComment ?? null,
				blockComment: config.comments.blockComment ?? null,
			};
		}
		if (config.brackets) {
			langConfig.brackets = config.brackets;
		}
		if (config.autoClosingPairs) {
			langConfig.autoClosingPairs = config.autoClosingPairs;
		} else if (config.__characterPairSupport) {
			langConfig.autoClosingPairs = config.__characterPairSupport.autoClosingPairs;
		}
		if (config.__electricCharacterSupport?.docComment) {
			const { open, close } = config.__electricCharacterSupport.docComment;
			langConfig.__electricCharacterSupport = { docComment: { open, close } };
		}
		if (config.surroundingPairs) {
			langConfig.surroundingPairs = config.surroundingPairs;
		}
		if (config.wordPattern) {
			try { langConfig.wordPattern = new RegExp(config.wordPattern, config.wordPatternFlags); } catch { /* ignore invalid regex */ }
		}
		// A worker from before the upgrade sent plain pattern sources.
		type Pattern = string | { pattern: string; flags?: string };
		const revive = (value: Pattern) => typeof value === 'string' ? new RegExp(value) : new RegExp(value.pattern, value.flags);
		const optional = (value?: Pattern) => value === undefined ? undefined : revive(value);
		const rules = config.indentationRules;
		if (rules) {
			try {
				langConfig.indentationRules = {
					increaseIndentPattern: revive(rules.increaseIndentPattern),
					decreaseIndentPattern: revive(rules.decreaseIndentPattern),
					indentNextLinePattern: optional(rules.indentNextLinePattern),
					unIndentedLinePattern: optional(rules.unIndentedLinePattern),
				};
			} catch { /* ignore invalid regex */ }
		}
		if (Array.isArray(config.onEnterRules)) {
			langConfig.onEnterRules = [];
			for (const rule of config.onEnterRules) {
				try {
					langConfig.onEnterRules.push({
						beforeText: revive(rule.beforeText), afterText: optional(rule.afterText),
						previousLineText: optional(rule.previousLineText), action: rule.action,
					});
				} catch { /* One malformed rule must not disable the rest. */ }
			}
		}

		// Match MainThreadLanguageFeatures: explicit API registrations override manifest defaults.
		const disposable = this.langConfigService.register(language, langConfig, 100);
		this._langConfigDisposables.set(language, disposable);
	}


	private _activeWatches = new Map<number, ExtensionFileWatch>();
	private _tauriWatchUnlisten: (() => void) | undefined;

	private async _onStartFileWatch(watcherId: number, paths: string[], pattern: string, recursive: boolean): Promise<void> {
		const socket = this._ws;
		// Reserve this registration before awaiting Tauri. A worker can stop or reuse the ID meanwhile.
		if (this._activeWatches.has(watcherId)) {
			void this._onStopFileWatch(watcherId);
		}
		const watch: ExtensionFileWatch = { pendingSocket: socket };
		this._activeWatches.set(watcherId, watch);
		const isCurrent = () => this._ws === socket && this._activeWatches.get(watcherId) === watch;
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			if (!isCurrent()) {
				return;
			}

			let fileExtensions: string[] | undefined;
			const extMatch = pattern.match(/\*\.(\w+)$/);
			if (extMatch) {
				fileExtensions = [extMatch[1]];
			}

			// Rust applies ignores to every path component, including the watched root itself.
			const watchGit = paths.every(path => /(?:^|[\\/])\.git(?:[\\/]|$)/.test(path));
			const start = invoke<number>('watch_start', {
				paths,
				options: {
					recursive: recursive !== false,
					debounce_ms: 200,
					file_extensions: fileExtensions,
					ignore_patterns: watchGit ? ['node_modules', '*.log'] : ['node_modules', '.git', '*.log'],
					emit_content: false,
				},
			});
			const tauriWatchId = await (recursive !== false ? workspaceStartup.track(start) : start);
			if (!isCurrent()) {
				await invoke('watch_stop', { id: tauriWatchId });
				return;
			}
			watch.nativeId = tauriWatchId;
			watch.pendingSocket = undefined;
			this.logService.info(`[ExtHost] File watch ${watcherId} started (tauri=${tauriWatchId}) for ${pattern}`);

			if (!this._tauriWatchUnlisten && !this._tauriWatchListenerPromise) {
				this._tauriWatchListenerPromise = this._setupTauriWatchListener()
					.finally(() => {
						this._tauriWatchListenerPromise = undefined;
					});
			}
			await this._tauriWatchListenerPromise;
		} catch (e) {
			this.logService.warn(`[ExtHost] Failed to start file watch for ${pattern}:`, e);
		} finally {
			if (watch.nativeId === undefined && this._activeWatches.get(watcherId) === watch) {
				this._activeWatches.delete(watcherId);
			}
		}
	}

	private async _onStopFileWatch(watcherId: number): Promise<void> {
		const tauriWatchId = this._activeWatches.get(watcherId)?.nativeId;
		this._activeWatches.delete(watcherId);
		if (tauriWatchId === undefined) {
			return;
		}
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			await invoke('watch_stop', { id: tauriWatchId });
			this.logService.info(`[ExtHost] File watch ${watcherId} stopped`);
		} catch {
			// best-effort cleanup
		}
	}


	private _toWorkbenchAlignment(apiAlignment: number): StatusbarAlignment {
		return apiAlignment === 2 ? StatusbarAlignment.RIGHT : StatusbarAlignment.LEFT;
	}

	private _makeStatusbarEntry(msg: any) {
		return {
			name: msg.name || msg.id,
			text: msg.text || '',
			ariaLabel: msg.accessibilityInformation?.label || msg.name || msg.id,
			role: msg.accessibilityInformation?.role,
			color: msg.color,
			backgroundColor: msg.backgroundColor,
			tooltip: msg.tooltip || undefined,
			command: msg.commandArguments ? { id: msg.command, title: msg.name || msg.id, arguments: msg.commandArguments } : msg.command || undefined,
		};
	}

	private _onStatusBarItemShow(msg: any): void {
		this.logService.info(`[ExtHost] statusBarItemShow: id=${msg.id} text="${msg.text}" alignment=${msg.alignment} priority=${msg.priority}`);
		const existing = this._statusBarItems.get(msg.id);
		if (existing) {
			existing.update(this._makeStatusbarEntry(msg));
			return;
		}
		try {
			const accessor = this.statusbarService.addEntry(
				this._makeStatusbarEntry(msg),
				msg.id,
				this._toWorkbenchAlignment(msg.alignment),
				msg.priority ?? 0,
			);
			this._statusBarItems.set(msg.id, accessor);
			this.logService.info(`[ExtHost] statusBarItem created: ${msg.id}`);
		} catch (e) {
			this.logService.warn(`[ExtHost] statusBarItemShow failed for ${msg.id}:`, e);
		}
	}

	private _onStatusBarItemUpdate(msg: any): void {
		const accessor = this._statusBarItems.get(msg.id);
		if (accessor) {
			accessor.update(this._makeStatusbarEntry(msg));
		} else {
			this._onStatusBarItemShow(msg);
		}
	}

	private _onStatusBarItemHide(id: string): void {
		const accessor = this._statusBarItems.get(id);
		if (accessor) {
			accessor.dispose();
			this._statusBarItems.delete(id);
		}
	}

	private _onStatusBarItemRemove(id: string): void {
		const accessor = this._statusBarItems.get(id);
		if (accessor) {
			accessor.dispose();
			this._statusBarItems.delete(id);
		}
	}

	private _extTerminals = new Map<string, ITerminalInstance>();
	private readonly _terminalOperations = new SequencerByKey<string>();

	private async _onShowOpenDialog(requestId: number, options: any): Promise<void> {
		const socket = this._ws;
		let value: string[] | undefined;
		try {
			const result = await this.fileDialogService.showOpenDialog({
				title: options.title,
				openLabel: options.openLabel,
				filters: options.filters,
				canSelectFiles: options.canSelectFiles !== false,
				canSelectFolders: options.canSelectFolders === true,
				canSelectMany: options.canSelectMany === true,
				defaultUri: options.defaultUri ? URI.parse(options.defaultUri) : undefined,
			});
			value = result?.map(uri => uri.toString());
		} catch (error) {
			this.logService.warn('[ExtHost] Open dialog failed', error);
		}
		if (socket === this._ws) {
			this._send({ id: this._nextId(), type: 'messageResponse', params: { requestId, value } });
		}
	}

	private async _onShowSaveDialog(requestId: number, options: any): Promise<void> {
		const socket = this._ws;
		let value: string | undefined;
		try {
			const result = await this.fileDialogService.showSaveDialog({
				title: options.title,
				saveLabel: options.saveLabel,
				filters: options.filters,
				defaultUri: options.defaultUri ? URI.parse(options.defaultUri) : undefined,
			});
			value = result?.toString();
		} catch (error) {
			this.logService.warn('[ExtHost] Save dialog failed', error);
		}
		if (socket === this._ws) {
			this._send({ id: this._nextId(), type: 'messageResponse', params: { requestId, value } });
		}
	}

	private readonly _activeProgressResolvers = new Map<number, () => void>();
	private readonly _activeProgressReports = new Map<number, (step: { message?: string; increment?: number }) => void>();

	private _onProgressStart({ id, location, title, cancellable }: { id: number; location: number | { viewId: string }; title?: string; cancellable?: boolean }): void {
		const progressLocation = typeof location === 'object' ? location.viewId : location === 1 ? ProgressLocation.Scm
			: location === 10 ? ProgressLocation.Window : ProgressLocation.Notification;
		const done = new Promise<void>(resolve => {
			this._activeProgressResolvers.set(id, () => {
				this._activeProgressResolvers.delete(id);
				this._activeProgressReports.delete(id);
				resolve();
			});
		});
		this.progressService.withProgress({ location: progressLocation, title, cancellable }, progress => {
			if (this._activeProgressResolvers.has(id)) {
				this._activeProgressReports.set(id, step => progress.report(step));
			}
			return done;
		}, () => {
			if (cancellable && this._activeProgressResolvers.has(id)) {
				this._send({ type: 'cancelProgress', params: { progressId: id } });
			}
		}).catch(error => {
			this._activeProgressResolvers.get(id)?.();
			this.logService.warn('[ExtHost] Progress failed', error);
		});
	}

	private async _onTerminalMessage(msg: any): Promise<void> {
		if (this._store.isDisposed) { return; }
		const id = msg.terminalId;
		if (msg.type === 'createTerminal') {
			const parent = msg.location?.parentTerminal;
			const parentTerminal = parent && (this._extTerminals.get(parent) ?? this._terminalBridge?.instance(parent));
			const location = parentTerminal ? { parentTerminal } :
				typeof msg.location === 'number' || msg.location?.viewColumn !== undefined ||
				typeof msg.location?.splitActiveTerminal === 'boolean' ? msg.location : undefined;
			const icon = msg.iconPath?.light && msg.iconPath?.dark
				? { light: URI.revive(msg.iconPath.light), dark: URI.revive(msg.iconPath.dark) }
				: msg.iconPath?.scheme ? URI.revive(msg.iconPath) : msg.iconPath;

			const instance = await this.terminalService.createTerminal({
				config: {
					executable: msg.shellPath || undefined,
					args: msg.shellArgs || undefined,
					cwd: msg.cwd || undefined,
					env: msg.env || undefined,
					name: msg.name || undefined,
					initialText: msg.message,
					icon, color: msg.color, shellIntegrationNonce: msg.shellIntegrationNonce,
					strictEnv: msg.strictEnv || false,
					isTransient: msg.isTransient || !!msg.customPty,
					isExtensionOwnedTerminal: true,
					hideFromUser: !!msg.hideFromUser,
					...(msg.customPty ? {
						customPtyImplementation: (_instanceId: number, cols: number, rows: number) => this._getTerminalBridge().createPty(id, cols, rows)
					} : {}),
				},
				location,
			});
			if (this._store.isDisposed) {
				instance.dispose();
				return;
			}
			this._extTerminals.set(id, instance);
			this._terminalBridge?.track(instance, id);
			instance.onDisposed(() => {
				if (this._extTerminals.get(id) === instance) { this._extTerminals.delete(id); }
			});
			if (!msg.hideFromUser && location?.viewColumn === undefined && location !== 2 && parentTerminal?.target !== 2) {
				await this.terminalGroupService.showPanel(false);
			}
			return;
		}

		const instance = this._extTerminals.get(id) ?? this._terminalBridge?.instance(id);
		if (!instance) { return; }
		switch (msg.type) {
			case 'terminalRunCommand':
				await instance.runCommand(msg.command, true);
				break;
			case 'terminalHide':
				if (this.terminalService.activeInstance === instance) { this.terminalGroupService.hidePanel(); }
				break;
			case 'terminalSendText':
				await instance.sendText(msg.text, msg.addNewLine);
				break;
			case 'terminalShow':
				this.terminalService.setActiveInstance(instance);
				await this.terminalGroupService.showPanel(!msg.preserveFocus);
				break;
			case 'terminalDispose':
				this._extTerminals.delete(id);
				instance.dispose();
				break;
		}
	}

	private async _onStartDebugging(msg: {
		requestId: number;
		folder?: UriComponents;
		config: IConfig | string;
		noDebug?: boolean;
		parentSessionId?: string;
		lifecycleManagedByParent?: boolean;
		repl?: 'separate' | 'mergeWithParent';
		compact?: boolean;
		suppressSaveBeforeStart?: boolean;
		suppressDebugToolbar?: boolean;
		suppressDebugStatusbar?: boolean;
		suppressDebugView?: boolean;
		testRun?: { runId: string; taskId: string };
	}): Promise<void> {
		const socket = this._ws;
		let value: boolean | { error: string };
		try {
			const launch = this.debugService.getConfigurationManager().getLaunch(URI.revive(msg.folder));
			const parentSession = msg.parentSessionId ? this.debugService.getModel().getSession(msg.parentSessionId) : undefined;
			const saveBeforeStart = msg.suppressSaveBeforeStart === undefined ? undefined : !msg.suppressSaveBeforeStart;
			value = await this.debugService.startDebugging(launch, msg.config, {
				noDebug: msg.noDebug, parentSession, lifecycleManagedByParent: msg.lifecycleManagedByParent,
				repl: msg.repl, compact: msg.compact, compoundRoot: parentSession?.compoundRoot,
				saveBeforeRestart: saveBeforeStart, testRun: msg.testRun,
				suppressDebugToolbar: msg.suppressDebugToolbar, suppressDebugStatusbar: msg.suppressDebugStatusbar,
				suppressDebugView: msg.suppressDebugView
			}, saveBeforeStart);
		} catch (e) {
			this.logService.warn(`[ExtHost] startDebugging failed:`, e);
			value = { error: e instanceof Error ? e.message : String(e) };
		}
		if (socket === this._ws && msg.requestId !== undefined) {
			this._send({ type: 'messageResponse', params: { requestId: msg.requestId, value } });
		}
	}

	private async _onStopDebugging(sessionId?: string): Promise<void> {
		try {
			if (sessionId) {
				const session = this.debugService.getModel().getSessions().find((s: any) => s.getId() === sessionId);
				if (session) {
					await this.debugService.stopSession(session);
					return;
				}
			}
			await this.debugService.stopSession(undefined);
		} catch (e) {
			this.logService.warn(`[ExtHost] stopDebugging failed:`, e);
		}
	}

	private async _onOpenExternal(url: string): Promise<boolean> {
		try {
			return await this.openerService.open(URI.parse(url), { allowCommands: false, openExternal: true });
		} catch (e) {
			this.logService.warn(`[ExtHost] openExternal failed:`, e);
			return false;
		}
	}

	private _onCustomDocument(msg: {
		windowId: string; panelId: string; key: string; uri: string; dirty: boolean; canUndo: boolean; canRedo: boolean;
	}): void {
		if (!msg.windowId || msg.windowId !== this._tabGroups?.windowId) { return; }
		const { panelId, key } = msg;
		const panel = this._webviewPanels.get(panelId);
		if (!panel || panel.isDisposed()) { return; }
		if (!this._customDocumentCommands) {
			this._customDocumentCommands = true;
			for (const [command, action] of [[UndoCommand, 'undo'], [RedoCommand, 'redo']] as const) {
				this._register(command.addImplementation(105, 'extensionCustomDocument', () => {
					const active = this.editorService.activeEditor;
					for (const input of this._webviewPanels.values()) {
						if (active === input && !input.isDisposed() && (input.webview.isFocused || this.editorService.activeEditorPane?.hasFocus())) {
							return input.runCustomDocumentAction(action);
						}
					}
					return false;
				}));
			}
		}
		const socket = this._ws;
		const request = async (action: string, destination?: string) => {
			if (socket !== this._ws || this._webviewPanels.get(panelId) !== panel || panel.isDisposed()) {
				throw new Error('Custom editor disconnected');
			}
			if (await this._request<boolean>('workbenchProvider', { op: 'customAction', key, panelId, action, destination }, { timeoutMs: 300000 }) !== true) {
				throw new Error('Custom editor action failed: ' + action);
			}
		};
		panel.setCustomDocument({
			dirty: msg.dirty,
			save: () => request('save'),
			saveAs: async () => {
				const destination = await this.fileDialogService.showSaveDialog({ defaultUri: URI.parse(msg.uri) });
				if (!destination) { return false; }
				await request('saveAs', destination.toString());
				return true;
			},
			revert: () => request('revert'),
			undo: msg.canUndo ? () => request('undo') : undefined,
			redo: msg.canRedo ? () => request('redo') : undefined
		});
	}

	private _webviewContentOptions(options: any = {}): WebviewContentOptions {
		return {
			allowScripts: options.enableScripts === true,
			allowForms: options.enableForms,
			enableCommandUris: options.enableCommandUris,
			localResourceRoots: (options.localResourceRoots ?? []).map((root: URI) => URI.revive(root)),
			portMapping: options.portMapping,
		};
	}

	private _onCreateWebviewPanel(msg: any): void {
		try {
			const webviewInput = this.webviewWorkbenchService.openWebview(
				{
					providedViewType: msg.viewType,
					title: msg.title,
					options: {
						retainContextWhenHidden: msg.options?.retainContextWhenHidden ?? false,
						enableFindWidget: msg.options?.enableFindWidget ?? false,
					},
					contentOptions: this._webviewContentOptions(msg.options),
					extension: undefined,
				},
				msg.viewType,
				msg.title,
				undefined,
				{
					preserveFocus: !!msg.preserveFocus,
					group: msg.column ? columnToEditorGroup(this.editorGroupsService, this.configurationService, msg.column > 0 ? msg.column - 1 : msg.column) : undefined,
				},
			);
			webviewInput.extensionCustomEditor = msg.customEditor;
			this._bindWebviewPanel(msg.panelId, webviewInput);
		} catch (e) {
			this.logService.warn(`[ExtHost] createWebviewPanel failed:`, e);
		}
	}

	private _bindWebviewPanel(panelId: string, webviewInput: WebviewInput): () => void {
		this._webviewPanels.set(panelId, webviewInput);
		const sync = () => {
			if (webviewInput.isDisposed() || this._webviewPanels.get(panelId) !== webviewInput) { return; }
			const pane = this.editorService.visibleEditorPanes.find(p => p.input === webviewInput);
			this._send({ type: 'webviewPanelState', params: {
				panelId, active: this.editorService.activeEditor === webviewInput, visible: !!pane,
				viewColumn: pane ? editorGroupToColumn(this.editorGroupsService, pane.group) + 1 : undefined
			} });
		};
		const listeners = [
			this.editorService.onDidActiveEditorChange(sync),
			this.editorService.onDidVisibleEditorsChange(sync),
			this.editorGroupsService.onDidMoveGroup(sync)
		];
		queueMicrotask(sync);
		webviewInput.webview.onMessage(e => {
			this._send({
				id: this._nextId(),
				type: 'webviewMessage',
				params: { panelId: panelId, message: e.message },
			});
		});
		webviewInput.onWillDispose(() => {
			listeners.forEach(listener => listener.dispose());
			this._webviewPanels.delete(panelId);
			this._send({
				id: this._nextId(),
				type: 'webviewPanelClosed',
				params: { panelId: panelId },
			});
		});
		return sync;
	}

	private _onWebviewHtmlUpdate(id: string, html: string): void {
		const panel = this._webviewPanels.get(id);
		if (panel) {
			panel.webview.setHtml(html);
		}
	}

	private _onWebviewPanelUpdate(id: string, title: string): void {
		const panel = this._webviewPanels.get(id);
		if (panel) {
			panel.setWebviewTitle(title);
		}
	}

	private _onWebviewPanelReveal(id: string, viewColumn: number, preserveFocus: boolean): void {
		const panel = this._webviewPanels.get(id);
		if (panel) {
			const group = viewColumn ? columnToEditorGroup(this.editorGroupsService, this.configurationService, viewColumn > 0 ? viewColumn - 1 : viewColumn) : undefined;
			void this.editorService.openEditor(panel, { preserveFocus }, group);
		}
	}

	private async _onWebviewPanelIcon(id: string, light: string | undefined, dark: string | undefined): Promise<void> {
		const panel = this._webviewPanels.get(id);
		if (!panel || (!light && !dark)) { return; }
		try {
			const { invoke } = await import('@tauri-apps/api/core');
			const darkPath = dark || light || '';
			const svgContent = await invoke<string>('read_file', { path: darkPath }).catch(() => '');
			if (svgContent) {
				const dataUri = URI.parse(`data:image/svg+xml;base64,${btoa(svgContent)}`);
				panel.iconPath = { light: dataUri, dark: dataUri };
			}
		} catch {}
	}

	private _onWebviewPanelDispose(id: string): void {
		const panel = this._webviewPanels.get(id);
		if (panel) {
			panel.dispose();
			this._webviewPanels.delete(id);
		}
	}

	private _getOrCreateTreeView(viewId: string): TreeView | null {
		let treeView = this._treeViews.get(viewId);
		if (treeView) {return treeView;}
		const viewsRegistry = Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry);
		const existing = viewsRegistry.getView(viewId) as ITreeViewDescriptor | null;
		if (existing?.treeView) {
			return existing.treeView as unknown as TreeView;
		}
		try {
			treeView = this.instantiationService.createInstance(TreeView, viewId, viewId);
			this._treeViews.set(viewId, treeView);
			const explorerContainer = viewsRegistry.getViewContainer?.('workbench.view.explorer');
			if (explorerContainer) {
				viewsRegistry.registerViews([{
					id: viewId,
					name: { value: viewId, original: viewId },
					ctorDescriptor: new SyncDescriptor(TreeViewPane),
					treeView,
					canToggleVisibility: true,
					collapsed: true,
				} as ITreeViewDescriptor], explorerContainer);
			}
			return treeView;
		} catch (e) {
			this.logService.warn(`[ExtHost] createTreeView failed:`, e);
			return null;
		}
	}

	private _onRegisterTreeDataProvider(viewId: string, canSelectMany = false, options: { showCollapseAll?: boolean; manageCheckboxStateManually?: boolean; badge?: TreeView['badge']; transfer?: { dragMimeTypes: string[]; dropMimeTypes: string[] } } = {}): void {
		const tree = this._getOrCreateTreeView(viewId);
		if (!tree) { return; }
		// Disconnecting releases this window's extension-side tree handles.
		const current = this._treeDataProviders.get(viewId);
		const reuse = current?.tree === tree && current.socket === this._ws && tree.dataProvider;
		if (!reuse) { this._onUnregisterTreeDataProvider(viewId); }
		tree.canSelectMany = canSelectMany;
		tree.showCollapseAllAction = !!options.showCollapseAll;
		tree.manuallyManageCheckboxes = !!options.manageCheckboxStateManually;
		tree.badge = options.badge;
		if (reuse) { return; }
		const transfer = options.transfer;
		if (transfer) {
			const request = async (params: Record<string, unknown>, token: _CancellationToken) => {
				if (token.isCancellationRequested) { return; }
				const requestId = generateUuid();
				const cancel = token.onCancellationRequested(() => this._send({ type: 'cancelTreeTransfer', params: { viewId, requestId } }));
				try {
					return await this._request<[string, string | { name: string; uri?: string; bytes: string }][] | undefined>('treeTransfer', { viewId, requestId, ...params });
				} finally { cancel.dispose(); }
			};
			tree.dragAndDropController = {
				...transfer,
				handleDrag: async (handles, _uuid, token) => {
					const entries = await request({ handles }, token);
					if (!entries || token.isCancellationRequested) { return undefined; }
					const data = new VSDataTransfer();
					for (const [mime, value] of entries) {
						data.append(mime, typeof value === 'string' ? createStringDataTransferItem(value)
							: createFileDataTransferItem(value.name, value.uri ? URI.parse(value.uri) : undefined, async () => new Uint8Array(decodeBase64(value.bytes).buffer)));
					}
					return data;
				},
				handleDrop: async (data, target, token) => {
					const entries: [string, string | { id: string; name: string; uri?: string }][] = [];
					const files: ReturnType<typeof registerTransferFile>[] = [];
					try {
						for (const [mime, item] of data) {
							if (token.isCancellationRequested) { return; }
							const file = item.asFile();
							if (!transfer.dropMimeTypes.includes(mime) && !(file && transfer.dropMimeTypes.includes('files'))) { continue; }
							if (file) {
								const handle = registerTransferFile(file);
								files.push(handle);
								entries.push([mime, { id: handle.id, name: file.name, uri: file.uri?.toString() }]);
							} else {
								entries.push([mime, await item.asString()]);
							}
						}
						if (entries.length) { await request({ entries, target: target?.handle }, token); }
					} finally {
						for (const file of files) { file.dispose(); }
					}
				},
			};
		}
		const send = (event: Record<string, unknown>) => this._send({ type: 'treeViewEvent', params: { viewId, ...event } });
		const listeners = [
			tree.onDidChangeVisibility?.(visible => send({ visible })),
			tree.onDidChangeSelectionAndFocus?.(event => send({ selection: event.selection.map(item => item.handle) })),
			tree.onDidExpandItem?.(item => send({ handle: item.handle, expanded: true })),
			tree.onDidCollapseItem?.(item => send({ handle: item.handle, expanded: false })),
			tree.onDidChangeCheckboxState?.(items => send({ checkboxes: items.map(item => ({ handle: item.handle, checked: !!item.checkbox?.isChecked })) })),
		].filter(Boolean);
		const byHandle = new Map<string, _ITreeItem>();
		this._treeDataProviders.set(viewId, { tree, socket: this._ws, listeners, items: byHandle });
		tree.dataProvider = {
			getChildren: async element => {
				type Item = Omit<_ITreeItem, 'label'> & { label?: string | _ITreeItem['label']; resolvable?: boolean };
				const items = await this._request<Item[]>('getTreeChildren', { viewId, handle: element?.handle });
				const convert = (item: Item): _ITreeItem => ({
					...item,
					label: typeof item.label === 'string' ? { label: item.label } : item.label,
					command: item.command && {
						id: '_sidex.extHost.executeTreeItem', title: item.command.title, originalId: item.command.id,
						arguments: [viewId, item.handle],
					},
				});
				const result = items.map(item => !item.resolvable ? convert(item) : new ResolvableTreeItem(convert(item), async token => {
					if (token.isCancellationRequested) { return undefined; }
					const updated = await this._request<Pick<Item, 'command' | 'tooltip'>>('resolveTreeItem', { viewId, handle: item.handle });
					return !updated || token.isCancellationRequested ? undefined : convert({ ...item, ...updated });
				}));
				for (const item of result) { byHandle.set(item.handle, item); }
				return result;
			},
		};
		if (tree.visible) { send({ visible: true }); }
		this._send({ id: this._nextId(), type: 'activateByEvent', params: { event: `onView:${viewId}` } });
	}

	private async _revealTreeElement({ viewId, path, focus = false, select = true, expand }: IRevealOptions & { viewId: string; path: string[] }): Promise<boolean> {
		const view = await this.instantiationService.invokeFunction(accessor => accessor.get(IViewsService).openView(viewId, focus));
		const state = this._treeDataProviders.get(viewId);
		if (!view || !state) { throw new Error('Tree view unavailable'); }
		if (!path.length) { return true; }
		const { tree, items } = state;
		if (!items.has(path[0])) { await tree.refresh(); }
		for (const handle of path.slice(0, -1)) {
			const parent = items.get(handle);
			if (!parent) { throw new Error('Tree parent not found'); }
			await tree.expand(parent);
		}
		const item = items.get(path[path.length - 1]);
		if (!item || this._treeDataProviders.get(viewId) !== state) { throw new Error('Tree item not found'); }
		await tree.reveal(item);
		if (select) { tree.setSelection([item]); }
		tree.setFocus(focus ? item : undefined);
		let level = [item];
		for (let depth = Math.min(Number(expand ?? 0), 3); depth > 0 && level.length; depth--) {
			await tree.expand(level);
			level = level.flatMap(node => node.children ?? []);
		}
		return true;
	}

	private _onUnregisterTreeDataProvider(viewId: string): void {
		const state = this._treeDataProviders.get(viewId);
		if (!state) { return; }
		for (const listener of state.listeners) { listener.dispose(); }
		state.tree.badge = undefined;
		state.tree.dragAndDropController = undefined;
		state.tree.dataProvider = undefined;
		this._treeDataProviders.delete(viewId);
	}

	private _onTreeViewUpdate(viewId: string, msg: any): void {
		const tv = this._getOrCreateTreeView(viewId);
		if (!tv) {return;}
		if (msg.message !== undefined) {tv.message = msg.message;}
		if (msg.title !== undefined) {tv.title = msg.title;}
		if (msg.description !== undefined) {tv.description = msg.description;}
		if (msg.badge !== undefined) { tv.badge = msg.badge ?? undefined; }
	}

	private async _setupTauriWatchListener(): Promise<void> {
		if (this._tauriWatchUnlisten) {
			return;
		}
		try {
			const { listen } = await import('@tauri-apps/api/event');
			const unlisten = await listen<{ watch_id: number; events: { path: string; kind: string; is_dir: boolean }[] }>(`watch-batch:${getCurrentWindow().label}`, (event) => {
				if (!this._connected) {
					return;
				}
				// The window also receives batches for workbench file providers.
				for (const [watcherId, watch] of this._activeWatches) {
					if (watch.nativeId !== undefined && watch.nativeId === event.payload.watch_id) {
						this._send({
							id: this._nextId(),
							type: 'fileWatchEvent',
							params: { watcherId, events: event.payload.events },
						});
						break;
					}
				}
			});
			if (this._store.isDisposed) {
				unlisten();
			} else {
				this._tauriWatchUnlisten = unlisten;
			}
		} catch (e) {
			this.logService.warn('[ExtHost] Failed to setup Tauri watch listener:', e);
		}
	}


	private async _provideSelectionRanges(model: ITextModel, positions: Position[]): Promise<SelectionRange[][] | null> {
		try {
			const result = await this._request<any[][]>('provideSelectionRanges', {
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
				positions: positions.map(p => ({ line: p.lineNumber - 1, character: p.column - 1 })),
			});
			if (!Array.isArray(result)) {
				return null;
			}
			return result.map(positionRanges => {
				const ranges: SelectionRange[] = [];
				let current: any = Array.isArray(positionRanges) ? positionRanges[0] : positionRanges;
				while (current) {
					ranges.push({ range: toVscRange(current.range || current) });
					current = current.parent;
				}
				return ranges;
			});
		} catch {
			return null;
		}
	}

	private _semanticTokensLegend: SemanticTokensLegend = { tokenTypes: [], tokenModifiers: [] };

	private async _provideSemanticTokens(model: ITextModel): Promise<SemanticTokens | null> {
		try {
			const result = await this._request<any>('provideSemanticTokens', {
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
			});
			if (!result?.data) {
				return null;
			}
			return {
				data: new Uint32Array(result.data),
				resultId: result.resultId,
			};
		} catch {
			return null;
		}
	}

	private async _provideDocumentColors(model: ITextModel): Promise<IColorInformation[] | null> {
		try {
			const result = await this._request<any[]>('provideDocumentColors', {
				uri: model.uri.toString(),
				languageId: model.getLanguageId(),
				version: model.getVersionId(),
			});
			if (!Array.isArray(result) || !result.length) {
				return null;
			}
			return result.map(c => ({
				range: toVscRange(c.range),
				color: { red: c.color.red, green: c.color.green, blue: c.color.blue, alpha: c.color.alpha },
			}));
		} catch {
			return null;
		}
	}


	private _normalizeCompletionItems(items: any[], position?: Position): CompletionItem[] {
		const normalized: CompletionItem[] = [];
		let dropped = 0;
		for (const item of items) {
			const converted = this._tryConvertCompletionItem(item, position);
			if (converted) {
				normalized.push(converted);
			} else {
				dropped++;
			}
		}
		if (dropped > 0 && this._shouldLogFailureBurst('completion-dropped-items', 10000)) {
			this.logService.warn(`[ExtHost] completion dropped malformed items ${JSON.stringify({ dropped, accepted: normalized.length })}`);
		}
		return normalized;
	}

	private _tryConvertCompletionItem(item: any, position?: Position): CompletionItem | null {
		const label = typeof item?.label === 'string'
			? item.label
			: (typeof item?.label?.label === 'string' ? item.label.label : '');
		if (!label.trim()) {
			return null;
		}

		// A fallback probe may have run at the start of the word. Let Monaco
		// supply the default word range if the edit misses the actual cursor.
		const valid = (r: any) => isWireRange(r) && (!position || (
			r.start.line === position.lineNumber - 1 && r.end.line === r.start.line &&
			r.start.character <= position.column - 1 && r.end.character >= position.column - 1
		));
		let range: CompletionItem['range'] = undefined;
		const { inserting, replacing } = item.range ?? {};
		if (valid(item.range)) {
			range = toVscRange(item.range);
		} else if (valid(inserting) && valid(replacing) &&
			inserting.start.line === replacing.start.line && inserting.start.character === replacing.start.character &&
			inserting.end.character <= replacing.end.character) {
			range = { insert: toVscRange(inserting), replace: toVscRange(replacing) };
		}

		const documentationValue = item.documentation === undefined || item.documentation === null
			? undefined
			: (typeof item.documentation === 'string'
				? item.documentation
				: (typeof item.documentation?.value === 'string' ? item.documentation.value : String(item.documentation)));

		return {
			label: typeof item.label === 'string' ? label : { label, detail: item.label.detail, description: item.label.description },
			tags: item.tags,
			resolveHandle: item.resolveHandle,
			kind: typeof item.kind === 'number' ? item.kind : CompletionItemKind.Text,
			detail: typeof item.detail === 'string' ? item.detail : undefined,
			documentation: documentationValue ? {
				value: documentationValue, ...(item.documentationBaseUri ? { baseUri: URI.revive(item.documentationBaseUri) } : {})
			} : undefined,
			insertText: typeof item.insertText === 'string' ? item.insertText : label,
			insertTextRules: (item.isSnippet ? CompletionItemInsertTextRule.InsertAsSnippet : 0) |
				(item.keepWhitespace ? CompletionItemInsertTextRule.KeepWhitespace : 0),
			range,
			additionalTextEdits: Array.isArray(item.additionalTextEdits) ? item.additionalTextEdits
				.filter((edit: any) => isWireRange(edit?.range) && typeof edit.text === 'string')
				.map((edit: any) => ({ range: toVscRange(edit.range), text: edit.text })) : undefined,
			commitCharacters: Array.isArray(item.commitCharacters)
				? item.commitCharacters.filter((c: unknown) => typeof c === 'string' && c.length === 1) : undefined,
			command: typeof item.command?.id === 'string' ? item.command : undefined,
			sortText: typeof item.sortText === 'string' ? item.sortText : undefined,
			filterText: typeof item.filterText === 'string' ? item.filterText : undefined,
			preselect: Boolean(item.preselect),
		} as CompletionItem;
	}

	private _convertLocation(loc: any): LocationLink | null {
		const uri = loc?.targetUri ?? loc?.uri;
		const range = loc?.targetRange ?? loc?.range;
		if (typeof uri !== 'string' || !uri || !isWireRange(range)) { return null; }
		try {
			const result: LocationLink = { uri: URI.parse(uri, true), range: toVscRange(range) };
			if (isWireRange(loc.targetSelectionRange)) { result.targetSelectionRange = toVscRange(loc.targetSelectionRange); }
			if (isWireRange(loc.originSelectionRange)) { result.originSelectionRange = toVscRange(loc.originSelectionRange); }
			return result;
		} catch { return null; }
	}

	private _convertLocations(result: any): LocationLink[] {
		return (Array.isArray(result) ? result : [result]).map(l => this._convertLocation(l)).filter((l): l is LocationLink => l !== null);
	}

	private _convertDocumentSymbol(s: any): DocumentSymbol {
		return {
			name: s.name,
			detail: s.detail || '',
			kind: s.kind ?? SymbolKind.Variable,
			tags: s.tags ?? [],
			range: toVscRange(s.range),
			selectionRange: toVscRange(s.selectionRange || s.range),
			children: (s.children || []).map((c: any) => this._convertDocumentSymbol(c)),
		} as DocumentSymbol;
	}

	private _convertWorkspaceEdit(edit: any): WorkspaceEdit & Rejection {
		const edits: IWorkspaceTextEdit[] = (edit.edits || []).map((e: any) => ({
			resource: URI.parse(e.uri),
			versionId: undefined,
			textEdit: {
				range: toVscRange(e.range),
				text: e.newText,
			},
		}));
		return { edits } as WorkspaceEdit & Rejection;
	}
}

registerWorkbenchContribution2(
	TauriExtensionHostContribution.ID,
	TauriExtensionHostContribution,
	WorkbenchPhase.AfterRestored,
);
