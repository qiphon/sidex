import { Component, DOM, $ } from '../base.js';
import { commentLocation } from '../../inline/codeCommentContext.js';
import { CommentDraft, SidexCodeComments } from '../../inline/codeComments.js';
import { isMacintosh } from '../../../../../../base/common/platform.js';

export class CodeCommentTray extends Component {
	private readonly count = $('span');
	private readonly send = $<HTMLButtonElement>('button.sc-code-comments-send.sc-code-comment-primary');
	private readonly list = $('div.sc-code-comments-list');
	private readonly error = $('div');
	private editing?: { draft: CommentDraft; text: string };
	private busy = false;

	constructor(private readonly comments: SidexCodeComments, submit: () => void) {
		super('div', 'sc-code-comments');
		const header = this.append('div', 'sc-code-comments-header');
		header.append($('span.codicon.codicon-comment-discussion'), this.count, this.send);
		this.send.type = 'button';
		this.send.textContent = 'Send all';
		this.send.title = 'Send all comments with your message';
		this.on(this.send, 'click', submit);
		this.element.append(this.list, this.error);
		this._register(comments.onDidChange(() => this.render()));
		this.render();
	}

	setBusy(value: boolean): void {
		this.busy = value;
		this.send.disabled = value || !!this.editing;
	}

	showError(text: string): void {
		this.error.textContent = text;
		if (text) { this.error.setAttribute('role', 'alert'); }
		else { this.error.removeAttribute('role'); }
	}

	canSend(): boolean {
		if (this.editing) {
			this.showError('Save or cancel the comment you are editing first.');
			this.list.querySelector('textarea')?.focus();
			return false;
		}
		return !this.busy;
	}

	private render(): void {
		this.element.hidden = !this.comments.size;
		this.count.textContent = 'Code comments (' + this.comments.size + ')';
		const drafts = this.comments.drafts;
		if (this.editing && !drafts.includes(this.editing.draft)) { this.editing = undefined; }
		this.setBusy(this.busy);
		this.showError('');
		const scroll = this.list.scrollTop;
		const active = this.list.querySelector('textarea');
		const focused = active && active.ownerDocument.activeElement === active;
		this.list.replaceChildren(...drafts.map(draft => this.row(draft)));
		this.list.scrollTop = scroll;
		if (focused && this.editing) {
			const input = this.list.querySelector('textarea');
			input?.focus();
			input?.setSelectionRange(active.selectionStart, active.selectionEnd);
		}
	}

	private row(draft: CommentDraft): HTMLElement {
		const row = $('div.sc-code-comment-row');
		const bar = DOM.append(row, $('div.sc-code-comment-actions'));
		const location = DOM.append(bar, $<HTMLButtonElement>('button.sc-code-comment-location'));
		location.textContent = commentLocation(draft);
		location.title = 'Go to ' + location.textContent;
		location.onclick = () => this.comments.reveal(draft).catch(() => this.showError('Unable to open this file.'));
		if (draft.stale) {
			const warning = DOM.append(bar, $('span.codicon.codicon-warning'));
			warning.title = 'Code changed. The original excerpt will be sent.';
			warning.setAttribute('aria-label', warning.title);
		}
		const edit = this.editing;
		if (edit?.draft === draft) {
			const input = DOM.append(row, $<HTMLTextAreaElement>('textarea'));
			input.value = edit.text;
			input.maxLength = 4000;
			input.setAttribute('aria-label', 'Edit comment');
			const actions = DOM.append(row, $('div.sc-code-comment-actions'));
			const cancel = DOM.append(actions, $<HTMLButtonElement>('button'));
			cancel.textContent = 'Cancel';
			cancel.onclick = () => { this.editing = undefined; this.render(); };
			const save = DOM.append(actions, $<HTMLButtonElement>('button.sc-code-comment-primary'));
			save.textContent = 'Save';
			save.title = isMacintosh ? '⌘Enter' : 'Ctrl+Enter';
			save.onclick = () => {
				this.editing = undefined;
				this.comments.edit(draft, input.value);
			};
			input.oninput = () => { edit.text = input.value; save.disabled = !edit.text.trim(); };
			save.disabled = !edit.text.trim();
			input.onkeydown = e => {
				e.stopPropagation();
				if (e.isComposing) { return; }
				if (e.key === 'Escape') { e.preventDefault(); cancel.click(); }
				if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save.click(); }
			};
		} else {
			const pencil = DOM.append(bar, $<HTMLButtonElement>('button.codicon.codicon-edit'));
			pencil.setAttribute('aria-label', 'Edit comment');
			pencil.title = 'Edit comment';
			pencil.disabled = !!this.editing;
			pencil.onclick = () => {
				this.editing = { draft, text: draft.body };
				this.render();
				this.list.querySelector('textarea')?.focus();
			};
			const remove = DOM.append(bar, $<HTMLButtonElement>('button.codicon.codicon-close'));
			remove.setAttribute('aria-label', 'Remove comment');
			remove.title = 'Remove comment';
			remove.onclick = () => this.comments.remove(draft);
			const details = DOM.append(row, $('details'));
			const summary = DOM.append(details, $('summary'));
			summary.textContent = draft.body;
			summary.title = 'Show code excerpt';
			DOM.append(details, $('pre')).textContent = draft.code;
		}
		return row;
	}
}
