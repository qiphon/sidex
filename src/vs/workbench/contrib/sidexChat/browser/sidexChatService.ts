/*---------------------------------------------------------------------------------------------
 *  Sidex Chat Service — WebSocket client for sidex-server with full workspace context
 *--------------------------------------------------------------------------------------------*/

import { startupSpan } from '../../../../../startup-log.js';
import { runWhenGlobalIdle, TimeoutTimer } from '../../../../base/common/async.js';
import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { workspaceStartup } from '../../../../platform/files/browser/workspaceStartup.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { InstantiationType, registerSingleton } from '../../../../platform/instantiation/common/extensions.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { isCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { LocalToolExecutor, ILocalToolRequest, LOCAL_TOOLS_SUPPORTED } from './localToolExecutor.js';
import { TeamHub } from './teamHub.js';
import type { RecoveryInfo } from './teamCheckpoint.js';
import type { TeamSettings } from './teamSession.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { URI } from '../../../../base/common/uri.js';
import { IExplorerService } from '../../files/browser/files.js';
import { resolveServerEndpoint, serverWsUrl, SERVER_RESTARTED_EVENT } from './localServer.js';
import { readEnabledProviderModels, readModelPreferences } from './modelPreferences.js';
import { WorkspaceIndexScheduler } from './workspaceIndexScheduler.js';
import { ILifecycleService, LifecyclePhase } from '../../../services/lifecycle/common/lifecycle.js';
import { IUpdateService } from '../../../../platform/update/common/update.js';
import { IRecentEditTracker } from '../../sidexComplete/browser/recentEditTracker.js';

export interface IWorkspaceContext {
	activeFile: string | null;
	language: string | null;
	selection: string | null;
	selectionRange: { startLine: number; startColumn: number; endLine: number; endColumn: number } | null;
	workspaceFolders: string[];
	cwd: string;
	openFiles: string[];
}

export interface IChatMessage {
	readonly id?: string;
	role: 'user' | 'assistant' | 'system';
	content: string;
	thinkingContent?: string;
	toolCalls?: IToolCallInfo[];
	timestamp: number;
	checkpointLabel?: string;
}

export interface IToolCallInfo {
	id: string;
	name: string;
	input: string;
	output?: string;
	status: 'running' | 'done' | 'error';
}

export interface IStreamChunk {
	type: 'text' | 'tool_call' | 'tool_result' | 'error' | 'done' | 'session' | 'usage'
		| 'cost_update' | 'cost_summary' | 'mode_change' | 'brief' | 'tick' | 'notice'
		| 'thinking' | 'thinking_done' | 'permission_request' | 'turn_complete'
		| 'subagent_spawned' | 'subagent_update' | 'subagent_complete'
		| 'subagent_start' | 'subagent_running' | 'subagent_done'
		| 'ask_question' | 'checkpoint_created' | 'checkpoint_restored';
	content?: string;
	error?: string;
	done?: boolean;
	tool_calls?: Array<{
		id: string;
		function: { name: string; arguments: string };
	}>;
	tool_call_id?: string;
	tokens_used?: {
		prompt_tokens?: number;
		completion_tokens?: number;
		total_tokens?: number;
	};
	usage?: { input_tokens: number; output_tokens: number };
	cost?: number;
	turn_cost?: number;
	total_cost?: number;
	total_input_tokens?: number;
	total_output_tokens?: number;
	mode?: string;
	// Permission request fields
	tool_name?: string;
	args?: Record<string, unknown>;
	// Subagent fields
	subagent_id?: string;
	subagent_description?: string;
	subagent_model?: string;
	subagent_status?: 'running' | 'completed' | 'failed';
	subagent_prompt?: string;
	subagent_tools?: Array<{ name: string; status: string }>;
	subagent_output?: string;
	// AskQuestion fields
	question_id?: string;
	question_prompt?: string;
	question_options?: Array<{ id: string; label: string }>;
	question_allow_multiple?: boolean;
	question_title?: string;
	// Checkpoint fields
	checkpoint_label?: string;
	checkpoint_timestamp?: number;
	checkpoint_file_count?: number;
	checkpoint_files?: string[];
}

export type ConnectionState = 'disconnected' | 'connecting' | 'connected';
export type AgentMode = 'agent' | 'plan' | 'ask';
export type PermissionMode = 'default' | 'auto_edits' | 'plan_only' | 'auto_all';

export const ISidexChatService = createDecorator<ISidexChatService>('sidexChatService');

export interface ISidexChatService {
	readonly _serviceBrand: undefined;

	readonly messages: readonly IChatMessage[];
	readonly revertedMessages: readonly IChatMessage[];
	readonly connectionState: ConnectionState;
	readonly sessionId: string | null;
	readonly isStreaming: boolean;
	readonly isThinking: boolean;
	readonly currentMode: AgentMode;
	readonly serverModel: string;
	readonly lastPromptTokens: number;
	readonly contextWindow: number;
	readonly workspacePath: string | null;

	readonly onDidReceiveChunk: Event<IStreamChunk>;
	readonly onDidChangeMessages: Event<readonly IChatMessage[]>;
	readonly onDidChangeConnectionState: Event<ConnectionState>;
	readonly onDidChangeStreaming: Event<boolean>;

	readonly teams: TeamHub;
	takeOverTeam(session: string, turn: string): Promise<boolean>;
	resumeTeam(info: RecoveryInfo): Promise<boolean>;
	sendTeam(text: string, comments: string, settings: TeamSettings): Promise<boolean>;
	connect(): void;
	disconnect(): void;
	sendMessage(text: string): void;
	sendCodeComments(text: string, comments: string): Promise<boolean>;
	clearMessages(): void;
	stopStreaming(): void;
	setMode(mode: AgentMode): void;
	setMaxMode(on: boolean): void;
	get maxMode(): boolean;
	setThinkingBudget(budget: number): void;
	setThinkingEffort(level: string): void;
	get thinkingBudget(): number;
	setSelectedModel(modelId: string): void;
	setPermissionMode(mode: PermissionMode): void;
	respondToPermission(toolCallId: string, approved: boolean): void;
	respondToQuestion(toolCallId: string, selectedIds: string[]): void;
	revertToMessage(messageIndex: number): void;
	redoCheckpoint(): void;
	getSavedSessions(): Array<{ id: string; title: string; date: string; messageCount: number; pinned?: boolean; archived?: boolean }>;
	getSavedSessionsAsync(): Promise<Array<{ id: string; title: string; date: string; messageCount: number; pinned?: boolean; archived?: boolean }>>;
	loadSession(sessionId: string): void;
	loadSessionAsync(sessionId: string): Promise<void>;
	deleteSession(sessionId: string): Promise<void>;
	pinSession(sessionId: string, pinned: boolean): Promise<void>;
	archiveSession(sessionId: string, archived: boolean): Promise<void>;
	renameSession(sessionId: string, title: string): Promise<void>;
	searchSessions(query: string): Promise<Array<{ id: string; title: string; date: string; messageCount: number; pinned?: boolean; archived?: boolean }>>;
	readonly onDidChangeModels: Event<Array<{ id: string; name: string; provider: string }>>;
	readonly availableModels: Array<{ id: string; name: string; provider: string; contextWindow?: number }>;
	refreshModels(): void;
}

interface PendingSend {
	readonly session: string | null;
	readonly root: string | null;
}

export class SidexChatService extends Disposable implements ISidexChatService {
	declare readonly _serviceBrand: undefined;

	// Keep a global ref so UI components without DI can access chat state
	static INSTANCE: SidexChatService | null = null;

	private _ws: WebSocket | null = null;
	private _messages: IChatMessage[] = [];
	private _revertedMessages: IChatMessage[] = [];
	private _connectionState: ConnectionState = 'disconnected';
	private _sessionId: string | null = null;
	private _dbSessionId: string | null = null;
	private _sessionWorkspace?: string;
	private _teamStreaming = false;
	private _currentAssistantMessage: IChatMessage | null = null;
	private _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private _reconnectAttempts = 0;
	private _isStreaming = false;
	private _pendingSend: PendingSend | undefined;
	private _isThinking = false;
	private _currentMode: AgentMode = 'agent';
	private _permissionMode: PermissionMode = 'default';
	private _serverModel = '';
	private _maxMode = false;
	private _thinkingBudget = 0;
	private _thinkingEffort = 'none';
	private _lastPromptTokens = 0;
	private _sessionCost = 0;
	private _availableModels: Array<{ id: string; name: string; provider: string; contextWindow?: number }> = [];
	private _modelRequestGeneration = 0;
	private _modelRefreshInFlight: Promise<void> | undefined;
	private readonly _modelRetry = this._register(new TimeoutTimer());
	private _sessionGitStatus: string | null = null;
	private _gitStatusSent = false;
	private _osInfo: { platform: string; arch: string; shell: string } | null = null;

	private static readonly MODEL_STORAGE_KEY = 'sidex.selectedModel';
	private _newChatModel = '';
	private _manualSelection = false;
	private static readonly MAX_SAVED_SESSIONS = 50;
	private static readonly MAX_RECENT_EDIT_CONTEXT = 5;
	private readonly _localExecutor = new LocalToolExecutor(() => ({
		cwd: this.workspacePath ?? '',
	}));
	private _loadingSession?: { id: string; changed: boolean };
	private readonly _indexing: WorkspaceIndexScheduler;

	/** Tool names whose execution makes the semantic index stale. */
	private static readonly EDIT_TOOLS = new Set([
		'edit_file', 'write_file', 'multi_edit', 'create_file',
		'str_replace_editor', 'delete_file', 'regex_replace', 'patch_file',
	]);
	/** Set when the agent edits files during a turn; consumed on 'done'. */
	private _indexDirty = false;
	private _cachedSessions: Array<{ id: string; title: string; date: string; messageCount: number; pinned?: boolean; archived?: boolean }> = [];
	// The Go server binds a socket to its first solo transcript. Its assigned ID
	// is separate from the local history ID, which exists before the first reply.
	private _soloSocket?: WebSocket;
	private readonly _soloSessionIds = new Map<string, string>();
	private readonly _sessionWrites = new Map<string, Promise<boolean>>();
	private readonly _persistedMessages = new Set<IChatMessage>();

	private readonly _onDidReceiveChunk = this._register(new Emitter<IStreamChunk>());
	readonly onDidReceiveChunk = this._onDidReceiveChunk.event;

	private readonly _onDidChangeMessages = this._register(new Emitter<readonly IChatMessage[]>());
	readonly onDidChangeMessages = this._onDidChangeMessages.event;

	private readonly _onDidChangeConnectionState = this._register(new Emitter<ConnectionState>());
	readonly onDidChangeConnectionState = this._onDidChangeConnectionState.event;

	private readonly _onDidChangeStreaming = this._register(new Emitter<boolean>());
	readonly onDidChangeStreaming = this._onDidChangeStreaming.event;

	private readonly _onDidChangeModels = this._register(new Emitter<Array<{ id: string; name: string; provider: string }>>());
	readonly onDidChangeModels = this._onDidChangeModels.event;


	get messages(): readonly IChatMessage[] { return this._messages; }
	get revertedMessages(): readonly IChatMessage[] { return this._revertedMessages; }
	get connectionState(): ConnectionState { return this._connectionState; }
	get sessionId(): string | null { return this._dbSessionId ?? this._sessionId; }
	get isStreaming(): boolean { return this._isStreaming; }
	get isThinking(): boolean { return this._isThinking; }
	get currentMode(): AgentMode { return this._currentMode; }
	get serverModel(): string { return this._serverModel; }
	get lastPromptTokens(): number { return this._lastPromptTokens; }
	get contextWindow(): number {
		const listed = this._availableModels.find(m => m.id === this._serverModel);
		if (listed?.contextWindow && listed.contextWindow > 0) {
			return listed.contextWindow;
		}
		return contextWindowForModel(this._serverModel);
	}
	get availableModels(): Array<{ id: string; name: string; provider: string }> { return this._availableModels; }

	constructor(
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@IEditorService private readonly editorService: IEditorService,
		@IWorkspaceContextService private readonly contextService: IWorkspaceContextService,
		@INotificationService private readonly notificationService: INotificationService,
		@IEditorGroupsService private readonly editorGroupsService: IEditorGroupsService,
		@IExplorerService private readonly explorerService: IExplorerService,
		@IUpdateService private readonly updateService: IUpdateService,
		@IRecentEditTracker private readonly recentEditTracker: IRecentEditTracker,
		@ITextFileService private readonly textFileService: ITextFileService,
		@ILifecycleService lifecycleService: ILifecycleService,
	) {
		super();
		SidexChatService.INSTANCE = this;
		this._register(this.teams.onChange(() => {
			const busy = !!this.teams.state?.busy;
			if (busy !== this._teamStreaming) {
				this._teamStreaming = busy;
				this._setStreaming(busy);
			}
		}));
		this._register(this.teams.onError(text => this._onDidReceiveChunk.fire({ type: 'error', content: text })));
		const invoke = SidexChatService._getTauriInvoke();
		if (invoke) { this.teams.connect(invoke); }
		// Only restore the last selection for legacy profiles without an enabled list.
		try { this._serverModel = localStorage.getItem(SidexChatService.MODEL_STORAGE_KEY) || ''; } catch { /* unavailable */ }

		const onDefaultChanged = (event: globalThis.Event) => {
			const id = (event as CustomEvent<string>).detail;
			if (!this._availableModels.some(m => m.id === id) || this._modelRefreshInFlight) {
				this.refreshModels();
				return;
			}
			this._newChatModel = id;
			if (!this._messages.length && !this._sessionId) {
				this._manualSelection = false;
				this._serverModel = id;
				this._onDidChangeModels.fire(this._availableModels);
			}
		};
		window.addEventListener('sidex-default-model-changed', onDefaultChanged);
		this._register({ dispose: () => window.removeEventListener('sidex-default-model-changed', onDefaultChanged) });

		// Re-filter model list whenever the user changes enabled models in Settings
		const onModelsChanged = () => this.refreshModels();
		window.addEventListener('sidex-models-changed', onModelsChanged);
		this._register({ dispose: () => window.removeEventListener('sidex-models-changed', onModelsChanged) });

		// Fetch real OS info from Tauri
		this._fetchOsInfo();
		
		// Fetch models immediately, don't wait for WebSocket
		this._fetchServerInfo();


		// A restart we asked for is not an outage: drop the dead socket and
		// reconnect straight away instead of backing off.
		const onServerRestarted = () => {
			this._modelRequestGeneration++;
			this._modelRefreshInFlight = undefined;
			this._availableModels = [];
			this._onDidChangeModels.fire([]);
			this.disconnect();
			this.connect();
			void this._fetchServerInfo();
		};
		window.addEventListener(SERVER_RESTARTED_EVENT, onServerRestarted);
		this._register({ dispose: () => window.removeEventListener(SERVER_RESTARTED_EVENT, onServerRestarted) });

		// Give the local server a moment to bind its port before connecting.
		setTimeout(() => {
			if (this._connectionState === 'disconnected') {
				this.connect();
			}
		}, 1500);

		// Local search works independently of sign-in and the chat socket.
		this._indexing = this._register(new WorkspaceIndexScheduler({
			whenReady: Promise.all([editorGroupsService.whenRestored, lifecycleService.when(LifecyclePhase.Eventually)]),
			idle: callback => {
				const pending = new MutableDisposable();
				pending.value = runWhenGlobalIdle(() => {
					pending.value = workspaceStartup.schedule('index', callback);
				}, 5000);
				return pending;
			},
			readAutoIndex: () => SidexChatService._getTauriInvoke()!('settings_get', { section: 'sidex.indexing.autoIndex' }),
			context: () => this._indexContext(),
			watch: () => this._startFileWatcher(),
			build: root => this._buildSearchIndex(root),
			refresh: root => SidexChatService._getTauriInvoke()!('index_refresh', { root }),
		}));
		const updateRoot = () => {
			if (this.teams.state?.busy) { this._setStreaming(false); }
			this.teams.clear();
			if (this._pendingSend) { this._setStreaming(false); }
			this._indexing.activate(LOCAL_TOOLS_SUPPORTED() ? this.workspacePath : null);
		};
		this._register(this.contextService.onDidChangeWorkspaceFolders(updateRoot));
		updateRoot();
	}

	refreshAutoIndex(): void {
		this._indexing.activate(LOCAL_TOOLS_SUPPORTED() ? this.workspacePath : null, true);
	}

	setMode(mode: AgentMode): void {
		this._currentMode = mode;
	}

	setMaxMode(on: boolean): void {
		this._maxMode = on;
	}

	get maxMode(): boolean { return this._maxMode; }

	setThinkingBudget(budget: number): void {
		this._thinkingBudget = budget;
	}

	setThinkingEffort(level: string): void {
		this._thinkingEffort = (level || 'none').toLowerCase();
	}

	get thinkingBudget(): number { return this._thinkingBudget; }

	get workspacePath(): string | null {
		const folders = this.contextService.getWorkspace().folders;
		return folders.length > 0 ? folders[0].uri.fsPath : null;
	}

	setSelectedModel(modelId: string): void {
		this._manualSelection = true;
		this._serverModel = modelId;
		try { localStorage.setItem(SidexChatService.MODEL_STORAGE_KEY, modelId); } catch { /* */ }
	}

	setPermissionMode(mode: PermissionMode): void {
		this._permissionMode = mode;
	}

	respondToPermission(toolCallId: string, approved: boolean): void {
		if (this._ws && this._connectionState === 'connected') {
			this._ws.send(JSON.stringify({
				type: 'permission_response',
				tool_call_id: toolCallId,
				approved,
			}));
		}
	}

	respondToQuestion(toolCallId: string, selectedIds: string[]): void {
		if (this._ws && this._connectionState === 'connected') {
			this._ws.send(JSON.stringify({
				type: 'tool_response',
				tool_call_id: toolCallId,
				output: JSON.stringify({ selected: selectedIds }),
				error: '',
			}));
		}
	}

	private get _serverUrl(): string {
		// Defaults to the loopback server the app supervises; an explicit
		// setting wins so a user can point at their own instance.
		return serverWsUrl(this.configurationService.getValue<string>('sidex.chat.serverUrl'));
	}

	/**
	 * Builds the /v1/stream WebSocket URL. The server listens on loopback and
	 * serves only the local user, so no token is attached.
	 */
	private _buildStreamUrl(): string {
		return `${this._serverUrl}/v1/stream?version=${encodeURIComponent(__SIDEX_APP_VERSION__)}`;
	}

	private get _useDynamicContext(): boolean {
		return this.configurationService.getValue<boolean>('sidex.chat.useDynamicContext') ?? false;
	}

	private _gatherWorkspaceContext(): IWorkspaceContext {
		const activeUri = this.editorService.activeEditor?.resource;
		const activeFile = activeUri?.fsPath ?? null;
		const language = this.editorService.activeTextEditorLanguageId ?? null;

		let selection: string | null = null;
		let selectionRange: IWorkspaceContext['selectionRange'] = null;
		const control = this.editorService.activeTextEditorControl;
		if (control && isCodeEditor(control) && control.hasModel()) {
			const sel = control.getSelection();
			if (sel && !sel.isEmpty()) {
				selection = control.getModel()!.getValueInRange(sel);
				selectionRange = {
					startLine: sel.startLineNumber,
					startColumn: sel.startColumn,
					endLine: sel.endLineNumber,
					endColumn: sel.endColumn,
				};
			}
		}

		const folders = this.contextService.getWorkspace().folders.map(f => f.uri.fsPath);

		const openFiles: string[] = [];
		for (const group of this.editorGroupsService.groups) {
			for (const editor of group.editors) {
				if (editor.resource) {
					openFiles.push(editor.resource.fsPath);
				}
			}
		}

		return {
			activeFile,
			language,
			selection,
			selectionRange,
			workspaceFolders: folders,
			cwd: folders[0] ?? '',
			openFiles,
		};
	}

	private _fetchGitStatus(): void {
		if (!LOCAL_TOOLS_SUPPORTED()) {
			return;
		}
		const ctx = this._gatherWorkspaceContext();
		const session = this.sessionId;
		this._localExecutor.execute({
			type: 'tool_request',
			tool_call_id: `git-status-${Date.now()}`,
			name: 'git_status',
			arguments: JSON.stringify({ cwd: ctx.cwd }),
		}).then(result => {
			if (session === this.sessionId && result.output && !result.error) {
				this._sessionGitStatus = result.output;
			}
		}).catch(() => { /* git status is best-effort */ });
	}

	connect(): void {
		if (this._ws && this._connectionState !== 'disconnected') {
			return;
		}

		// The port is assigned when the server process starts, so it must be
		// known before the socket is opened — otherwise the first attempt goes
		// to the default port and fails. Later calls hit the resolver's cache.
		this._setConnectionState('connecting');
		void resolveServerEndpoint().then(ep => {
			if (!ep.running || ep.port <= 0) {
				this._setConnectionState('disconnected');
				if (this._reconnectAttempts === 0) {
					const why = ep.error?.trim()
						|| 'The local AI server is not running. Chat cannot send until sidex-server is built and the app is restarted.';
					this._onDidReceiveChunk.fire({ type: 'error', content: why } as IStreamChunk);
				}
				this._scheduleReconnect();
				return;
			}
			this._openSocket();
		});
	}

	private _openSocket(): void {
		if (this._ws) {
			return;
		}

		const trace = startupSpan('ai-chat-client');
		try {
			const url = this._buildStreamUrl();
			const socket = new WebSocket(url);
			this._ws = socket;

			this._ws.onopen = () => {
				if (this._ws !== socket) { trace.failed(); return; }
				trace.ready();
				this._reconnectAttempts = 0;
				this._setConnectionState('connected');
				this._fetchServerInfo();
			};

			this._ws.onmessage = (event) => {
				if (this._ws !== socket) { return; }
				try {
					const raw = JSON.parse(event.data);
					if (raw && raw.type === 'update_available') {
						console.log('[sidex-update] Server pushed update-available event, triggering check...');
						this.updateService.checkForUpdates(false);
						return;
					}
					if (raw && raw.type === 'tool_request') {
						void this._handleLocalToolRequest(raw as ILocalToolRequest);
						return;
					}
					this._handleChunk(raw as IStreamChunk);
				} catch {
					// ignore parse errors
				}
			};

			this._ws.onclose = (event) => {
				trace.failed();
				if (this._ws !== socket) { return; }
				console.warn('[sidex-ws] CLOSED code:', event.code, 'reason:', event.reason, 'wasClean:', event.wasClean);
				this._ws = null;
				this._setConnectionState('disconnected');
				if (!this.teams.state?.busy) { this._setStreaming(false); }
				// Connection lost (1006 = abnormal close, server restart after a
				// credential change, HMR reload, etc.)
				this._scheduleReconnect();
			};

			this._ws.onerror = (ev) => {
				trace.failed();
				if (this._ws !== socket) { return; }
				console.error('[sidex-ws] ERROR:', ev);
				this._ws?.close();
			};
		} catch (e) {
			trace.failed();
			console.error('[sidex-ws] Exception creating WebSocket:', e);
			this._setConnectionState('disconnected');
			this._scheduleReconnect();
		}
	}

	disconnect(): void {
		if (this._reconnectTimer) {
			clearTimeout(this._reconnectTimer);
			this._reconnectTimer = null;
		}
		this._reconnectAttempts = 0;
		this._soloSocket = undefined;

		if (this._ws) {
			this._ws.onclose = null;
			this._ws.close();
			this._ws = null;
		}
		this._setConnectionState('disconnected');
		if (!this.teams.state?.busy) { this._setStreaming(false); }
	}

	readonly teams = this._register(new TeamHub((session, content, persisted, messageId) => {
		// The host is the only writer of its results. A concurrent session_load
		// may already contain this message, or may still return the old rows.
		if (this._loadingSession?.id === session) { this._loadingSession.changed = true; }
		const result: IChatMessage = { id: messageId, role: 'assistant', content, timestamp: Date.now() };
		if (session === this.sessionId) {
			// A delayed delivery must not splice a result into a newer solo turn.
			if (persisted && this.isStreaming && !this._teamStreaming && (this._pendingSend || this._ws === this._soloSocket)) { return; }
			const last = this._messages.at(-1);
			if (persisted && (messageId ? this._messages.some(m => m.id === messageId)
				: last?.role === 'assistant' && last.content === content)) { return; }
			this._messages.push(result);
			if (persisted) { this._persistedMessages.add(result); }
			else { void this._persistMessage(result); }
			this._onDidChangeMessages.fire(this._messages);
			if (!this.teams.state?.busy) { this._setStreaming(false); }
			if (this.teams.state?.files.length && (!this.teams.state.root || this.teams.state.root === this.workspacePath)) {
				this._indexing.scheduleRefresh();
				this._refreshExplorerIfNeeded('write_file');
			}
		} else if (!persisted) {
			void this._persistMessage(result, session);
		}
	}));

	async takeOverTeam(session: string, turn: string): Promise<boolean> {
		if (this.isStreaming && !this.teams.state?.busy) {
			this._onDidReceiveChunk.fire({ type: 'notice', content: '请先停止或等待当前对话完成，再接管任务。' });
			return false;
		}
		const previous = this.sessionId;
		const root = this.teams.running.find(item => item.session === session && item.turn === turn)?.root;
		if (!await this.teams.takeOver(session, turn)) { return false; }
		if (previous !== this.sessionId || (this.isStreaming && !this.teams.state?.busy)) { return false; }
		await this.loadSessionAsync(session);
		if (this.sessionId !== session) { return false; }
		if (root) { this._sessionWorkspace = root; }
		return true;
	}

	async resumeTeam(info: RecoveryInfo): Promise<boolean> {
		const refuse = (content: string) => {
			this._onDidReceiveChunk.fire({ type: 'notice', content });
			return false;
		};
		const busy = () => this._loadingSession || (this.isStreaming && !this.teams.state?.busy);
		if (busy()) { return refuse('请先停止或等待当前对话完成，再恢复任务。'); }
		const previous = this.sessionId;
		const root = this.workspacePath;
		if (!root || info.root !== root) { return refuse('请在原项目中恢复任务。'); }

		// A completed round awaiting its history write needs neither network nor model access.
		if (!info.finalizing && !(await resolveServerEndpoint()).running) {
			return refuse('本地 AI 服务不可用，请稍后重试。');
		}
		if (busy() || this.sessionId !== previous || this.workspacePath !== root) {
			return refuse('当前会话或项目已切换，请重新选择要恢复的任务。');
		}
		const current = this.teams.recoverable.find(item =>
			item.session === info.session && item.turn === info.turn && item.ticket === info.ticket);
		if (!current || current.root !== root || current.finalizing !== info.finalizing) {
			return refuse('任务状态已变化，请刷新后重试。');
		}
		const missing = current.models.filter(id => !this._availableModels.some(m => m.id === id));
		if (!current.finalizing && missing.length) {
			return refuse('请先在 Models 中启用或解锁原任务的模型 ' + missing.join('、'));
		}
		const resumed = await this.teams.resume(current, {
			root, url: current.finalizing ? '' : this._buildStreamUrl(), mode: this._currentMode, permission: this._permissionMode
		});
		if (!resumed) { return false; }
		// The host may already have accepted this turn when the user switched
		// conversations. Leave it in the directory without taking focus back.
		if (this.sessionId === previous && this.workspacePath === root && !busy()) {
			await this.loadSessionAsync(current.session);
		}
		return true;
	}

	async sendTeam(text: string, comments: string, settings: TeamSettings): Promise<boolean> {
		if (this.isStreaming) { return false; }
		this._ensureLocalConversation();
		const root = this.workspacePath;
		const invoke = SidexChatService._getTauriInvoke();
		const enabled = (id: string) => this._availableModels.some(m => m.id === id);
		const error = (content: string) => {
			this._onDidReceiveChunk.fire({ type: 'error', content });
			return false;
		};
		if (!root || !invoke) { return error('请打开本地项目后再使用多 Agent 协作。'); }
		if (!enabled(this._serverModel) || (settings.workerModel && !enabled(settings.workerModel)) ||
			(settings.reviewerModel && !enabled(settings.reviewerModel))) {
			return error('请在 Models 中启用所选模型，或在协作设置里改为跟随主模型。');
		}
		if (settings.isolated && (this._currentMode !== 'agent' || this._permissionMode === 'plan_only')) {
			return error('只读模式不能创建工作树。请取消勾选独立工作树。');
		}
		const ctx = this._gatherWorkspaceContext();
		const model = this._serverModel;
		const mode = this._currentMode;
		const permission = this._permissionMode;
		this._ensureSessionId();
		const pending = this._beginSend();
		let cwd = root;
		try {
			if (this.teams.hosted) { await this.teams.refresh(); }
			if (!this._isPending(pending)) { return false; }
			if (this.teams.state?.busy) { throw new Error('此会话已有正在运行的协作任务。'); }
			const endpoint = await resolveServerEndpoint();
			if (!this._isPending(pending)) { return false; }
			if (!endpoint.running) { throw new Error('本地 AI 服务不可用'); }
			if (settings.isolated) {
				const result = await this._localExecutor.execute({
					type: 'tool_request', tool_call_id: crypto.randomUUID(), name: 'create_worktree', arguments: '{}',
				});
				const path = /^ +path:\s+(.+)$/m.exec(result.output)?.[1].trim();
				if (!path || result.error) { throw new Error(result.error || '无法创建独立工作树'); }
				cwd = path;
			}
			if (!this._isPending(pending)) { return false; }
			const userText = [text, comments].filter(Boolean).join('\n\n');
			const previous = this._messages.slice(-4).map(m => ({ role: m.role, content: m.content.slice(0, 2500) }));
			const context = {
				previous, activeFile: comments ? null : ctx.activeFile,
				selection: comments ? null : ctx.selection?.slice(0, 16000),
			};
			const save = this._enqueueUserMessage(userText, true);
			const session = this.sessionId!;
			if (this.teams.hosted && !await save) { throw new Error('保存会话失败，未启动后台任务，请重试。'); }
			if (!this._isPending(pending)) { return false; }
			await this.teams.start(session, {
				...settings, root, cwd, mode, model, permission, invoke, storage: localStorage,
				url: this._buildStreamUrl(),
				dirty: path => this.textFileService.isDirty(URI.joinPath(URI.file(cwd), path)),
				enabled: id => root === this.workspacePath && enabled(id),
			}, userText + '\n\n<context>\n' + JSON.stringify(context) + '\n</context>', this._conversationTitle(text));
			if (this._pendingSend === pending) { this._pendingSend = undefined; }
			return true;
		} catch (e) {
			if (!this._isPending(pending)) { return false; }
			this._pendingSend = undefined;
			this._setStreaming(!!this.teams.state?.busy);
			return error(String(e));
		}
	}

	sendMessage(text: string): void {
		if (this.isStreaming) { return; }
		this._ensureLocalConversation();
		void this._enqueueUserMessage(text);
		const pending = this._beginSend();
		const send = () => {
			if (!this._isPending(pending)) { return; }
			void this._sendWithContext(text).catch(() => {
				if (!this._isPending(pending)) { return; }
				console.warn('[SideX-AI] message send failed');
				this._setStreaming(false);
				this._onDidReceiveChunk.fire({ type: 'error', content: 'Unable to send your message to the AI server. Please reconnect and retry.' } as IStreamChunk);
			});
		};

		if (this._ws && this._connectionState === 'connected') {
			send();
			return;
		}

		const disposable = this._onDidChangeConnectionState.event(state => {
			if (state === 'connected') {
				disposable.dispose();
				clearTimeout(timer);
				send();
			}
		});
		const timer = setTimeout(() => {
			disposable.dispose();
			if (!this._isPending(pending)) { return; }
			this._setStreaming(false);
			this._onDidReceiveChunk.fire({
				type: 'error',
				content: 'Unable to reach the server. Please check your connection and try again.',
			} as IStreamChunk);
		}, 5000);
		this.connect();
	}

	// A controller may inspect or intervene in a task belonging to another
	// project, but the next user turn must never mix the two workspaces.
	private _ensureLocalConversation(): void {
		if (this._sessionWorkspace !== undefined && this._sessionWorkspace !== (this.workspacePath ?? '')) {
			this.clearMessages();
			// An inline chat toast would be discarded when the pane switches sessions.
			this.notificationService.info('上一任务属于其他项目，已在当前项目开启新会话。');
		} else if (this.teams?.recoverable?.some(item => item.session === this.sessionId)) {
			this.clearMessages();
			this.notificationService.info('原会话有待恢复的任务，已为本次消息开启新会话。');
		}
	}

	// Turn identity matters when a stopped request finishes preparing after
	// another send has started in the same conversation and workspace.
	private _beginSend(): PendingSend {
		this._loadingSession = undefined;
		const pending = { session: this._sessionId, root: this.workspacePath };
		this._pendingSend = pending;
		this._setStreaming(true);
		return pending;
	}

	private _isPending(pending: PendingSend | undefined): boolean {
		if (!pending || this._pendingSend !== pending) { return false; }
		if (pending.session !== this._sessionId || pending.root !== this.workspacePath) {
			this._setStreaming(false);
			return false;
		}
		return true;
	}

	/** Keep drafts in the composer until the socket accepts the entire turn.
	 * Do not schedule a second, implicit send on reconnect for a retryable batch. */
	async sendCodeComments(text: string, comments: string): Promise<boolean> {
		if (this.isStreaming) { return false; }
		this._ensureLocalConversation();
		if (!this._ws || this._connectionState !== 'connected') {
			this.connect();
			return false;
		}
		const sessionId = this._ensureSessionId();
		const pending = this._beginSend();
		try {
			return await this._sendWithContext(text, { sessionId, comments });
		} catch {
			if (this._isPending(pending)) { this._setStreaming(false); }
			return false;
		}
	}

	private _ensureSessionId(): string {
		if (!this._sessionId) {
			this._sessionId = `session-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			this._gitStatusSent = false;
			this._fetchGitStatus();
		}
		return this._sessionId;
	}

	/** Show the user's turn immediately, even if the socket is down. */
	private _enqueueUserMessage(text: string, team = false): Promise<boolean> {
		this._ensureSessionId();
		this._sessionWorkspace = this.workspacePath ?? '';

		const lastMsg = this._messages[this._messages.length - 1];
		if (lastMsg && lastMsg.role === 'user' && lastMsg.content === text) {
			return this._persistMessage(lastMsg);
		}

		// Team writes may outlive the current conversation. They must not share
		// the foreground chat's global rollback checkpoint.
		const checkpointLabel = team ? undefined : `msg-${Date.now()}`;
		const userMsg: IChatMessage = {
			id: crypto.randomUUID(),
			role: 'user',
			content: text,
			timestamp: Date.now(),
			checkpointLabel,
		};
		this._messages.push(userMsg);
		this._revertedMessages = [];
		if (checkpointLabel) { void this._createCheckpoint(checkpointLabel); }
		const save = this._persistMessage(userMsg);
		this._onDidChangeMessages.fire(this._messages);
		return save;
	}

	revertToMessage(messageIndex: number): void {
		const msg = this._messages[messageIndex];
		if (!msg || msg.role !== 'user' || !msg.checkpointLabel) {
			return;
		}

		if (this.teams.recoverable?.some(item => item.root === this.workspacePath)) {
			this._onDidReceiveChunk.fire({ type: 'notice', content: '请先处理当前项目中待恢复的任务，再回滚修改。' });
			return;
		}
		if (this.isStreaming || this.teams.state?.busy || this.teams.background.some(r => r.state.busy)
			|| this.teams.running?.length) {
			this._onDidReceiveChunk.fire({ type: 'notice', content: '请先停止或等待当前和后台任务完成，再回滚修改。' });
			return;
		}
		void this._rollbackToCheckpoint(msg.checkpointLabel);

		// Store reverted messages for redo instead of permanently deleting
		this._revertedMessages = this._messages.slice(messageIndex + 1);
		this._messages = this._messages.slice(0, messageIndex + 1);
		this._currentAssistantMessage = null;
		this._setStreaming(false);
		this._onDidChangeMessages.fire(this._messages);

		// Tell the server to forget messages after this point in the session.
		// The server counts user-authored messages, so send how many of those
		// survive the revert (the reverted-to user message is the last one kept).
		if (this._ws && this._connectionState === 'connected') {
			const keepUserMessages = this._messages
				.slice(0, messageIndex + 1)
				.filter(m => m.role === 'user').length;
			this._ws.send(JSON.stringify({
				type: 'revert',
				session_id: this._sessionId,
				keep_user_messages: keepUserMessages,
			}));
		}
	}

	redoCheckpoint(): void {
		if (this._revertedMessages.length === 0) {
			return;
		}
		this._messages = this._messages.concat(this._revertedMessages);
		this._revertedMessages = [];
		this._onDidChangeMessages.fire(this._messages);
	}

	private async _createCheckpoint(label: string): Promise<void> {
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return; }
		try {
			await invoke('checkpoint_create', { label });
		} catch { /* checkpoint creation is best-effort */ }
	}

	private async _rollbackToCheckpoint(label: string): Promise<void> {
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return; }
		try {
			await invoke('checkpoint_rollback', { label });
		} catch { /* rollback is best-effort */ }
	}

	private async _sendWithContext(text: string, review?: { sessionId: string; comments: string }): Promise<boolean> {
		const pending = this._pendingSend;
		const originalSocket = this._ws;
		if (!this._availableModels.some(m => m.id === this._serverModel)) {
			await this._fetchServerInfo();
			// A provider change may have superseded the request while it was in flight.
			if (this._modelRefreshInFlight) { await this._modelRefreshInFlight; }
			if (!this._isPending(pending)) { return false; }
		}
		if (!this._availableModels.some(m => m.id === this._serverModel)) {
			console.warn('[SideX-AI] chat blocked: no available model');
			this._setStreaming(false);
			this._onDidReceiveChunk.fire({ type: 'error', content: 'No available chat model. Check Settings → Models and configure an authorized provider API key if necessary. Account sign-in alone does not confirm model access.' } as IStreamChunk);
			return false;
		}
		let contextPrefix = '';
		const codebaseMatch = text.match(/@codebase\s*(.*)/);
		if (LOCAL_TOOLS_SUPPORTED() && ((!review && this._useDynamicContext) || codebaseMatch) && await this._indexing.ensureContext()) {
			if (!this._isPending(pending)) { return false; }
			const searchQuery = codebaseMatch ? codebaseMatch[1].trim() || text : text;
			const searchLimit = codebaseMatch ? 15 : 10;
			const searchBudget = codebaseMatch ? 6000 : 4000;

			try {
				const result = await this._localExecutor.execute({
					type: 'tool_request',
					tool_call_id: `ctx-search-${Date.now()}`,
					name: 'context_search',
					arguments: JSON.stringify({ query: searchQuery, limit: searchLimit, budget: searchBudget }),
				});
				if (result.output && !result.error) {
					contextPrefix = `<workspace_context>\n${result.output}\n</workspace_context>\n\n`;
				}
			} catch {
				// Context search failed silently — send without context
			}
		}

		if (!this._isPending(pending)) { return false; }
		if (!this._ws || this._connectionState !== 'connected') {
			throw new Error('AI connection lost before sending');
		}
		if (this._ws !== originalSocket) {
			throw new Error('AI connection changed before sending');
		}

		const ctx = this._gatherWorkspaceContext();
		const localToolsAvailable = LOCAL_TOOLS_SUPPORTED();
		const recentEditContext = review ? '' : this._buildRecentEditContext();

		// Tool routing lives in the server system prompt (LocalExec). Putting it
		// in the user turn as <system_instruction> makes Claude treat it as an
		// injected fake system block and ignore it — especially on a Claude Code
		// login, whose first system block is "You are Claude Code".
		// Keep code excerpts out of mention detection and workspace search.
		if (review && (review.sessionId !== this._sessionId || !this.isStreaming || this._ws.readyState !== WebSocket.OPEN)) {
			throw new Error('Review cancelled or conversation changed');
		}
		const userText = review ? [text, review.comments].filter(Boolean).join('\n\n') : text;
		const messageText = contextPrefix + recentEditContext + userText;

		const payload = {
			session_id: this._sessionId || '',
			sidex_team_role: 'solo',
			message: messageText,
			mode: this._currentMode,
			model: this._serverModel,
			permission_mode: this._permissionMode,
			cwd: ctx.cwd,
			local_exec: localToolsAvailable,
			tool_execution: localToolsAvailable ? 'local' : 'server',
			dynamic_context: this._useDynamicContext,
			max_mode: this._maxMode,
			thinking_budget: this._thinkingBudget,
			thinking_effort: this._thinkingEffort,
			timestamp: new Date().toLocaleString('en-US', {
				weekday: 'long',
				year: 'numeric',
				month: 'short',
				day: 'numeric',
				hour: 'numeric',
				minute: '2-digit',
				hour12: true,
				timeZoneName: 'short',
			}),
			open_files: ctx.openFiles.slice(0, 10),
			active_file: ctx.activeFile || '',
			git_status: this._gitStatusSent ? undefined : (this._sessionGitStatus || undefined),
			user_info: {
				os: this._osInfo?.platform || 'unknown',
				arch: this._osInfo?.arch || 'unknown',
				shell: this._osInfo?.shell || 'zsh',
				workspace_path: ctx.cwd,
				is_git_repo: this._sessionGitStatus ? true : false,
				date: new Date().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
			},
			context: {
				active_file: ctx.activeFile,
				language: ctx.language,
				selection: review ? null : ctx.selection,
				selection_range: review ? null : ctx.selectionRange,
				workspace_folders: ctx.workspaceFolders,
				open_files: this._useDynamicContext
					? ctx.openFiles.slice(0, 10).map(f => f.split('/').pop() || f)
					: ctx.openFiles,
			},
		};

		if (!this._gitStatusSent && this._sessionGitStatus) {
			this._gitStatusSent = true;
		}

		this._ws.send(JSON.stringify(payload));
		this._soloSocket = this._ws;
		this._pendingSend = undefined;
		if (review) { this._enqueueUserMessage(userText); }
		console.info('[SideX-AI] message sent to local server');
		return true;
	}

	private _buildRecentEditContext(): string {
		try {
			const edits = this.recentEditTracker
				.getRecentEdits(SidexChatService.MAX_RECENT_EDIT_CONTEXT)
				.filter(edit => edit.trim().length > 0);
			if (edits.length === 0) {
				return '';
			}
			return `<recent_user_edits>\nThese are recent editor edits from this IDE session. Use them to resolve references like "add it back", "undo that", or "the change I just made".\n${edits.join('\n\n')}\n</recent_user_edits>\n\n`;
		} catch {
			return '';
		}
	}

	clearMessages(): void {
		this._loadingSession = undefined;
		this._leaveSoloSession();
		this.teams?.select();
		this._manualSelection = false;
		if (this._newChatModel && this._availableModels.some(m => m.id === this._newChatModel)) {
			this._serverModel = this._newChatModel;
			this._onDidChangeModels.fire(this._availableModels);
		}
		this._messages = [];
		this._revertedMessages = [];
		this._sessionId = null;
		this._sessionGitStatus = null;
		this._dbSessionId = null;
		this._sessionWorkspace = undefined;
		this._persistedMessages.clear();
		this._currentAssistantMessage = null;
		this._lastPromptTokens = 0;
		this._sessionCost = 0;
		this._setStreaming(false);
		this._onDidChangeMessages.fire(this._messages);
	}

	getSavedSessions(): Array<{ id: string; title: string; date: string; messageCount: number; pinned?: boolean; archived?: boolean }> {
		void this._refreshCachedSessions();
		return this._cachedSessions;
	}

	async getSavedSessionsAsync(): Promise<Array<{ id: string; title: string; date: string; messageCount: number; pinned?: boolean; archived?: boolean }>> {
		await this._refreshCachedSessions();
		return this._cachedSessions;
	}

	loadSession(sessionId: string): void {
		void this.loadSessionAsync(sessionId);
	}

	async loadSessionAsync(sessionId: string): Promise<void> {
		this._leaveSoloSession();
		if (this._pendingSend) { this._setStreaming(false); }
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return; }
		const load = this._loadingSession = { id: sessionId, changed: false };
		try {
			let dbMessages: Array<{
				id: string; session_id: string; role: string; content: string;
				tool_calls: string | null; tool_call_id: string | null; created_at: number;
			}>;
			// A background round can finish while the history query is in flight.
			// Discard that stale read, even if its write has already completed.
			do {
				load.changed = false;
				await this._sessionWrites?.get(sessionId);
				if (load !== this._loadingSession) { return; }
				dbMessages = await invoke('session_load', { sessionId }) as typeof dbMessages;
				if (load !== this._loadingSession) { return; }
			} while (load.changed);
			this._messages = dbMessages.map(m => {
				const msg: IChatMessage = {
					id: m.id, role: m.role as IChatMessage['role'],
					content: m.content,
					timestamp: m.created_at * 1000,
				};
				if (m.tool_calls) {
					try { msg.toolCalls = JSON.parse(m.tool_calls); } catch { /* */ }
				}
				return msg;
			});
			this._sessionId = this._soloSessionIds?.get(sessionId) ?? sessionId;
			this._dbSessionId = sessionId;
			this._revertedMessages = [];
			this._sessionGitStatus = null;
			this._gitStatusSent = false;
			this._currentAssistantMessage = null;
			this._persistedMessages.clear();
			for (const msg of this._messages) {
				this._persistedMessages.add(msg);
			}
			this.teams?.select(sessionId, this.workspacePath ?? undefined);
			this._sessionWorkspace = this.teams?.state?.root ?? this.workspacePath ?? '';
			this._setStreaming(!!this.teams?.state?.busy);
			this._onDidChangeMessages.fire(this._messages);
		} catch { /* ignore */ }
		finally {
			if (load === this._loadingSession) { this._loadingSession = undefined; }
		}
	}

	async deleteSession(sessionId: string): Promise<void> {
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return; }
		try {
			if (this.teams.hosted) { await this.teams.refresh(); }
			if (this.teams.recoverable?.some(item => item.session === sessionId)) {
				this._onDidReceiveChunk.fire({ type: 'notice', content: '请先恢复或放弃该任务，再删除会话。' });
				return;
			}
			if (this.teams.running?.some(item => item.session === sessionId)
				|| (this.sessionId === sessionId && (this.teams.state?.busy || this._pendingSend))) {
				this._onDidReceiveChunk.fire({ type: 'notice', content: '请先停止或等待任务完成，再删除会话。' });
				return;
			}
			if (this._loadingSession?.id === sessionId) { this._loadingSession = undefined; }
			this.teams.remove(sessionId);
			await this._sessionWrites.get(sessionId);
			await invoke('session_delete', { sessionId });
			this._soloSessionIds.delete(sessionId);
			this._cachedSessions = this._cachedSessions.filter(s => s.id !== sessionId);
		} catch { /* ignore */ }
	}

	async pinSession(sessionId: string, pinned: boolean): Promise<void> {
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return; }
		try {
			await invoke('session_pin', { sessionId, pinned });
			await this._refreshCachedSessions();
		} catch { /* ignore */ }
	}

	async archiveSession(sessionId: string, archived: boolean): Promise<void> {
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return; }
		try {
			await invoke('session_archive', { sessionId, archived });
			await this._refreshCachedSessions();
		} catch { /* ignore */ }
	}

	async renameSession(sessionId: string, title: string): Promise<void> {
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return; }
		try {
			await invoke('session_update_title', { sessionId, title });
			await this._refreshCachedSessions();
		} catch { /* ignore */ }
	}

	async searchSessions(query: string): Promise<Array<{ id: string; title: string; date: string; messageCount: number; pinned?: boolean; archived?: boolean }>> {
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return []; }
		try {
			const ctx = this._gatherWorkspaceContext();
			const results = await invoke('session_search', { query, workspace: ctx.cwd }) as Array<{
				id: string; title: string; updated_at: number; message_count: number; pinned: boolean; archived: boolean;
			}>;
			return results
				.filter(s => !s.archived)
				.map(s => ({
					id: s.id,
					title: s.title,
					date: new Date(s.updated_at * 1000).toISOString(),
					messageCount: s.message_count,
					pinned: s.pinned,
					archived: s.archived,
				}));
		} catch { return []; }
	}

	private static _getTauriInvoke(): ((cmd: string, args?: Record<string, unknown>) => Promise<unknown>) | null {
		const g = globalThis as unknown as {
			__TAURI_INVOKE__?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
			__TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
		};
		return g.__TAURI_INVOKE__ ?? g.__TAURI_INTERNALS__?.invoke ?? null;
	}

	private _conversationTitle(text: string): string {
		const first = text.trim().split(/\r?\n/, 1)[0];
		return !first || /^(?:<|!\[|Attached file:|\*\*Code comments|```)/i.test(first)
			? '对话' : first.slice(0, 50);
	}

	// Serialize creation and saves per conversation, including results from
	// background teams. No continuation reads the new selection to route a save.
	private _persistMessage(msg: IChatMessage, backgroundSession?: string): Promise<boolean> {
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return Promise.resolve(false); }

		const sessionId = backgroundSession ?? this._dbSessionId ?? this._ensureSessionId();
		if (this._persistedMessages.has(msg)) { return this._sessionWrites.get(sessionId) ?? Promise.resolve(true); }
		if (this._loadingSession?.id === sessionId) { this._loadingSession.changed = true; }
		if (!backgroundSession) {
			this._persistedMessages.add(msg);
			if (!this._dbSessionId) {
				this._dbSessionId = sessionId;
				const title = this._messages.find(m => m.role === 'user')?.content || 'Untitled';
				const create = invoke('session_create', {
					id: sessionId, title: this._conversationTitle(title),
					model: this._serverModel, mode: this._currentMode, workspace: this.workspacePath ?? '',
				}).then(() => true, () => {
					if (this._dbSessionId === sessionId) { this._dbSessionId = null; }
					return false;
				});
				this._sessionWrites.set(sessionId, create);
			}
		}
		const record = {
			id: msg.id ?? crypto.randomUUID(), sessionId, role: msg.role, content: msg.content,
			toolCalls: msg.toolCalls ? JSON.stringify(msg.toolCalls) : null,
			toolCallId: null, createdAt: Math.floor(msg.timestamp / 1000),
		};
		const previous = this._sessionWrites.get(sessionId) ?? Promise.resolve(true);
		const save = previous.then(async ready => {
			if (ready) { await invoke('session_save_message', record); }
			return ready;
		}).catch(() => false)
			.then(saved => {
				if (!saved) { this._persistedMessages.delete(msg); }
				return saved;
			})
			.finally(() => {
				if (this._sessionWrites.get(sessionId) === save) { this._sessionWrites.delete(sessionId); }
			});
		this._sessionWrites.set(sessionId, save);
		return save;
	}

	private _persistAllUnpersistedAssistantMessages(): void {
		for (const msg of this._messages) {
			if (msg.role === 'assistant' && !this._persistedMessages.has(msg)) {
				this._persistMessage(msg);
			}
		}
	}

	private async _refreshCachedSessions(): Promise<void> {
		const invoke = SidexChatService._getTauriInvoke();
		if (!invoke) { return; }
		try {
			const ctx = this._gatherWorkspaceContext();
			const sessions = await invoke('session_list', {
				workspace: ctx.cwd,
				limit: SidexChatService.MAX_SAVED_SESSIONS,
			}) as Array<{
				id: string; title: string; updated_at: number; message_count: number; pinned: boolean; archived: boolean;
			}>;
			this._cachedSessions = sessions
				.filter(s => !s.archived)
				.map(s => ({
					id: s.id,
					title: s.title,
					date: new Date(s.updated_at * 1000).toISOString(),
					messageCount: s.message_count,
					pinned: s.pinned,
					archived: s.archived,
				}));
		} catch { /* ignore */ }
	}

	stopStreaming(): void {
		if (this.teams?.state?.busy) {
			if (this.teams.state.controlled === false) {
				this._onDidReceiveChunk.fire({ type: 'notice', content: '请先接管任务，再停止执行。' });
			} else {
				this.teams.active?.cancel();
			}
			return;
		}
		if (!this._pendingSend && this._isStreaming && this._ws) {
			this.disconnect();
			this.connect();
		}
		this._currentAssistantMessage = null;
		this._setStreaming(false);
	}

	private _leaveSoloSession(): void {
		if (this._ws && this._ws === this._soloSocket) {
			this.disconnect();
			this.connect();
		}
	}

	private async _handleLocalToolRequest(req: ILocalToolRequest): Promise<void> {
		const socket = this._ws;
		if (['spawn_agents', 'spawn_agent', 'subagent', 'delegate', 'create_agent', 'parallel_agents', 'task'].includes(req.name)) {
			socket?.send(JSON.stringify({ type: 'tool_response', tool_call_id: req.tool_call_id, output: '', error: 'Select multi-agent mode to delegate.' }));
			return;
		}

		// Intercept ask_question: show UI widget and wait for user response
		if (req.name === 'ask_question') {
			try {
				const args = JSON.parse(req.arguments || '{}');
				const questions = args.questions || [args];
				for (const q of questions) {
					this._onDidReceiveChunk.fire({
						type: 'ask_question',
						question_id: q.id || req.tool_call_id,
						question_prompt: q.prompt || q.question || '',
						question_options: q.options || [],
						question_allow_multiple: q.allow_multiple || false,
						question_title: args.title || '',
						tool_call_id: req.tool_call_id,
					});
				}
			} catch { /* */ }
			// Response will be sent by the UI when user clicks an option
			return;
		}

		const resp = await this._localExecutor.execute(req);
		if (socket !== this._ws) { return; }
		if (this._ws && this._connectionState === 'connected') {
			this._ws.send(JSON.stringify(resp));
		}

		// Update the tool call status locally (the server won't send tool_result back)
		if (this._currentAssistantMessage?.toolCalls) {
			const tc = this._currentAssistantMessage.toolCalls.find(t => t.id === req.tool_call_id);
			if (tc) {
				tc.output = resp.output || resp.error;
				tc.status = resp.error ? 'error' : 'done';
			}
		} else {
			// Tool call might be in a previous message
			for (let i = this._messages.length - 1; i >= 0; i--) {
				const msg = this._messages[i];
				if (msg.toolCalls) {
					const tc = msg.toolCalls.find(t => t.id === req.tool_call_id);
					if (tc) {
						tc.output = resp.output || resp.error;
						tc.status = resp.error ? 'error' : 'done';
						break;
					}
				}
			}
		}
		this._onDidChangeMessages.fire(this._messages);

		if (!resp.error) {
			this._refreshExplorerIfNeeded(req.name);
			this._emitCheckpointEvent(req.name, resp.output);
		}
	}

	private static readonly FS_MUTATING_TOOLS = new Set([
		'write_file', 'edit_file', 'multi_edit', 'delete_file',
		'shell', 'run_command', 'git_commit', 'git_checkout',
	]);

	private _refreshDebounceTimer: ReturnType<typeof setTimeout> | null = null;

	private _refreshExplorerIfNeeded(toolName: string): void {
		if (!SidexChatService.FS_MUTATING_TOOLS.has(toolName)) {
			return;
		}
		// Debounce: multiple rapid tool calls (e.g. subagent editing several files)
		// should coalesce into a single refresh
		if (this._refreshDebounceTimer) {
			clearTimeout(this._refreshDebounceTimer);
		}
		this._refreshDebounceTimer = setTimeout(() => {
			this._refreshDebounceTimer = null;
			this.explorerService.refresh().catch(() => { /* best effort */ });
		}, 300);
	}

	private _emitCheckpointEvent(toolName: string, output: string): void {
		if (toolName === 'checkpoint') {
			try {
				const result = JSON.parse(output);
				this._onDidReceiveChunk.fire({
					type: 'checkpoint_created',
					checkpoint_label: result.label || `checkpoint-${Date.now()}`,
					checkpoint_timestamp: (result.timestamp || Date.now() / 1000) * 1000,
					checkpoint_file_count: result.files_saved || 0,
					checkpoint_files: result.files || [],
				});
			} catch { /* malformed output */ }
		} else if (toolName === 'rollback') {
			try {
				const result = JSON.parse(output);
				this._onDidReceiveChunk.fire({
					type: 'checkpoint_restored',
					checkpoint_label: result.restored_to || result.label || '',
				});
			} catch { /* malformed output */ }
		}
	}

	private _handleChunk(chunk: IStreamChunk): void {
		this._onDidReceiveChunk.fire(chunk);

		switch (chunk.type) {
			case 'session':
				if (chunk.content) {
					if (this._dbSessionId) { this._soloSessionIds.set(this._dbSessionId, chunk.content); }
					this._sessionId = chunk.content;
				}
				break;

			case 'text':
				if (!this._currentAssistantMessage) {
					this._currentAssistantMessage = {
						role: 'assistant',
						content: '',
						toolCalls: [],
						timestamp: Date.now(),
					};
					this._messages.push(this._currentAssistantMessage);
				}
				this._currentAssistantMessage.content += chunk.content || '';
				this._onDidChangeMessages.fire(this._messages);
				break;

			case 'tool_call':
				if (!this._currentAssistantMessage) {
					this._currentAssistantMessage = {
						role: 'assistant',
						content: '',
						toolCalls: [],
						timestamp: Date.now(),
					};
					this._messages.push(this._currentAssistantMessage);
				}
				if (chunk.tool_calls) {
					for (const tc of chunk.tool_calls) {
						// Agent file edits make the semantic index stale —
						// schedule an incremental re-sync after this turn ends.
						if (SidexChatService.EDIT_TOOLS.has(tc.function.name)) {
							this._indexDirty = true;
						}

						this._currentAssistantMessage.toolCalls!.push({
							id: tc.id,
							name: tc.function.name,
							input: tc.function.arguments,
							status: 'running',
						});
					}
				}
				this._onDidChangeMessages.fire(this._messages);
				break;

			case 'tool_result':
				if (chunk.tool_call_id) {
					// Search all messages for the tool call (it may be in a prior message)
					let found = false;
					if (this._currentAssistantMessage?.toolCalls) {
						const tc = this._currentAssistantMessage.toolCalls.find(t => t.id === chunk.tool_call_id);
						if (tc) {
							tc.output = chunk.content;
							tc.status = 'done';
							found = true;
						}
					}
					if (!found) {
						for (let i = this._messages.length - 1; i >= 0; i--) {
							const msg = this._messages[i];
							if (msg.toolCalls) {
								const tc = msg.toolCalls.find(t => t.id === chunk.tool_call_id);
								if (tc) {
									tc.output = chunk.content;
									tc.status = 'done';
									found = true;
									break;
								}
							}
						}
					}
				}
				this._onDidChangeMessages.fire(this._messages);
				break;

			case 'thinking':
			if (!this._currentAssistantMessage) {
				this._currentAssistantMessage = {
					role: 'assistant',
					content: '',
					thinkingContent: '',
					toolCalls: [],
					timestamp: Date.now(),
				};
				this._messages.push(this._currentAssistantMessage);
			}
			if (this._currentAssistantMessage.thinkingContent === undefined) {
				this._currentAssistantMessage.thinkingContent = '';
			}
			this._currentAssistantMessage.thinkingContent += chunk.content || '';
			this._isThinking = true;
			this._onDidChangeMessages.fire(this._messages);
			break;

		case 'thinking_done':
			this._isThinking = false;
			break;

		case 'done':
				if (this._currentAssistantMessage) {
					this._persistMessage(this._currentAssistantMessage);
				}
				this._currentAssistantMessage = null;
				this._setStreaming(false);
				this._persistAllUnpersistedAssistantMessages();
				this._onDidChangeMessages.fire(this._messages);
				// The agent edited files this turn — refresh the index
				// (debounced; Merkle root-hash short-circuits no-op syncs).
				if (this._indexDirty) {
					this._indexDirty = false;
					this._indexing.scheduleRefresh();
				}
				break;

			case 'error':
				// Don't pollute the chat with error messages — emit a separate event
				// so the view can show it as a dismissible banner above the input.
				this._onDidReceiveChunk.fire({ type: 'error', content: chunk.error || 'An unexpected error occurred.' } as IStreamChunk);
				if (this._currentAssistantMessage) {
					this._persistMessage(this._currentAssistantMessage);
					this._currentAssistantMessage = null;
				}
				this._setStreaming(false);
				this._onDidChangeMessages.fire(this._messages);
				break;

			case 'mode_change':
				if (chunk.mode) {
					this._currentMode = chunk.mode as AgentMode;
				}
				break;

			case 'cost_update':
			case 'cost_summary':
				if (typeof chunk.total_cost === 'number') {
					this._sessionCost = chunk.total_cost;
				}
				const fromSummary = chunk.total_input_tokens
					?? chunk.usage?.input_tokens
					?? 0;
				if (fromSummary > 0) {
					this._lastPromptTokens = fromSummary;
				}
				this._onDidChangeMessages.fire(this._messages);
				break;
			case 'brief':
			case 'tick':
			case 'notice':
			case 'permission_request':
				break;
			case 'usage': {
				const used = chunk.tokens_used;
				const prompt = used?.prompt_tokens ?? chunk.usage?.input_tokens ?? 0;
				if (prompt > 0) {
					this._lastPromptTokens = prompt;
					this._onDidChangeMessages.fire(this._messages);
				}
				break;
			}

			// Server-side subagent progress events → emit as subagent_spawned/update/complete for UI
			case 'subagent_start':
			case 'subagent_running':
			case 'subagent_done': {
				const content = chunk.content || '';
				// Parse "[agent_id] (type) description" format
				const match = content.match(/\[([^\]]+)\]\s*(?:\(([^)]+)\))?\s*(.*)/);
				if (match) {
					const agentId = match[1];
					const description = match[3] || content;

					if (chunk.type === 'subagent_running') {
						this._onDidReceiveChunk.fire({
							type: 'subagent_spawned',
							subagent_id: agentId,
							subagent_description: description,
							subagent_model: this._serverModel,
							subagent_status: 'running',
							subagent_prompt: description,
						});
					} else if (chunk.type === 'subagent_done') {
						const status = content.includes('failed') ? 'failed' : 'completed';
						this._onDidReceiveChunk.fire({
							type: 'subagent_complete',
							subagent_id: agentId,
							subagent_status: status as 'completed' | 'failed',
							subagent_output: description,
						});
					}
				}
				break;
			}

			case 'turn_complete':
				if (this._currentAssistantMessage) {
					this._persistMessage(this._currentAssistantMessage);
					this._currentAssistantMessage = null;
				}
				break;
		}
	}

	private _setConnectionState(state: ConnectionState): void {
		if (this._connectionState !== state) {
			this._connectionState = state;
			this._onDidChangeConnectionState.fire(state);
		}
	}

	private _setStreaming(streaming: boolean): void {
		if (!streaming) { this._pendingSend = undefined; }
		if (this._isStreaming !== streaming) {
			this._isStreaming = streaming;
			this._onDidChangeStreaming.fire(streaming);
		}
	}

	private _scheduleReconnect(): void {
		if (this._reconnectAttempts >= 10) {
			return;
		}
		// Ensure we don't start multiple reconnect timers
		if (this._reconnectTimer) {
			clearTimeout(this._reconnectTimer);
			this._reconnectTimer = null;
		}
		const delay = Math.min(1000 * Math.pow(2, this._reconnectAttempts), 30000);
		this._reconnectAttempts++;
		this._reconnectTimer = setTimeout(() => {
			this._reconnectTimer = null;
			this.connect();
		}, delay);
	}

	override dispose(): void {
		this._modelRequestGeneration++;
		this.disconnect();
		super.dispose();
	}

	private async _indexContext(): Promise<void> {
		const result = await this._localExecutor.execute({
			type: 'tool_request',
			tool_call_id: `ctx-index-${Date.now()}`,
			name: 'context_index',
			arguments: '{}',
		});
		if (result.error) { throw new Error(result.error); }
	}

	private async _buildSearchIndex(root: string): Promise<void> {
		window.dispatchEvent(new CustomEvent('sidex-indexing-status', {
			detail: { status: 'indexing', path: root }
		}));
		try {
			await SidexChatService._getTauriInvoke()!('index_build', { root });
		} catch (error) {
			if (!this._store.isDisposed && this.workspacePath === root) {
				window.dispatchEvent(new CustomEvent('sidex-indexing-status', {
					detail: { status: 'error', path: root, error }
				}));
			}
			throw error;
		}
	}

	private _startFileWatcher(): void {
		this._localExecutor.execute({
			type: 'tool_request',
			tool_call_id: `ctx-watch-${Date.now()}`,
			name: 'context_watch',
			arguments: '{}',
		}).catch(() => {
			// File watcher failed to start — incremental indexing unavailable
		});
	}

	/** Re-fetch and re-filter the model list. Call after toggling models in Settings. */
	refreshModels(): void {
		// _fetchServerInfo uses plain HTTP (not the WS), so it works even when
		// the chat socket is disconnected — toggling models in Settings must
		// never be silently dropped.
		this._modelRefreshInFlight = undefined;
		void this._fetchServerInfo();
	}

	private _fetchOsInfo(): void {
		const invoke = (globalThis as { __TAURI_INTERNALS__?: { invoke: (cmd: string) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
		if (!invoke) { return; }
		invoke('get_os_info').then((info: unknown) => {
			const os = info as { platform?: string; arch?: string; hostname?: string };
			if (os) {
				const shell = os.platform === 'windows' ? 'powershell' : 'zsh';
				// Format like Cursor: "darwin 25.4.0" or "win32 10.0.22000"
				const platformStr = os.platform === 'macos'
					? `macOS (Apple Silicon)` // aarch64 = Apple Silicon
					: os.platform === 'windows'
						? `Windows (${os.arch})`
						: `Linux (${os.arch})`;
				this._osInfo = {
					platform: platformStr,
					arch: os.arch || 'unknown',
					shell,
				};
			}
		}).catch(() => { /* not critical */ });
	}

	private _fetchServerInfo(attempt = 0): Promise<void> {
		if (this._modelRefreshInFlight || this._store.isDisposed) { return this._modelRefreshInFlight ?? Promise.resolve(); }
		this._modelRetry.cancel();
		const generation = ++this._modelRequestGeneration;
		const delay = [750, 2000][attempt];
		const pending = resolveServerEndpoint().then(endpoint => {
			const verifyLocally = delay === undefined && endpoint.running && !this.configurationService.getValue<string>('sidex.chat.serverUrl')?.trim();
			return this._doFetchServerInfo(generation, verifyLocally);
		}).then(retry => {
			// The server can be listening before its first provider query succeeds.
			// Retry just the catalog, without re-reading secrets or blocking send.
			if (retry && delay !== undefined && generation === this._modelRequestGeneration) {
				this._modelRetry.cancelAndSet(() => void this._fetchServerInfo(attempt + 1), delay);
			}
		}).finally(() => {
			if (this._modelRefreshInFlight === pending) { this._modelRefreshInFlight = undefined; }
		});
		this._modelRefreshInFlight = pending;
		return pending;
	}

	private _doFetchServerInfo(generation = ++this._modelRequestGeneration, verifyLocally = false): Promise<boolean> {
		const httpUrl = this._serverUrl.replace(/^ws/, 'http');
		const tauriInvoke = (globalThis as { __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__?.invoke;
		return Promise.all([
			fetch(httpUrl + '/v1/models').then(r => {
				if (r.ok) { return r.json(); }
				console.warn(`[SideX-AI] model catalog HTTP status=${r.status}`);
				return undefined;
			}).catch(() => {
				console.warn('[SideX-AI] model catalog request failed');
				return undefined;
			}),
			readModelPreferences(tauriInvoke),
		]).then(async ([allModels, { names, enabled, defaultId }]) => {
			if (generation !== this._modelRequestGeneration) { return false; }

			let models = ((Array.isArray(allModels) ? allModels : []) as Array<{ id: string; name: string; provider: string; default?: boolean; context_window?: number; contextWindow?: number }>).filter(m => m && typeof m.id === 'string' && m.id.length > 0).map(m => ({
				id: m.id,
				name: m.name,
				provider: m.provider,
				contextWindow: m.contextWindow || m.context_window || contextWindowForModel(m.id),
			}));

			// Custom models (arbitrary OpenRouter IDs added in Settings) are
			// first-class: append any that aren't already in the server list.
			if (models.some(m => m.provider === 'openrouter')) {
				const live = new Set(models.map(m => m.id));
				for (const [id, name] of names) {
					if (!live.has(id)) {
						models.push({ id, name, provider: 'custom', contextWindow: contextWindowForModel(id) });
					}
				}
			}

			if (enabled) {
				const allowed = new Set(enabled);
				models = models.filter(m => allowed.has(m.id));
				// A healthy local server can return an empty list when its own
				// provider discovery fails. Verify access independently before
				// showing any saved IDs. Never substitute for a down or custom server.
				if (!models.length && verifyLocally && tauriInvoke && Array.isArray(allModels)) {
					const live = await readEnabledProviderModels(tauriInvoke, enabled);
					if (generation !== this._modelRequestGeneration) { return false; }
					models = live.map(m => ({ ...m, contextWindow: contextWindowForModel(m.id) }));
				}
			}
			const available = new Set(models.map(m => m.id));
			this._newChatModel = defaultId && available.has(defaultId)
				? defaultId : enabled?.find(id => available.has(id)) ?? '';
			const fresh = !this._messages?.length && !this._sessionId && !this._manualSelection;
			if (!available.has(this._serverModel) || (fresh && this._newChatModel)) {
				this._manualSelection = false;
				this._serverModel = this._newChatModel || models[0]?.id || '';
			}
			this._availableModels = models;
			if (this._serverModel) {
				try { localStorage.setItem(SidexChatService.MODEL_STORAGE_KEY, this._serverModel); } catch { /* */ }
			}
			console.info(`[SideX-AI] model catalog ready count=${models.length} selected=${!!this._serverModel}`);
			this._onDidChangeModels.fire(models);
			return models.length === 0 && !!enabled?.length;
		});
	}
}

export function contextWindowForModel(modelId: string): number {
	const id = (modelId || '').toLowerCase();
	if (id.includes('gemini') || id.includes('fable') || id.includes('mythos') || id.includes('gpt-4.1')) {
		return 1_000_000;
	}
	if (id.includes('gpt-4o')) {
		return 128_000;
	}
	if (id.includes('gpt-5') || id.includes('codex')) {
		return 400_000;
	}
	if (id.includes('1m') && id.includes('claude')) {
		return 1_000_000;
	}
	return 200_000;
}

registerSingleton(ISidexChatService, SidexChatService, InstantiationType.Delayed);
