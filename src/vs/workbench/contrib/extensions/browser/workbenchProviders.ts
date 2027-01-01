import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../base/common/observable.js';
import { ResourceTree } from '../../../../base/common/resourceTree.js';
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
import { ISCMProvider, ISCMResource, ISCMResourceGroup, ISCMService } from '../../scm/common/scm.js';
import { ISidexChatService } from '../../sidexChat/browser/sidexChatService.js';
import { cellStatus } from '../../notebook/common/cellStatus.js';
import { serverHttpUrl } from '../../sidexChat/browser/localServer.js';

interface Changes {
	kind: 'scm'; key: string; id: string; label: string; root?: string; count?: number; accept?: string;
	input: { placeholder: string; value: string; visible: boolean; enabled: boolean };
	groups: { id: string; label: string; hideWhenEmpty: boolean; items: {
		uri: string; context?: string; tooltip?: string; strikeThrough?: boolean; faded?: boolean; hasCommand: boolean;
	}[] }[];
}
interface Review {
	kind: 'comments'; key: string; label: string;
	threads: { uri: string; range?: { start: { line: number } }; comments: { text: string; author: string }[] }[];
}
interface ModelRequest {
	kind: 'modelRequest' | 'authRequest' | 'toolRequest'; name?: string; detail?: string; provider?: string; scopes?: string[]; id: number; caller?: string; model?: string; messages?: { role: string; content: string }[];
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
	{ kind: 'cellStatus'; key: string; notebookType: string } |
	{ kind: 'auth'; key: string; id: string; label: string; multiple: boolean } |
	{ kind: 'remove' | 'sessionsChanged' | 'kernel'; key: string } | { kind: 'modelCancel'; id: number };

type Request = (params: Record<string, unknown>) => Promise<unknown>;

export class WorkbenchProviders extends Disposable {
	private readonly records = new Map<string, IDisposable>();
	private readonly repositories = new Map<string, (data: Changes) => void>();
	private readonly reviews = new Map<string, Review>();
	private readonly sessions = new Map<string, Emitter<AuthenticationSessionsChangeEvent>>();
	private readonly models = new Map<number, AbortController>();
	private readonly marks = this._register(new DisposableStore());

	constructor(
		private readonly request: Request,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IModelService private readonly modelService: IModelService,
		@IEditorService private readonly editorService: IEditorService
	) {
		super();
		this._register(CommandsRegistry.registerCommand('_sidex.kernel', (_, args) => {
			const { op, key, uri, cells, index, metadata } = args as Record<string, unknown>;
			if (op === 'kernels') { return request({ op }); }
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
			case 'sessionsChanged':
				this.sessions.get(event.key)?.fire({ added: undefined, removed: undefined, changed: undefined });
				break;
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
						(event.scopes?.join(', ') || '默认') + '。仅向可信扩展提供访问令牌。',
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
			uri: URI.parse(thread.uri), line: (thread.range?.start.line ?? 0) + 1,
			body: thread.comments.map(c => (c.author || review.label) + '  ' + c.text).join('\n')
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

	private async showComments() {
		const choice = await this.instantiation.invokeFunction(a => a.get(IQuickInputService)).pick(
			this.threads().map(t => ({ label: t.body, description: t.uri.path + ' · ' + t.line, t })), { placeHolder: '选择评论以定位代码' });
		if (choice) {
			await this.editorService.openEditor({ resource: choice.t.uri, options: { selection: { startLineNumber: choice.t.line, startColumn: 1 } } });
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
		const groups: ISCMResourceGroup[] = [];
		const provider: ISCMProvider = {
			id: 'extension:' + key, providerId: data.id, rootUri, label: data.label, name: data.label, groups,
			inputBoxTextModel: input, onDidChangeResourceGroups: changed.event, onDidChangeResources: resources.event,
			contextValue: observableValue(this, data.id), count, commitTemplate: observableValue(this, ''),
			artifactProvider: observableValue(this, undefined), historyProvider: observableValue(this, undefined),
			actionButton: observableValue(this, undefined), statusBarCommands: observableValue(this, undefined),
			get acceptInputCommand() { return data.accept ? { id: commit, title: data.accept } : undefined; },
			getOriginalResource: async () => null, dispose() { }
		};
		const repository = scm.registerSCMProvider(provider);
		store.add(CommandsRegistry.registerCommand(commit, () => this.request({ op: 'accept', key })));
		let applying = false;
		store.add(repository.input.onDidChange(() => {
			if (!applying) { void this.request({ op: 'input', key, value: repository.input.value }).catch(() => undefined); }
		}));
		this.repositories.set(key, next => {
			data = next;
			applying = true;
			try {
				if (repository.input.value !== data.input.value) { repository.input.setValue(data.input.value, false); }
				repository.input.placeholder = data.input.placeholder;
				repository.input.visible = data.input.visible;
				repository.input.enabled = data.input.enabled;
			} finally { applying = false; }
			groups.length = 0;
			for (const g of data.groups) {
				const entries: ISCMResource[] = [];
				const group: ISCMResourceGroup = {
					id: g.id, label: g.label, hideWhenEmpty: g.hideWhenEmpty, provider, resources: entries,
					get resourceTree() { return tree; },
					onDidChange: Event.None, onDidChangeResources: Event.None, multiDiffEditorEnableViewChanges: false, contextValue: undefined
				};
				const tree = new ResourceTree<ISCMResource, ISCMResourceGroup>(group, rootUri ?? URI.file('/'), identity.extUri);
				for (const item of g.items) {
					const sourceUri = URI.parse(item.uri);
					const entry: ISCMResource = {
						sourceUri, resourceGroup: group, decorations: item, command: undefined, contextValue: item.context,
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
