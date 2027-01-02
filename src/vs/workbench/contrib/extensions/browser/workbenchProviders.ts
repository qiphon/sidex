import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../base/common/observable.js';
import { ResourceTree } from '../../../../base/common/resourceTree.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { getWorkbenchContribution } from '../../../common/contributions.js';
import { SIDEX_FLOATING_CHAT_ID } from '../../sidexChat/browser/inline/codeComments.js';
import type { FloatingChat } from '../../sidexChat/browser/floatingChat.js';
import type { ParticipantReply } from '../../sidexChat/browser/participantChat.js';
import { URI } from '../../../../base/common/uri.js';
import { Schemas } from '../../../../base/common/network.js';
import { MarkdownString } from '../../../../base/common/htmlContent.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IQuickInputService } from '../../../../platform/quickinput/common/quickInput.js';
import { IUriIdentityService } from '../../../../platform/uriIdentity/common/uriIdentity.js';
import { Action2, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { localize2 } from '../../../../nls.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { AuthenticationSession, AuthenticationSessionsChangeEvent, IAuthenticationService } from '../../../services/authentication/common/authentication.js';
import type { ThemeIcon } from '../../../../base/common/themables.js';
import { ContextKeyExpr, IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import type { Command } from '../../../../editor/common/languages.js';
import { IQuickDiffService } from '../../scm/common/quickDiff.js';
import { ISCMProvider, ISCMResource, ISCMResourceGroup, ISCMService } from '../../scm/common/scm.js';
import type { WebviewInput } from '../../webviewPanel/browser/webviewEditorInput.js';
import { IWebviewWorkbenchService } from '../../webviewPanel/browser/webviewWorkbenchService.js';
import { ISidexChatService } from '../../sidexChat/browser/sidexChatService.js';
import { cellStatus } from '../../notebook/common/cellStatus.js';
import { notebookRenderers } from '../../notebook/browser/notebookRenderers.js';
import { serverHttpUrl } from '../../sidexChat/browser/localServer.js';

interface Changes {
	kind: 'scm'; key: string; id: string; label: string; root?: string; count?: number; accept?: string; quickDiff?: boolean;
	input: { placeholder: string; value: string; visible: boolean; enabled: boolean };
	commitTemplate?: string;
	status?: { title: string; tooltip?: string }[];
	groups: { id: string; label: string; hideWhenEmpty: boolean; context?: string; items: {
		icon?: string | ThemeIcon; iconDark?: string | ThemeIcon; title?: string;
		uri: string; context?: string; tooltip?: string; strikeThrough?: boolean; faded?: boolean; hasCommand: boolean;
	}[] }[];
}
interface Review {
	kind: 'comments'; key: string; id: string; label: string; canComment?: boolean; canReact?: boolean;
	options?: { prompt?: string; placeHolder?: string };
	actions?: { index: number; title: string; when?: string }[];
	threads: {
		uri: string; range?: { start: { line: number }; end: { line: number } }; handle: number; revision: number;
		label?: string; contextValue?: string; state?: number; collapsibleState: number;
		canReply: boolean | { name: string; iconPath?: string };
		comments: {
			text: string; author: string; label?: string; timestamp?: number; mode?: number; authorIcon?: string; contextValue?: string;
			reactions?: { label: string; count: number; authorHasReacted: boolean; iconPath: string }[];
		}[];
	}[];
}
interface ModelRequest {
	kind: 'modelRequest' | 'authRequest' | 'toolRequest'; name?: string; detail?: string; provider?: string; scopes?: string[]; account?: { id: string; label: string }; id: number; caller?: string; model?: string; messages?: { role: string; content: string }[];
}
interface DiscoveryProvider {
	kind: 'timeline' | 'mcp'; key: string; label: string; schemes?: string[];
}
interface HistoryEntry {
	label?: string; resourceUri?: string; timestamp: number; description?: string; handle?: number;
}
interface ServerInfo {
	label: string; transport: string; version?: string; handle: number;
}
export type ProviderEvent = Changes | Review | ModelRequest | DiscoveryProvider |
	{ kind: 'customEditor' | 'serializer'; key: string; id: string; owner?: string } |
	{ kind: 'participant'; key: string; id: string; owner?: string } |
	{ kind: 'chatProgress'; session: string; message: string } |
	{ kind: 'cellStatus'; key: string; notebookType: string } |
	{ kind: 'auth'; key: string; id: string; label: string; multiple: boolean } |
	{ kind: 'sessionsChanged'; key: string; handle: number } | { kind: 'remove' | 'kernel'; key: string } | { kind: 'modelCancel'; id: number };

type Request = (params: Record<string, unknown>) => Promise<unknown>;

export class WorkbenchProviders extends Disposable {
	private readonly records = new Map<string, IDisposable>();
	private readonly repositories = new Map<string, (data: Changes) => void>();
	private readonly reviews = new Map<string, Review>();
	private readonly sessions = new Map<string, Emitter<AuthenticationSessionsChangeEvent>>();
	private readonly participantPanel = this._register(new MutableDisposable());
	private readonly chatProgress = new Map<string, (message: string) => void>();
	private readonly models = new Map<number, AbortController>();
	private readonly marks = this._register(new DisposableStore());

	constructor(
		private readonly request: Request,
		private readonly bindPanel: (panelId: string, input: WebviewInput) => () => void,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IModelService private readonly modelService: IModelService,
		@IEditorService private readonly editorService: IEditorService
	) {
		super();
		this._register(notebookRenderers.connect(request));
		this._register(CommandsRegistry.registerCommand('_sidex.kernel', (_, args) => {
			const { op, key, uri, cells, index, metadata } = args as Record<string, unknown>;
			if (op === 'kernels') { return request({ op, uri }); }
			if ((op !== 'run' && op !== 'interrupt' && op !== 'close') || typeof key !== 'string' || !key.startsWith('kernel:') || typeof uri !== 'string') {
				throw new Error('Invalid notebook request');
			}
			return request({ op, key, uri, cells, index, metadata });
		}));
		this._register(modelService.onModelAdded(model => {
			if (this.reviews.size) { this.updateComments(model.uri.toString()); }
		}));
		const bridge = this;
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: 'sidex.editor.openCustom', title: localize2('openCustomEditor', 'Open Active File with Extension Editor'), f1: true });
			}
			async run() {
				const resource = bridge.editorService.activeEditor?.resource;
				if (!resource) { throw new Error('请先打开需要查看的文件。'); }
				const choices = await request({ op: 'customEditors' }) as { key: string; id: string; owner?: string }[];
				if (!choices.length) { throw new Error('未找到可用的扩展编辑器。'); }
				const quick = bridge.instantiation.invokeFunction(a => a.get(IQuickInputService));
				const choice = await quick.pick(choices.map(p => ({ label: p.id, description: p.owner, key: p.key })), { placeHolder: '选择扩展编辑器' });
				if (choice) { await request({ op: 'openCustomEditor', key: choice.key, uri: resource.toString() }); }
			}
		}));
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: 'sidex.chat.askParticipant', title: localize2('askParticipant', 'Chat: Ask Extension Participant'), f1: true });
			}
			run() { return bridge.askParticipant(); }
		}));
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: 'sidex.timeline.show', title: localize2('extensionTimeline', 'Timeline: Show Extension History'), f1: true });
			}
			run() { return bridge.showTimeline(); }
		}));
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: 'sidex.mcp.show', title: localize2('extensionMcp', 'MCP: Inspect Extension Servers'), f1: true });
			}
			run() { return bridge.showMcp(); }
		}));
		this._register(registerAction2(class extends Action2 {
			constructor() {
				super({ id: 'sidex.comments.show', title: localize2('reviewThreads', 'Comments: Show Extension Review Threads'), f1: true });
			}
			run() { return bridge.showComments(); }
		}));
	}

	override dispose(): void {
		for (const c of this.models.values()) { c.abort(); }
		for (const d of this.records.values()) { d.dispose(); }
		this.records.clear();
		super.dispose();
	}

	restore(events: ProviderEvent[]): void {
		const keys = new Set(events.flatMap(event => 'key' in event ? [event.key] : []));
		for (const key of this.records.keys()) {
			if (!keys.has(key)) { this.accept({ kind: 'remove', key }); }
		}
		for (const event of events) { this.accept(event); }
	}

	accept(event: ProviderEvent): void {
		switch (event.kind) {
			case 'remove':
				this.records.get(event.key)?.dispose();
				this.records.delete(event.key);
				break;
			case 'customEditor':
			case 'serializer': {
				if (this.records.has(event.key)) { break; }
				const service = this.instantiation.invokeFunction(a => a.get(IWebviewWorkbenchService));
				this.records.set(event.key, service.registerResolver({
					canResolve: panel => panel.viewType === event.id && (event.kind === 'customEditor'
						? !!panel.extensionCustomEditor && panel.extensionCustomEditor.owner === event.owner
						: !panel.extensionCustomEditor),
					resolveWebview: async (panel, token) => {
						if (token.isCancellationRequested) { return; }
						const panelId = 'revived.' + generateUuid();
						if (event.kind === 'customEditor' && panel.extensionCustomEditor) {
							const syncState = this.bindPanel(panelId, panel);
							await this.request({ op: 'openCustomEditor', key: event.key, panelId, uri: panel.extensionCustomEditor.uri });
							syncState();
							return;
						}
						let state: unknown;
						if (panel.webview.state) {
							try { state = JSON.parse(panel.webview.state); } catch { /* Ignore invalid persisted state. */ }
						}
						const syncState = this.bindPanel(panelId, panel);
						await this.request({ op: 'deserialize', key: event.key, panelId, state, title: panel.getName(),
							options: { enableScripts: panel.webview.contentOptions.allowScripts } });
						syncState();
					}
				}));
				break;
			}
			case 'chatProgress':
				this.chatProgress.get(event.session)?.(event.message);
				break;
			case 'cellStatus':
				if (event.notebookType === 'jupyter-notebook') {
					this.records.get(event.key)?.dispose();
					this.records.set(event.key, cellStatus.register(event.key, this.request));
				}
				break;
			case 'scm':
				if (!this.records.has(event.key)) { this.registerRepository(event); }
				this.repositories.get(event.key)?.(event);
				break;
			case 'auth':
				if (!this.records.has(event.key)) { this.registerAuth(event); }
				break;
			case 'sessionsChanged': {
				const target = this.sessions.get(event.key);
				if (!target) { break; }
				void this.request({ key: event.key, op: 'sessionChanges', handle: event.handle }).then(delta => {
					if (this.sessions.get(event.key) === target && delta) { target.fire(delta as AuthenticationSessionsChangeEvent); }
				}, () => { /* The provider disconnected. */ });
				break;
			}
			case 'comments':
				this.reviews.set(event.key, event);
				this.records.set(event.key, toDisposable(() => { this.reviews.delete(event.key); this.updateComments(); }));
				this.updateComments();
				break;
			case 'toolRequest':
			case 'authRequest':
			case 'modelRequest':
				void this.modelRequest(event);
				break;
			case 'modelCancel':
				this.models.get(event.id)?.abort();
				break;
		}
	}

	private async askParticipant(): Promise<void> {
		const { quick, chat, dialog, opener } = this.instantiation.invokeFunction(a => ({
			quick: a.get(IQuickInputService), chat: a.get(ISidexChatService), dialog: a.get(IDialogService), opener: a.get(IOpenerService)
		}));
		const participants = await this.request({ op: 'chatParticipants' }) as { key: string; id: string; owner?: string; icon?: string }[];
		if (!participants.length) { await dialog.info('未找到已启用的扩展聊天参与者。'); return; }
		const participant = await quick.pick(participants.map(p => ({
			label: p.id, description: p.owner, key: p.key, iconClass: p.icon && /^[\w-]+$/.test(p.icon) ? 'codicon codicon-' + p.icon : undefined
		})), { placeHolder: '选择接收问题的扩展' });
		if (!participant) { return; }
		if (!chat.availableModels.length) { await dialog.info('请先在 SideX 设置中启用可用的模型。'); return; }
		const model = await quick.pick(chat.availableModels.map(m => ({ label: m.name, description: m.provider, id: m.id })), { placeHolder: '选择提供给扩展的模型' });
		if (!model) { return; }
		let session = generateUuid();
		let selected = participant;
		const used = new Set<string>();
		const send = (op: string, values?: Record<string, unknown>) => this.request({ key: selected.key, session, op, ...values });
		const close = () => {
			this.chatProgress.delete(session);
			for (const key of used) { void this.request({ key, session, op: 'chatClose' }).catch(() => {}); }
			used.clear();
			session = generateUuid();
		};
		const floating = getWorkbenchContribution(SIDEX_FLOATING_CHAT_ID) as FloatingChat;
		this.participantPanel.value = floating.showParticipant({
			get name() { return selected.label; },
			model: model.label, owner: participant.description,
			ask: async (text, progress, followup) => {
				if (followup?.participant && followup.participant !== selected.label) {
					const peer = participants.find(p => p.id === followup.participant && p.owner && p.owner === participant.description);
					if (!peer) { throw new Error('无法向其他扩展转发后续消息。'); }
					selected = { ...participant, label: peer.id, key: peer.key };
				}
				if (!chat.availableModels.some(m => m.id === model.id)) { throw new Error('模型已停用或不可用。'); }
				const turn = session;
				used.add(selected.key);
				const match = /^\/(\S+)\s+([\s\S]+)/.exec(text);
				const prompt = match?.[2] ?? text;
				const resource = this.editorService.activeEditor?.resource;
				const activeFile = /(?:^|\s)#file(?=$|\s)/.test(prompt) && resource?.scheme === 'file' ? resource.toString() : undefined;
				this.chatProgress.set(turn, progress);
				try { return await send('chatAsk', { model: model.id, prompt, command: followup?.command ?? match?.[1], activeFile }) as ParticipantReply; }
				finally { this.chatProgress.delete(turn); }
			},
			open: async (uri, selection) => {
				if (uri.scheme === 'file') { return this.editorService.openEditor({ resource: uri, options: { selection } }); }
				return opener.open(uri, { allowCommands: false, openExternal: true, fromUserGesture: true });
			},
			action: handle => send('chatAction', { handle }),
			feedback: helpful => send('chatFeedback', { helpful }),
			cancel: close,
			close
		});
	}

	private async modelRequest(event: ModelRequest) {
		const controller = new AbortController();
		this.models.set(event.id, controller);
		const reply: Record<string, unknown> = { op: 'modelResponse', id: event.id };
		try {
			const { chat, dialog, config } = this.instantiation.invokeFunction(a => ({
				chat: a.get(ISidexChatService), dialog: a.get(IDialogService), config: a.get(IConfigurationService)
			}));
			if (event.kind === 'toolRequest') {
				const { confirmed } = await dialog.confirm({
					message: '允许扩展调用 ' + event.name + '？',
					detail: (event.caller || '未识别的扩展') + ' → ' + (event.provider || '未识别的扩展') + '\n' + event.detail,
					primaryButton: '仅允许这一次'
				});
				reply.value = confirmed;
			} else if (event.kind === 'authRequest') {
				const { confirmed } = await dialog.confirm({
					message: '允许扩展访问账户凭据？',
					detail: (event.caller || '未识别的扩展') + ' 请求访问 ' + event.provider + ' 的会话。权限范围 ' +
						(event.scopes?.join(', ') || '默认') + (event.account ? '。账户 ' + event.account.label + ' (' + event.account.id + ')' : '') + '。仅向可信扩展提供访问令牌。' + (event.detail ? '\n' + event.detail : ''),
					primaryButton: '仅允许这一次'
				});
				reply.value = confirmed;
			} else if (!event.messages) {
				reply.value = chat.availableModels.map(({ id, provider, name, contextWindow }) => ({ id, provider, name, contextWindow }));
			} else {
				const model = chat.availableModels.find(m => m.id === event.model);
				if (!model) { throw new Error('模型已停用或不可用'); }
				const base = serverHttpUrl(config.getValue<string>('sidex.chat.serverUrl'));
				const { confirmed } = await dialog.confirm({
					message: '允许扩展调用 ' + model.name + '？',
					detail: (event.caller || '扩展宿主') + ' · ' + new URL(base).origin + '\n本次发送 ' +
						event.messages.length + ' 条文本消息，可能产生费用。\n' + event.messages.map(m => m.content).join('\n').slice(0, 600),
					primaryButton: '允许本次请求'
				});
				if (!confirmed || !chat.availableModels.some(m => m.id === model.id)) { throw new Error('未授权模型请求'); }
				const response = await fetch(base + '/v1/extension-chat', {
					method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
					body: JSON.stringify({ model: model.id, messages: event.messages })
				});
				if (!response.ok) { throw new Error('模型请求失败 ' + response.status); }
				reply.value = (await response.json()).text;
			}
		} catch (e) { reply.error = String(e); }
		this.models.delete(event.id);
		if (!controller.signal.aborted) { await this.request(reply).catch(() => undefined); }
	}

	private registerAuth(event: Extract<ProviderEvent, { kind: 'auth' }>) {
		const { key, id, label } = event;
		const service = this.instantiation.invokeFunction(a => a.get(IAuthenticationService));
		if (service.isAuthenticationProviderRegistered(id)) { return; }
		const emitter = new Emitter<AuthenticationSessionsChangeEvent>();
		service.registerAuthenticationProvider(id, {
			id, label, supportsMultipleAccounts: event.multiple, onDidChangeSessions: emitter.event,
			getSessions: (scopes, options) => this.request({ key, op: 'sessions', scopes, options }) as Promise<AuthenticationSession[]>,
			createSession: (scopes, options) => this.request({ key, op: 'login', scopes, options }) as Promise<AuthenticationSession>,
			removeSession: async session => { await this.request({ key, op: 'logout', session }); }
		});
		this.sessions.set(key, emitter);
		this.records.set(key, toDisposable(() => {
			service.unregisterAuthenticationProvider(id);
			emitter.dispose();
			this.sessions.delete(key);
		}));
	}

	private threads() {
		return [...this.reviews.values()].flatMap(review => review.threads.map(thread => ({
			uri: URI.parse(thread.uri), line: (thread.range?.end.line ?? 0) + 1, review, thread,
			body: thread.comments.map(c => [
				c.author || review.label, c.label, c.timestamp !== undefined ? new Date(c.timestamp).toLocaleString() : '',
				c.text, c.reactions?.map(r => r.label + ' ' + r.count).join(' ')
			].filter(Boolean).join('  ')).join('\n')
		})));
	}

	private updateComments(only?: string) {
		if (!only) { this.marks.clear(); }
		for (const t of this.threads()) {
			if (only && only !== t.uri.toString()) { continue; }
			const model = this.modelService.getModel(t.uri);
			if (!model) { continue; }
			const ids = model.deltaDecorations([], [{
				range: new Range(t.line, 1, t.line, 1),
				options: { description: 'extension-review', isWholeLine: true, hoverMessage: new MarkdownString().appendText(t.body),
					glyphMarginClassName: 'codicon codicon-comment', glyphMarginHoverMessage: new MarkdownString().appendText(t.body) }
			}]);
			this.marks.add(toDisposable(() => { if (!model.isDisposed()) { model.deltaDecorations(ids, []); } }));
		}
	}

	private async commentActions(review: Review, thread: Review['threads'][number]) {
		const { quick, keys } = this.instantiation.invokeFunction(a => ({
			quick: a.get(IQuickInputService), keys: a.get(IContextKeyService)
		}));
		const params = { key: review.key, thread: thread.handle, revision: thread.revision };
		const choices: { label: string; description?: string; run(): Promise<void> }[] = [];
		if (thread.canReply && review.actions?.length) {
			const scope = keys.createOverlay([
				['commentController', review.id], ['commentThread', thread.contextValue],
				['commentThreadIsEmpty', !thread.comments.length], ['commentIsEmpty', false]
			]);
			for (const action of review.actions) {
				if (action.when) {
					const rule = ContextKeyExpr.deserialize(action.when);
					if (!rule || !scope.contextMatchesRules(rule)) { continue; }
				}
				choices.push({
					label: action.title,
					description: typeof thread.canReply === 'object' ? thread.canReply.name : review.label,
					run: async () => {
						const text = await quick.input({ prompt: review.options?.prompt, placeHolder: review.options?.placeHolder });
						if (text?.trim()) { await this.request({ ...params, op: 'commentReply', action: action.index, text }); }
					}
				});
			}
		}
		if (review.canReact) {
			thread.comments.forEach((comment, i) => comment.reactions?.forEach((reaction, j) => choices.push({
				label: (reaction.authorHasReacted ? '$(check) ' : '') + reaction.label + ' ' + reaction.count,
				description: comment.author + ' · ' + comment.text,
				run: async () => { await this.request({ ...params, op: 'commentReaction', comment: i, reaction: j }); }
			})));
		}
		if (choices.length) {
			const selected = await quick.pick(choices, { placeHolder: thread.label || review.options?.prompt || review.label });
			await selected?.run();
		}
	}


	private async showComments() {
		const resource = this.editorService.activeEditor?.resource;
		const entries: { label: string; description: string; uri: URI; line: number; run?(): Promise<void> }[] = this.threads().map(t => ({
			label: t.thread.label || t.body || t.review.label,
			description: (t.thread.state === 1 ? '$(check) ' : '') + t.uri.path + ' · ' + t.line,
			detail: t.thread.collapsibleState === 1 ? t.body : undefined,
			uri: t.uri, line: t.line, run: () => this.commentActions(t.review, t.thread)
		}));
		if (resource && this.modelService.getModel(resource)) {
			const ranges = await Promise.allSettled([...this.reviews.values()].filter(r => r.canComment).map(async review => {
				const result = await this.request({ key: review.key, op: 'commentRanges', uri: resource.toString() }) as {
					ranges: { start: { line: number }; end: { line: number } }[]; enableFileComments: boolean;
				};
				const options = result.ranges.map(r => ({
					label: review.label, description: `可评论行 ${r.start.line + 1}–${r.end.line + 1}`, uri: resource, line: r.start.line + 1
				}));
				if (result.enableFileComments) { options.push({ label: review.label, description: '可评论整个文件', uri: resource, line: 1 }); }
				return options;
			}));
			for (const result of ranges) { if (result.status === 'fulfilled') { entries.push(...result.value); } }
		}
		const choice = await this.instantiation.invokeFunction(a => a.get(IQuickInputService)).pick(entries, { placeHolder: '选择评论或可评论范围以定位代码' });
		if (choice) {
			await this.editorService.openEditor({ resource: choice.uri, options: { selection: { startLineNumber: choice.line, startColumn: 1 } } });
			await choice.run?.();
		}
	}

	private async showTimeline() {
		const { quick, dialog } = this.instantiation.invokeFunction(a => ({ quick: a.get(IQuickInputService), dialog: a.get(IDialogService) }));
		const resource = this.editorService.activeEditor?.resource;
		const entries = await this.request({ op: 'discover', kind: 'timeline' }) as DiscoveryProvider[];
		const providers = entries.filter(p => !p.schemes || (resource && (p.schemes.includes('*') || p.schemes.includes(resource.scheme))));
		if (!providers.length) { return dialog.info('没有可用于当前文件或工作区的扩展时间线。'); }
		const provider = providers.length === 1 ? providers[0] : await quick.pick(providers, { placeHolder: '选择时间线' });
		if (!provider) { return; }
		const { key } = provider;
		let cursor: string | undefined;
		while (true) {
			const page = await this.request({ op: 'timeline', key, uri: resource?.toString(), cursor }) as { items: HistoryEntry[]; cursor?: string };
			const items = page.items.map(item => ({
				label: item.label || item.resourceUri || provider.label,
				description: new Date(item.timestamp).toLocaleString(), detail: item.description, item
			}));
			const picks = page.cursor && page.cursor !== cursor ? [...items, { label: '下一页', item: undefined }] : items;
			if (!picks.length) { return dialog.info('没有更多历史记录。'); }
			const choice = await quick.pick(picks, { placeHolder: provider.label, matchOnDetail: true });
			if (!choice) { return; }
			if (!choice.item) { cursor = page.cursor; continue; }
			const { handle, resourceUri } = choice.item;
			if (handle !== undefined) { await this.request({ op: 'timelineOpen', key, handle }); }
			else if (resourceUri) { await this.editorService.openEditor({ resource: URI.parse(resourceUri) }); }
			else { await dialog.info(choice.label, choice.item.description); }
			return;
		}
	}

	private async showMcp() {
		const { quick, dialog } = this.instantiation.invokeFunction(a => ({ quick: a.get(IQuickInputService), dialog: a.get(IDialogService) }));
		const providers = await this.request({ op: 'discover', kind: 'mcp' }) as DiscoveryProvider[];
		if (!providers.length) { return dialog.info('没有提供 MCP 服务器的扩展。'); }
		const provider = providers.length === 1 ? providers[0] : await quick.pick(providers, { placeHolder: '选择 MCP 扩展' });
		if (!provider) { return; }
		const { key } = provider;
		const servers = await this.request({ op: 'mcp', key }) as ServerInfo[];
		if (!servers.length) { return dialog.info('此扩展未提供 MCP 服务器。'); }
		const choice = await quick.pick(servers.map(s => ({ ...s, description: s.transport })), { placeHolder: '选择服务器以请求扩展解析配置' });
		if (!choice) { return; }
		const info = await this.request({ op: 'mcpResolve', key, handle: choice.handle }) as ServerInfo;
		await dialog.info(info.label, [provider.label, info.transport, info.version].filter(Boolean).join(' · '));
	}

	private registerRepository(data: Changes) {
		const { scm, languages, identity } = this.instantiation.invokeFunction(a => ({
			scm: a.get(ISCMService), languages: a.get(ILanguageService), identity: a.get(IUriIdentityService)
		}));
		const store = new DisposableStore();
		const { key } = data;
		const rootUri = data.root ? URI.parse(data.root) : undefined;
		const input = store.add(this.modelService.createModel('', languages.createById('scminput'), URI.from({
			scheme: Schemas.vscodeSourceControl, path: '/extension/' + key + '/input'
		})));
		const changed = store.add(new Emitter<void>());
		const resources = store.add(new Emitter<void>());
		const count = observableValue<number | undefined>(this, data.count);
		const commit = '_sidex.scm.accept.' + key;
		const status = '_sidex.scm.status.' + key;
		const open = '_sidex.scm.open.' + key;
		const commitTemplate = observableValue(this, data.commitTemplate ?? '');
		const statusBarCommands = observableValue<readonly Command[] | undefined>(this, undefined);
		const groups: ISCMResourceGroup[] = [];
		const provider: ISCMProvider = {
			id: 'extension:' + key, providerId: data.id, rootUri, label: data.label, name: data.label, groups,
			inputBoxTextModel: input, onDidChangeResourceGroups: changed.event, onDidChangeResources: resources.event,
			contextValue: observableValue(this, data.id), count, commitTemplate,
			artifactProvider: observableValue(this, undefined), historyProvider: observableValue(this, undefined),
			actionButton: observableValue(this, undefined), statusBarCommands,
			get acceptInputCommand() { return data.accept ? { id: commit, title: data.accept } : undefined; },
			getOriginalResource: async uri => {
				if (!data.quickDiff) { return null; }
				const original = await this.request({ op: 'original', key, uri: uri.toString() }) as string | undefined;
				return original ? URI.parse(original) : null;
			},
			dispose() { }
		};
		const repository = scm.registerSCMProvider(provider);
		store.add(CommandsRegistry.registerCommand(commit, () => this.request({ op: 'accept', key })));
		store.add(CommandsRegistry.registerCommand(status, (_, index) => this.request({ op: 'status', key, index })));
		store.add(CommandsRegistry.registerCommand(open, (_, group, uri) => this.request({ op: 'open', key, group, uri })));
		let applying = false;
		store.add(repository.input.onDidChange(() => {
			if (!applying) { void this.request({ op: 'input', key, value: repository.input.value }).catch(() => undefined); }
		}));
		const quickDiff = store.add(new MutableDisposable());
		this.repositories.set(key, next => {
			data = next;
			if (data.quickDiff && !quickDiff.value) {
				const service = this.instantiation.invokeFunction(a => a.get(IQuickDiffService));
				quickDiff.value = service.addQuickDiffProvider({
					id: provider.id + '.quickDiff', label: data.label, kind: 'primary', rootUri,
					getOriginalResource: uri => provider.getOriginalResource(uri)
				});
			} else if (!data.quickDiff) { quickDiff.clear(); }
			applying = true;
			try {
				if (repository.input.value !== data.input.value) { repository.input.setValue(data.input.value, false); }
				repository.input.placeholder = data.input.placeholder;
				repository.input.visible = data.input.visible;
				repository.input.enabled = data.input.enabled;
			} finally { applying = false; }
			commitTemplate.set(next.commitTemplate ?? '', undefined);
			statusBarCommands.set(next.status?.map((command, index) => ({ ...command, id: status, arguments: [index] })), undefined);
			groups.length = 0;
			for (const g of data.groups) {
				const entries: ISCMResource[] = [];
				const group: ISCMResourceGroup = {
					id: g.id, label: g.label, hideWhenEmpty: g.hideWhenEmpty, provider, resources: entries,
					get resourceTree() { return tree; },
					onDidChange: Event.None, onDidChangeResources: Event.None, multiDiffEditorEnableViewChanges: false, contextValue: g.context
				};
				const tree = new ResourceTree<ISCMResource, ISCMResourceGroup>(group, rootUri ?? URI.file('/'), identity.extUri);
				for (const item of g.items) {
					const sourceUri = URI.parse(item.uri);
					const entry: ISCMResource = {
						sourceUri, resourceGroup: group, contextValue: item.context,
						decorations: {
							tooltip: item.tooltip, strikeThrough: item.strikeThrough, faded: item.faded,
							icon: typeof item.icon === 'string' ? URI.parse(item.icon) : item.icon,
							iconDark: typeof item.iconDark === 'string' ? URI.parse(item.iconDark) : item.iconDark
						},
						command: item.hasCommand ? { id: open, title: item.title ?? '', arguments: [g.id, item.uri] } : undefined,
						multiDiffEditorOriginalUri: undefined, multiDiffEditorModifiedUri: undefined,
						open: async preserveFocus => {
							if (item.hasCommand) { await this.request({ op: 'open', key, group: g.id, uri: item.uri }); }
							else { await this.editorService.openEditor({ resource: sourceUri, options: { preserveFocus } }); }
						}
					};
					entries.push(entry);
					group.resourceTree.add(sourceUri, entry);
				}
				groups.push(group);
			}
			count.set(next.count ?? groups.reduce((n, g) => n + g.resources.length, 0), undefined);
			changed.fire();
			resources.fire();
		});
		this.records.set(key, toDisposable(() => { this.repositories.delete(key); repository.dispose(); store.dispose(); }));
	}
}
