/*---------------------------------------------------------------------------------------------
 * SideX extension participants. Keep these turns out of normal model prompts and chat history.
 *--------------------------------------------------------------------------------------------*/

import { renderMarkdown } from '../../../../base/browser/markdownRenderer.js';
import { DisposableStore, type IDisposable, toDisposable } from '../../../../base/common/lifecycle.js';
import { URI } from '../../../../base/common/uri.js';
import type { ITextEditorSelection } from '../../../../platform/editor/common/editor.js';

interface FileNode {
	name: string;
	children?: FileNode[];
}

type ResponsePart =
	| { kind: 'markdown'; value: string }
	| { kind: 'anchor' | 'reference'; uri: string; title?: string; icon?: string; selection?: ITextEditorSelection }
	| { kind: 'tree'; baseUri: string; items: FileNode[] }
	| { kind: 'button'; title: string; handle: number };

interface Followup {
	prompt: string;
	command?: string;
	participant?: string;
	label?: string;
}

export interface ParticipantReply {
	parts: ResponsePart[];
	error?: string;
	followups: Followup[];
}

export interface ParticipantSession {
	readonly name: string;
	readonly model: string;
	readonly owner?: string;
	ask(text: string, progress: (message: string) => void, followup?: Followup): Promise<ParticipantReply>;
	open(uri: URI, selection?: ITextEditorSelection): Promise<unknown>;
	action(handle: number): Promise<unknown>;
	feedback(helpful: boolean): Promise<unknown>;
	cancel(): void;
	close(): void;
}

