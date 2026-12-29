import * as DOM from '../../../../../base/browser/dom.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../../base/common/platform.js';

export const maxExcerpt = 16000;

export class CodeCommentForm extends Disposable {
	readonly element = DOM.$<HTMLFormElement>('form.sc-code-comment-editor');
	private readonly input: HTMLTextAreaElement;

	constructor(caption: string, tooLarge: boolean, add: (body: string) => void, close: () => void) {
		super();
		const form = this.element;
		const text = this.input = DOM.append(form, DOM.$<HTMLTextAreaElement>('textarea'));
		text.placeholder = 'Leave a comment for SideX…';
		text.setAttribute('aria-label', 'AI code comment');
		text.maxLength = 4000;
		const footer = DOM.append(form, DOM.$('div.sc-code-comment-actions'));
		const label = DOM.append(footer, DOM.$('span'));
		label.textContent = caption;
		const cancel = DOM.append(footer, DOM.$<HTMLButtonElement>('button'));
		cancel.type = 'button';
		cancel.textContent = 'Cancel';
		const save = DOM.append(footer, DOM.$<HTMLButtonElement>('button.sc-code-comment-primary'));
		save.type = 'submit';
		save.textContent = 'Add comment';
		save.title = isMacintosh ? '⌘Enter' : 'Ctrl+Enter';
		save.disabled = true;
		if (tooLarge) {
			text.placeholder = 'Select a shorter excerpt (up to 16,000 characters).';
			text.readOnly = true;
		}
		const submit = () => {
			if (!save.disabled) {
				add(text.value);
				close();
			}
		};
		this._register(DOM.addDisposableListener(cancel, 'click', close));
		this._register(DOM.addDisposableListener(form, 'submit', e => { e.preventDefault(); submit(); }));
		this._register(DOM.addDisposableListener(form, 'mousedown', e => e.stopPropagation()));
		this._register(DOM.addDisposableListener(text, 'input', () => { save.disabled = tooLarge || !text.value.trim(); }));
		this._register(DOM.addDisposableListener(form, 'keydown', e => {
			e.stopPropagation();
			if (e.isComposing) { return; }
			if (e.key === 'Escape') { e.preventDefault(); close(); }
			if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
		}));
	}

	focus(): void { this.input.focus({ preventScroll: true }); }

	override dispose(): void {
		this.element.remove();
		super.dispose();
	}
}
