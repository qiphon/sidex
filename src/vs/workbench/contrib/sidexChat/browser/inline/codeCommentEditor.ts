import './codeComments.css';
import * as DOM from '../../../../../base/browser/dom.js';
import { Disposable, DisposableStore, MutableDisposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import { KeyCode, KeyMod } from '../../../../../base/common/keyCodes.js';
import { isMacintosh } from '../../../../../base/common/platform.js';
import { ICodeEditor, IOverlayWidget, MouseTargetType } from '../../../../../editor/browser/editorBrowser.js';
import { EditorAction2, EditorContributionInstantiation, registerEditorContribution } from '../../../../../editor/browser/editorExtensions.js';
import { ICodeEditorService } from '../../../../../editor/browser/services/codeEditorService.js';
import { EditorOption } from '../../../../../editor/common/config/editorOptions.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { EditorContextKeys } from '../../../../../editor/common/editorContextKeys.js';
import { localize2 } from '../../../../../nls.js';
import { MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../../platform/keybinding/common/keybindingsRegistry.js';
import { CodeCommentForm, maxExcerpt } from './codeCommentForm.js';
import { commentRange } from './codeCommentContext.js';
import { ISidexCodeComments, SidexCodeComments } from './codeComments.js';

const supported = /^(file|untitled|git|git-original|git-graph|vscode-remote)$/;

class CodeCommentEditor extends Disposable {
	static readonly ID = 'sidex.codeCommentEditor';
	private readonly composer = this._register(new MutableDisposable<DisposableStore>());
	private readonly add: HTMLButtonElement;
	private line = 0;

	constructor(
		private readonly editor: ICodeEditor,
		@ISidexCodeComments private readonly comments: SidexCodeComments,
		@ICodeEditorService private readonly editors: ICodeEditorService,
	) {
		super();
		this.add = DOM.$<HTMLButtonElement>('button.sc-code-comment-add.codicon.codicon-add');
		this.add.type = 'button';
		this.add.hidden = true;
		this.add.title = 'Add AI comment (' + (isMacintosh ? '⌘⌥M' : 'Ctrl+Alt+M') + ')';
		this.add.setAttribute('aria-label', 'Add AI comment');
		if (editor.isSimpleWidget) { return; }
		const widget: IOverlayWidget = {
			getId: () => CodeCommentEditor.ID,
			getDomNode: () => this.add,
			getPosition: () => null
		};
		editor.addOverlayWidget(widget);
		this._register(toDisposable(() => editor.removeOverlayWidget(widget)));
		this._register(DOM.addDisposableListener(this.add, 'mousedown', e => { e.preventDefault(); e.stopPropagation(); }));
		this._register(DOM.addDisposableListener(this.add, 'click', () => this.open(this.line)));
		this._register(editor.onMouseMove(({ target, event }) => {
			if (target.element === this.add || this.add.contains(target.element)) { return; }
			const line = target.position?.lineNumber;
			if (!line || event.buttons !== 0 || this.composer.value || !supported.test(editor.getModel()?.uri.scheme ?? '')
				|| ![MouseTargetType.GUTTER_LINE_NUMBERS, MouseTargetType.GUTTER_LINE_DECORATIONS,
					MouseTargetType.CONTENT_TEXT, MouseTargetType.CONTENT_EMPTY].includes(target.type)) {
				this.hide();
				return;
			}
			if (line === this.line) { return; }
			const layout = editor.getLayoutInfo();
			const height = editor.getOption(EditorOption.lineHeight);
			const size = Math.min(18, height);
			if (layout.contentLeft < size) { return; }
			this.line = line;
			this.add.style.width = this.add.style.height = size + 'px';
			this.add.style.top = (editor.getTopForLineNumber(line) - editor.getScrollTop() + (height - size) / 2) + 'px';
			this.add.style.left = Math.max(0, layout.lineNumbersLeft - size) + 'px';
			this.add.hidden = false;
		}));
		this._register(editor.onMouseLeave(() => this.hide()));
		this._register(editor.onDidScrollChange(() => this.hide()));
		this._register(editor.onDidLayoutChange(() => this.hide()));
		this._register(editor.onDidChangeModel(() => {
			this.hide();
			this.composer.clear();
		}));
	}

	private hide(): void {
		this.add.hidden = true;
		this.line = 0;
	}

	open(line = this.editor.getSelection()?.startLineNumber): void {
		const model = this.editor.getModel();
		if (!model || !line || !supported.test(model.uri.scheme) || this.editor.isSimpleWidget) { return; }
		const range = Range.lift(commentRange(this.editor.getSelection(), line, n => model.getLineMaxColumn(n)));
		const diff = this.editors.listDiffEditors().find(d => d.getOriginalEditor() === this.editor || d.getModifiedEditor() === this.editor);
		const side = diff ? (diff.getOriginalEditor() === this.editor ? 'original' : 'modified') : undefined;
		this.hide();
		const store = new DisposableStore();
		this.composer.value = store;
		const zone = DOM.$('div.sc-code-comment-zone');
		const tooLarge = model.getValueLengthInRange(range) > maxExcerpt;
		const code = tooLarge ? '' : model.getValueInRange(range);
		const label = 'Line ' + range.startLineNumber + (range.endLineNumber !== range.startLineNumber ? '–' + range.endLineNumber : '');
		const composer = store.add(new CodeCommentForm(label, tooLarge, body => {
			if (model === this.editor.getModel()) { this.comments.add({ uri: model.uri, side, code, range }, body); }
		}, () => {
			this.composer.clear();
			this.editor.focus();
		}));
		const form = composer.element;
		zone.append(form);
		const resize = () => {
			form.style.width = Math.min(500, this.editor.getLayoutInfo().contentWidth - 12) + 'px';
			form.style.marginLeft = this.editor.getScrollLeft() + 'px';
		};
		resize();
		store.add(this.editor.onDidLayoutChange(resize));
		store.add(this.editor.onDidScrollChange(resize));
		const height = 116;
		this.editor.changeViewZones(accessor => {
			const id = accessor.addZone({ afterLineNumber: range.endLineNumber, heightInPx: height, domNode: zone, suppressMouseDown: true });
			store.add(toDisposable(() => {
				if (this.editor.getModel() === model) { this.editor.changeViewZones(a => a.removeZone(id)); }
			}));
		});
		const bottom = this.editor.getBottomForLineNumber(range.endLineNumber);
		const viewport = this.editor.getLayoutInfo().height;
		if (bottom + height > this.editor.getScrollTop() + viewport) {
			this.editor.setScrollTop(bottom + height - viewport);
		} else if (bottom <= this.editor.getScrollTop()) {
			this.editor.setScrollTop(this.editor.getTopForLineNumber(range.endLineNumber));
		}
		// A new view zone starts hidden until Monaco's first render.
		this.editor.render();
		composer.focus();
	}
}

registerEditorContribution(CodeCommentEditor.ID, CodeCommentEditor, EditorContributionInstantiation.BeforeFirstInteraction);
registerAction2(class extends EditorAction2 {
	constructor() {
		super({
			id: 'sidex.addCodeComment',
			title: localize2('sidex.addCodeComment', 'SideX: Add AI Comment'),
			f1: true,
			menu: { id: MenuId.EditorContext, group: '1_modification', order: 1, when: ContextKeyExpr.regex('resourceScheme', supported) },
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyCode.KeyM,
				when: EditorContextKeys.editorTextFocus,
				weight: KeybindingWeight.EditorContrib
			}
		});
	}
	runEditorCommand(_accessor: ServicesAccessor, editor: ICodeEditor): void {
		editor.getContribution<CodeCommentEditor>(CodeCommentEditor.ID)?.open();
	}
});