export function mountParticipantChat(parent: HTMLElement, session: ParticipantSession, leave: () => void): IDisposable {
	const store = new DisposableStore();
	const document = parent.ownerDocument;
	function add<T extends keyof HTMLElementTagNameMap>(root: HTMLElement, tag: T, text?: string, className?: string): HTMLElementTagNameMap[T] {
		const el = document.createElement(tag);
		if (text) { el.textContent = text; }
		if (className) { el.className = className; }
		return root.appendChild(el);
	}

	const body = add(parent, 'section', undefined, 'sc-participant');
	const header = add(body, 'div', undefined, 'sc-participant-head');
	const title = add(header, 'strong', session.name);
	title.title = session.owner ?? session.name;
	add(header, 'span', session.model);
	const back = add(header, 'button', '返回主对话');
	back.type = 'button';
	back.onclick = leave;
	const log = add(body, 'div', undefined, 'sc-participant-log');
	log.setAttribute('role', 'log');
	add(log, 'p', '消息仅发送给所选扩展 ' + (session.owner || session.name) + '。输入 #file 可附上当前文件路径，#tool:名称 可指定工具。', 'sc-participant-hint');
	const status = add(body, 'div', undefined, 'sc-participant-status');
	status.setAttribute('role', 'status');
	const form = add(body, 'form');
	const input = add(form, 'textarea');
	input.placeholder = '提问或输入 /命令 问题';
	input.setAttribute('aria-label', '向扩展提问');
	input.rows = 2;
	const submit = add(form, 'button', '发送');
	submit.type = 'submit';
	let pending = false;
	let generation = 0;
	let controls: HTMLButtonElement[] = [];
	const fail = (error: unknown) => {
		if (!store.isDisposed) { status.textContent = error instanceof Error ? error.message : String(error); }
	};
	function button(root: HTMLElement, label: string, run: () => Promise<unknown>, className?: string) {
		const el = add(root, 'button', label, className);
		el.type = 'button';
		el.onclick = () => { void run().catch(fail); };
		return el;
	}
	async function open(href: string, selection?: ITextEditorSelection) {
		const uri = URI.parse(href, true);
		if (uri.scheme === 'file' && !uri.authority || (uri.scheme === 'http' || uri.scheme === 'https') && uri.authority && !uri.authority.includes('@')) {
			return session.open(uri, selection);
		}
		return Promise.resolve();
	}
	function tree(root: HTMLElement, items: FileNode[], base: URI) {
		const list = add(root, 'ul');
		for (const item of items) {
			if (!item.name || /[/\\\x00-\x1f]/.test(item.name) || item.name === '.' || item.name === '..') { continue; }
			const entry = add(list, 'li');
			const child = URI.joinPath(base, item.name);
			if (item.children) {
				const folder = add(entry, 'details');
				folder.open = true;
				add(folder, 'summary', item.name);
				tree(folder, item.children, child);
			} else {
				button(entry, item.name, async () => open(child.toString()), 'sc-participant-link');
			}
		}
	}
	function render(root: HTMLElement, part: ResponsePart) {
		switch (part.kind) {
			case 'markdown': {
				// Do not inherit extension MarkdownString trust, HTML or remote media.
				const rendered = store.add(renderMarkdown({ value: part.value, isTrusted: false }, {
					actionHandler: href => { void open(href).catch(fail); },
					sanitizerConfig: { remoteImageIsAllowed: () => false }
				}));
				root.appendChild(rendered.element);
				break;
			}
			case 'tree':
				tree(root, part.items, URI.parse(part.baseUri, true));
				break;
			case 'button':
				controls.push(button(root, part.title, () => session.action(part.handle)));
				break;
			case 'anchor':
			case 'reference': {
				const el = button(root, part.title || part.uri, async () => open(part.uri, part.selection), 'sc-participant-link');
				el.title = part.uri;
				if (part.icon && /^[\w-]+$/.test(part.icon)) { add(el, 'span', undefined, 'codicon codicon-' + part.icon); }
				break;
			}
		}
	}
	function idle() {
		pending = false;
		input.disabled = false;
		submit.textContent = '发送';
		input.focus();
	}
	async function ask(text: string, followup?: Followup) {
		if (pending || !text.trim()) { return; }
		const request = ++generation;
		pending = true;
		input.disabled = true;
		submit.textContent = '停止';
		for (const el of controls) { el.disabled = true; }
		controls = [];
		status.textContent = '正在等待扩展回复…';
		add(log, 'p', text, 'sc-participant-question');
		log.scrollTop = log.scrollHeight;
		try {
			const result = await session.ask(text, message => {
				if (generation === request) { status.textContent = message; }
			}, followup);
			if (generation !== request) { return; }
			title.textContent = session.name;
			const answer = add(log, 'article');
			add(answer, 'strong', session.name);
			for (const part of result.parts) { render(answer, part); }
			if (result.error) { add(answer, 'p', result.error, 'sc-participant-error'); }
			const row = add(answer, 'div', undefined, 'sc-participant-actions');
			for (const follow of result.followups) {
				const label = (follow.participant && follow.participant !== session.name ? '@' + follow.participant + ' ' : '') + (follow.label || follow.prompt);
				controls.push(button(row, label, () => ask(follow.prompt, follow)));
			}
			for (const helpful of [true, false]) {
				controls.push(button(row, helpful ? '有帮助' : '没有帮助', async () => {
					await session.feedback(helpful);
					if (generation === request) { status.textContent = '已向扩展发送反馈'; }
				}));
			}
			log.scrollTop = log.scrollHeight;
			status.textContent = '';
		} catch (error) {
			if (request === generation) { fail(error); }
		} finally {
			if (request === generation) { idle(); }
		}
	}
	form.onsubmit = event => {
		event.preventDefault();
		if (pending) {
			generation++;
			session.cancel();
			status.textContent = '已取消';
			idle();
		} else {
			const text = input.value.trim();
			input.value = '';
			void ask(text);
		}
	};
	input.onkeydown = event => {
		if (event.key === 'Enter' && !event.isComposing && !event.shiftKey) {
			event.preventDefault();
			form.requestSubmit();
		}
	};
	input.focus();
	store.add(toDisposable(() => {
		generation++;
		session.close();
		body.remove();
	}));
	return store;
}
