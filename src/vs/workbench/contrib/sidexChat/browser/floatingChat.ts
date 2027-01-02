/*---------------------------------------------------------------------------------------------
 *  SideX floating chat. The overlay owns presentation, never the running conversation.
 *--------------------------------------------------------------------------------------------*/

import './media/floatingChat.css';
import * as DOM from '../../../../base/browser/dom.js';
import { mainWindow } from '../../../../base/browser/window.js';
import { onUnexpectedError } from '../../../../base/common/errors.js';
import { Disposable, type IDisposable, MutableDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';
import { ILifecycleService } from '../../../services/lifecycle/common/lifecycle.js';
import { ISidexCodeComments, SIDEX_FLOATING_CHAT_ID, SidexCodeComments } from './inline/codeComments.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { mountParticipantChat, type ParticipantSession } from './participantChat.js';
import { ISidexChatService } from './sidexChatService.js';

interface Position {
	// Fractions of the available travel, so the panel stays anchored across zoom/resize.
	x: number;
	y: number;
}
interface Geometry {
	bubble: Position;
	panel?: Position;
	width: number;
	height: number;
	hidden: boolean;
}

interface TeamStatus {
	running: number;
	pending: number;
	failed: boolean;
	completed: boolean;
}

const clamp = (n: number, limit = 1) => Math.max(0, Math.min(n, limit));
const prompts = '.sc-permission-dialog:not(.sc-permission-exit), .sc-question-dialog:not(.sc-question-answered)';
const inset = 12;
const diameter = 44;

function readGeometry(key: string): Geometry {
	const defaults: Geometry = { bubble: { x: 1, y: 1 }, width: 480, height: 640, hidden: false };
	try {
		const value: Geometry = JSON.parse(mainWindow.localStorage.getItem(key) ?? 'null');
		const valid = (pos: Position) => Number.isFinite(pos?.x) && Number.isFinite(pos?.y);
		if (value && valid(value.bubble) && (!value.panel || valid(value.panel)) &&
			Number.isFinite(value.width) && Number.isFinite(value.height) && typeof value.hidden === 'boolean') {
			return value;
		}
	} catch { /* Storage may be disabled. */ }
	return defaults;
}

function button(parent: HTMLElement, className: string, title: string, icon: string): HTMLButtonElement {
	const node = DOM.append(parent, DOM.$<HTMLButtonElement>('button.' + className));
	node.type = 'button';
	node.title = title;
	node.setAttribute('aria-label', title);
	DOM.append(node, DOM.$('span.codicon.codicon-' + icon)).setAttribute('aria-hidden', 'true');
	return node;
}

export class FloatingChat extends Disposable implements IWorkbenchContribution {
	static readonly ID = SIDEX_FLOATING_CHAT_ID;

	private readonly bubble: HTMLButtonElement;
	private readonly badge: HTMLElement;
	private readonly participant = this._register(new MutableDisposable());
	private readonly panel: HTMLElement;
	private readonly editor: HTMLElement;
	private readonly title: HTMLElement;
	private readonly maximizeButton: HTMLButtonElement;
	private readonly key: string;
	private readonly geometry: Geometry;
	private maximized = false;
	private lastFocus?: HTMLElement;
	private team?: TeamStatus;
	private unread = false;
	private failed = false;
	private observing = false;
	private streaming = false;
	private chat!: ISidexChatService;
	private zen = false;
	private closeAllowed = false;
	private confirming = false;

	constructor(
		@IWorkbenchLayoutService private readonly layout: IWorkbenchLayoutService,
		@ILifecycleService lifecycle: ILifecycleService,
		@IWorkspaceContextService workspace: IWorkspaceContextService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@ISidexCodeComments private readonly comments: SidexCodeComments
	) {
		super();
		const parent = layout.mainContainer;
		this.editor = layout.getContainer(mainWindow, Parts.EDITOR_PART)!;
		this.key = 'sidex.chat.floating.' + workspace.getWorkspace().id;
		this.geometry = readGeometry(this.key);

		this.bubble = button(parent, 'sidex-chat-bubble', localize('sidexShow', 'Open SideX chat'), 'sparkle');
		this.bubble.setAttribute('aria-controls', 'sidex-chat-dialog');
		this.badge = DOM.append(this.bubble, DOM.$('span.sidex-chat-badge'));
		this.badge.setAttribute('aria-live', 'polite');
		this.panel = DOM.append(parent, DOM.$('section.sidex-chat-floating'));
		this.panel.id = 'sidex-chat-dialog';
		this.panel.setAttribute('role', 'dialog');
		this.panel.setAttribute('aria-label', localize('sidexChat', 'SideX chat'));

		const header = DOM.append(this.panel, DOM.$('div.sidex-chat-bar'));
		const grip = DOM.append(header, DOM.$('div.sidex-chat-grip'));
		DOM.append(grip, DOM.$('span.codicon.codicon-sparkle'));
		DOM.append(grip, DOM.$('strong')).textContent = 'SideX';
		const project = DOM.append(grip, DOM.$('span.sidex-chat-project'));
		this.title = DOM.append(grip, DOM.$('span.sidex-chat-title'));
		const updateProject = () => {
			const current = workspace.getWorkspace();
			project.textContent = current.folders.length === 1 ? current.folders[0].name : current.configuration?.path.split('/').pop() ?? '';
		};
		updateProject();
		this._register(workspace.onDidChangeWorkspaceFolders(updateProject));
		const extensions = button(header, 'sidex-chat-extensions', localize('sidexParticipant', 'Ask an extension participant'), 'extensions');
		this._register(DOM.addDisposableListener(extensions, 'click', () => {
			void this.instantiation.invokeFunction(a => a.get(ICommandService).executeCommand('sidex.chat.askParticipant')).catch(onUnexpectedError);
		}));
		this.maximizeButton = button(header, 'sidex-chat-maximize', '', 'screen-full');
		const minimize = button(header, 'sidex-chat-minimize', localize('sidexCollapse', 'Collapse chat (Esc)'), 'chrome-minimize');
		this.panel.appendChild(layout.getContainer(mainWindow, Parts.SIDEX_PART)!);

		this._register(DOM.addDisposableListener(minimize, 'click', () => this.toggle()));
		this._register(DOM.addDisposableListener(this.maximizeButton, 'click', () => this.maximize()));
		this._register(DOM.addDisposableListener(grip, 'dblclick', () => this.maximize()));
		this._register(DOM.addDisposableListener(this.bubble, 'click', () => this.toggle()));
		this._register(DOM.addDisposableListener(this.bubble, 'mousedown', e => e.preventDefault()));
		this._register(DOM.addDisposableListener(this.panel, 'keydown', (e: KeyboardEvent) => this.onEscape(e)));
		this._register(DOM.addDisposableListener(this.panel, 'click', () => queueMicrotask(() => this.updateBadge())));
		this._register(DOM.addDisposableListener(mainWindow, 'sidex-team-status', (e: CustomEvent<TeamStatus>) => {
			this.team = e.detail;
			this.unread = this.panel.hidden && this.team.completed;
			this.updateBadge();
		}));
		this._register(layout.onDidChangePartVisibility(({ partId }) => {
			if (partId === Parts.SIDEX_PART) {
				this.syncVisibility();
			}
		}));
		this._register(layout.onDidChangeZenMode(zen => {
			this.zen = zen;
			this.syncVisibility();
		}));
		this._register(lifecycle.onBeforeShutdown(event => {
			if (!this.closeAllowed && this.shouldConfirmClose()) {
				event.veto(true, 'veto.sidexChat');
			}
		}));
		this._register(layout.onDidLayoutMainContainer(() => this.position()));
		const observer = new ResizeObserver(() => this.position());
		observer.observe(this.editor);
		this._register(toDisposable(() => {
			observer.disconnect();
			this.panel.remove();
			this.bubble.remove();
		}));

		this.makeDraggable(this.bubble, 'bubble');
		this.makeDraggable(grip, 'panel');
		for (const edge of ['n', 'e', 's', 'w', 'nw', 'ne', 'sw', 'se']) {
			const handle = DOM.append(this.panel, DOM.$('div.sidex-chat-resize.sidex-chat-resize-' + edge));
			this.makeDraggable(handle, edge);
		}
		this.syncVisibility();
	}

	private watchConversation(): void {
		// Avoid instantiating chat and model services on cold start.
		if (this.observing) { return; }
		this.chat = this.instantiation.invokeFunction(accessor => accessor.get(ISidexChatService));
		this.streaming = this.chat.isStreaming;
		this.observing = true;
		const updateTitle = () => {
			// Never copy hidden context, attachment paths or comment excerpts into the header.
			const first = this.chat.messages.find(message => message.role === 'user');
			const text = first?.content?.slice(0, 100).trim().split(/\r?\n/, 1)[0];
			const label = !text ? localize('sidexNewChat', 'New chat') :
				/^(?:<|!\[|Attached file:|\*\*Code comments|```)/i.test(text) ? localize('sidexConversation', 'Conversation') :
					text.length > 50 ? text.slice(0, 50) + '…' : text;
			if (this.title.textContent !== label) { this.title.textContent = label; }
		};
		this._register(this.chat.onDidChangeMessages(updateTitle));
		updateTitle();
		if ('__TAURI_INTERNALS__' in mainWindow && '__TAURI_EVENT_PLUGIN_INTERNALS__' in mainWindow) {
			void this.guardWindowClose().catch(onUnexpectedError);
		}
		this._register(this.comments.onDidChange(() => this.updateBadge()));
		this._register(this.chat.onDidChangeStreaming(active => {
			this.streaming = active;
			if (active) {
				this.failed = this.unread = false;
				if (!this.team?.running && !this.team?.pending) { this.team = undefined; }
			}
			this.updateBadge();
		}));
		this._register(this.chat.onDidReceiveChunk(chunk => {
			switch (chunk.type) {
				case 'error':
					this.failed = this.panel.hidden;
					break;
				case 'done':
					this.unread = this.panel.hidden;
					break;
				case 'ask_question':
				case 'permission_request':
					// The pane creates the prompt during the same event.
					queueMicrotask(() => this.updateBadge());
					return;
				default:
					return;
			}
			this.updateBadge();
		}));
	}

	private shouldConfirmClose(): boolean {
		return this.observing && ((this.chat.isStreaming && !(this.chat.teams.hosted && this.chat.teams.state?.busy)) ||
			this.comments.size > 0 || (!this.chat.teams.hosted && (!!this.team?.running || !!this.team?.pending)) || !!this.panel.querySelector(prompts + ', .sc-attachment-pills > *') ||
			!!this.panel.querySelector<HTMLTextAreaElement>('.sc-textarea')?.value.trim());
	}

	private async guardWindowClose(): Promise<void> {
		// Native window close can bypass the browser's beforeunload confirmation.
		const { getCurrentWindow } = await import('@tauri-apps/api/window');
		const current = getCurrentWindow();
		const unlisten = await current.onCloseRequested(async event => {
			event.preventDefault();
			if (this.confirming) { return; }
			this.confirming = true;
			try {
				if (this.shouldConfirmClose()) {
					const { confirm } = await import('@tauri-apps/plugin-dialog');
					if (!await confirm(localize('sidexConfirmClose', 'Unsent drafts will be lost and single-agent replies will stop. Background teams will continue. Close this window?'), {
						title: 'SideX', kind: 'warning',
						okLabel: localize('sidexClose', 'Close Window'),
						cancelLabel: localize('sidexCancelClose', 'Keep Window Open')
					})) { return; }
					if (!this.chat.teams.hosted || !this.chat.teams.state?.busy) { this.chat.stopStreaming(); }
					this.chat.teams.clear();
				}
				// Request a normal close, preserving other shutdown handlers and avoiding force-destroy.
				await unlisten();
				this.closeAllowed = true;
				await current.close();
			} catch (error) {
				if (this.closeAllowed) {
					this.closeAllowed = false;
					void this.guardWindowClose().catch(onUnexpectedError);
				}
				onUnexpectedError(error);
			} finally {
				this.confirming = false;
			}
		});
		this._register(toDisposable(() => {
			if (!this.closeAllowed) { unlisten(); }
		}));
	}

	private updateBadge(): void {
		const running = this.team?.running || Number(this.streaming);
		const pending = (this.team?.pending ?? 0) + this.panel.querySelectorAll(prompts).length;
		const drafts = this.observing ? this.comments.size : 0;
		const failed = this.failed || this.team?.failed;
		const state = pending ? 'pending' : failed ? 'failed' : running ? 'running' : this.unread ? 'unread' : drafts ? 'drafts' : 'idle';
		this.bubble.dataset.state = state;
		this.badge.textContent = pending ? String(pending) : failed ? '!' : running ? String(running) : this.unread ? '✓' : drafts ? String(drafts) : '';
		this.bubble.title = [
			localize('sidexOpen', 'Open SideX chat'),
			pending && localize('sidexWaiting', 'Awaiting a response: {0}', pending),
			failed && localize('sidexFailed', 'Task interrupted or failed'),
			running && localize('sidexRunning', 'Running: {0}', running),
			this.unread && localize('sidexUnread', 'New result'),
			drafts && localize('sidexDrafts', 'Pending code comments: {0}', drafts)
		].filter(Boolean).join(' · ');
		this.bubble.setAttribute('aria-label', this.bubble.title);
	}

	showParticipant(session: ParticipantSession): IDisposable {
		if (this.panel.hidden) { this.toggle(); }
		this.participant.clear();
		const leave = () => {
			if (this.participant.value !== panel) { return; }
			this.participant.clear();
			this.panel.classList.remove('sc-show-participant');
			if (!this.panel.hidden) { this.layout.focusPart(Parts.SIDEX_PART); }
		};
		this.panel.classList.add('sc-show-participant');
		const panel = mountParticipantChat(this.panel, session, leave);
		this.participant.value = panel;
		return toDisposable(leave);
	}

	toggle(): void {
		if (this.panel.hidden) {
			this.setBubbleHidden(false);
			const active = mainWindow.document.activeElement;
			this.lastFocus = active instanceof HTMLElement && active !== this.bubble && active !== mainWindow.document.body ? active : undefined;
		}
		this.layout.setPartHidden(!this.panel.hidden, Parts.SIDEX_PART);
		if (!this.panel.hidden) {
			if (this.participant.value) {
				this.panel.querySelector<HTMLTextAreaElement>('.sc-participant textarea')?.focus();
				return;
			}
			const prompt = this.panel.querySelector<HTMLElement>('.sc-team-approval, ' + prompts);
			const background = this.team?.pending && this.panel.querySelector<HTMLButtonElement>('.sc-team-background:not([hidden])');
			if (prompt) {
				prompt.scrollIntoView({ block: 'nearest' });
				const deny = prompt.querySelector<HTMLElement>('.sc-permission-deny, .sc-team-deny');
				(deny ?? prompt.querySelector<HTMLElement>('button:not(:disabled)'))?.focus();
			} else if (background) {
				background.focus();
			} else {
				this.layout.focusPart(Parts.SIDEX_PART);
			}
		}
	}

	toggleBubble(): void {
		this.setBubbleHidden(!this.geometry.hidden);
		if (!this.panel.hidden && this.geometry.hidden) {
			this.toggle();
		}
		this.syncVisibility();
	}

	private setBubbleHidden(hidden: boolean): void {
		if (hidden !== this.geometry.hidden) {
			this.geometry.hidden = hidden;
			this.save();
		}
	}

	private syncVisibility(): void {
		const visible = this.layout.isVisible(Parts.SIDEX_PART);
		const restore = !visible && this.panel.contains(mainWindow.document.activeElement);
		this.bubble.hidden = visible || this.geometry.hidden || this.zen;
		this.bubble.setAttribute('aria-expanded', String(visible));
		this.panel.hidden = !visible;
		if (visible) {
			this.watchConversation();
			this.unread = this.failed = false;
		}
		this.position();
		this.updateBadge();
		if (restore) {
			if (this.lastFocus?.isConnected && this.lastFocus.getClientRects().length) {
				this.lastFocus.focus();
			} else {
				this.layout.focusPart(Parts.EDITOR_PART, mainWindow);
			}
		}
	}

	private onEscape(e: KeyboardEvent): void {
		if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) { return; }
		e.preventDefault();
		e.stopPropagation();
		// Allow input completions and history to handle their own Escape first.
		if ((e.target as HTMLElement).matches('.sc-header-search-input')) { return; }
		const menu = this.panel.querySelector('.sc-mode-menu.visible, .sc-model-menu.visible, .sc-tray-menu.visible, .sc-context-popover.visible, .sc-menu-panel.visible, .sc-history-panel.visible');
		if (menu) {
			this.panel.querySelector<HTMLElement>('.sc-header')?.click();
			menu.classList.remove('visible');
			return;
		}
		const settings = this.panel.querySelector<HTMLButtonElement>('.sc-team-configure[aria-expanded="true"]');
		if (settings) {
			settings.click();
			settings.focus();
			return;
		}
		this.toggle();
	}

	private maximize(): void {
		this.maximized = !this.maximized;
		this.position();
	}

	private save(): void {
		try {
			mainWindow.localStorage.setItem(this.key, JSON.stringify(this.geometry));
		} catch { /* Geometry remains available in memory. */ }
	}

	private bounds() {
		const container = this.layout.mainContainer.getBoundingClientRect();
		const editor = this.editor.getBoundingClientRect();
		// With the editor hidden (e.g. maximized terminal), the command remains reachable.
		const area = editor.width && editor.height ? editor : container;
		return {
			left: area.left - container.left + inset,
			top: area.top - container.top + inset,
			width: Math.max(0, area.width - inset * 2),
			height: Math.max(0, area.height - inset * 2)
		};
	}

	private position(): void {
		if (this.panel.hidden && this.bubble.hidden) { return; }
		const area = this.bounds();
		const place = (el: HTMLElement, pos: Position, width: number, height: number) => {
			DOM.position(el,
				Math.round(area.top + clamp(pos.y) * Math.max(0, area.height - height)),
				undefined, undefined,
				Math.round(area.left + clamp(pos.x) * Math.max(0, area.width - width)));
		};
		if (!this.bubble.hidden) {
			place(this.bubble, this.geometry.bubble, diameter, diameter);
			return;
		}

		const width = Math.min(area.width, this.maximized ? area.width : Math.max(320, this.geometry.width));
		const height = Math.min(area.height, this.maximized ? area.height : Math.max(260, this.geometry.height));
		place(this.panel, this.geometry.panel ?? this.geometry.bubble, width, height);
		DOM.size(this.panel, width, height);
		this.maximizeButton.title = this.maximized ? localize('sidexRestore', 'Restore size') : localize('sidexMaximize', 'Maximize chat');
		this.maximizeButton.setAttribute('aria-label', this.maximizeButton.title);
		this.maximizeButton.firstElementChild!.className = 'codicon codicon-screen-' + (this.maximized ? 'normal' : 'full');
		this.panel.classList.toggle('maximized', this.maximized);
		const part = this.layout.getContainer(mainWindow, Parts.SIDEX_PART)!;
		this.layout.setSize(Parts.SIDEX_PART, { width: part.clientWidth, height: part.clientHeight });
	}

	private makeDraggable(handle: HTMLElement, kind: string): void {
		let move: ((x: number, y: number) => void) | undefined;
		let dragged = false;
		const bubble = kind === 'bubble';
		this._register(DOM.addDisposableListener(handle, 'pointerdown', (e: PointerEvent) => {
			if (!e.isPrimary || e.button !== 0 || (!bubble && this.maximized)) { return; }
			dragged = false;
			const area = this.bounds();
			const rect = (bubble ? this.bubble : this.panel).getBoundingClientRect();
			const container = this.layout.mainContainer.getBoundingClientRect();
			const left = rect.left - container.left - area.left;
			const top = rect.top - container.top - area.top;
			const right = left + rect.width;
			const bottom = top + rect.height;
			handle.setPointerCapture(e.pointerId);
			move = (x, y) => {
				const dx = x - e.clientX, dy = y - e.clientY;
				if (!dragged && Math.hypot(dx, dy) < 4) { return; }
				dragged = true;
				let a = left, b = top, w = rect.width, h = rect.height;
				if (bubble || kind === 'panel') {
					a += dx;
					b += dy;
				} else {
					if (kind.includes('w')) { a = clamp(a + dx, right - 320); w = right - a; }
					if (kind.includes('n')) { b = clamp(b + dy, bottom - 260); h = bottom - b; }
					if (kind.includes('e')) { w = Math.min(area.width - left, Math.max(320, w + dx)); }
					if (kind.includes('s')) { h = Math.min(area.height - top, Math.max(260, h + dy)); }
					this.geometry.width = w;
					this.geometry.height = h;
				}
				this.geometry[bubble ? 'bubble' : 'panel'] = {
					x: clamp(a / Math.max(1, area.width - w)),
					y: clamp(b / Math.max(1, area.height - h))
				};
				this.position();
			};
		}));
		this._register(DOM.addDisposableListener(handle, 'pointermove', (e: PointerEvent) => {
			if (handle.hasPointerCapture(e.pointerId)) { move?.(e.clientX, e.clientY); }
		}));
		this._register(DOM.addDisposableListener(handle, 'lostpointercapture', () => {
			move = undefined;
			if (dragged) {
				if (bubble) {
					this.geometry.bubble.x = Math.round(this.geometry.bubble.x);
					this.position();
				}
				this.save();
			}
		}));
		this._register(DOM.addDisposableListener(handle, 'click', (e: MouseEvent) => {
			if (dragged && e.detail) {
				e.stopImmediatePropagation();
				dragged = false;
			}
		}, true));
	}
}
