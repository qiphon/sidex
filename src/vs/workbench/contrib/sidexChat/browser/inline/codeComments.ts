import { Emitter } from '../../../../../base/common/event.js';
import { MarkdownString } from '../../../../../base/common/htmlContent.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../../base/common/lifecycle.js';
import { isAbsolute } from '../../../../../base/common/path.js';
import { relativePath } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { ICodeEditorService } from '../../../../../editor/browser/services/codeEditorService.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { IModelDecorationOptions, ITextModel, TrackedRangeStickiness } from '../../../../../editor/common/model.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { InstantiationType, registerSingleton } from '../../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { IWorkspaceContextService } from '../../../../../platform/workspace/common/workspace.js';
import { getWorkbenchContribution } from '../../../../common/contributions.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchLayoutService, Parts } from '../../../../services/layout/browser/layoutService.js';
import { CodeComment, DiffComment, formatCodeComments } from './codeCommentContext.js';

export const SIDEX_FLOATING_CHAT_ID = 'sidex.floatingChat';
export const ISidexCodeComments = createDecorator<SidexCodeComments>('sidexCodeComments');

export interface CommentTarget {
	readonly uri: URI;
	readonly preview?: boolean;
	readonly excerpt?: boolean;
	readonly side?: CodeComment['side'];
	readonly range: Range;
	readonly code: string;
}

/** Keep the original excerpt even if the model is edited, closed or reopened. */
export class CommentDraft extends Disposable implements CodeComment {
	private readonly tracking = this._register(new DisposableStore());
	private refreshMarker?: () => void;
	range: Range;
	stale = false;
	get start(): number { return this.range.startLineNumber; }
	get end(): number { return this.range.endLineNumber; }
	get excerpt(): boolean | undefined { return this.target.excerpt; }
	get code(): string { return this.target.code; }
	get side(): CodeComment['side'] { return this.target.side; }

	constructor(readonly target: CommentTarget, readonly path: string, public body: string,
		models: IModelService, private readonly changed: () => void) {
		super();
		this.range = target.range;
		// A historical diff may only contain a replacement fragment. It must
		// never mark an unrelated line of the current working tree.
		if (target.preview) { return; }
		const bind = (model: ITextModel) => {
			if (model.uri.toString() !== target.uri.toString()) { return; }
			const [marker] = model.deltaDecorations([], [{
				range: model.validateRange(this.range),
				options: this.markerOptions()
			}]);
			this.refreshMarker = () => model.changeDecorations(accessor => accessor.changeDecorationOptions(marker, this.markerOptions()));
			const update = () => {
				const range = model.getDecorationRange(marker);
				if (!range) { return; }
				const stale = model.getValueLengthInRange(range) !== this.code.length || model.getValueInRange(range) !== this.code;
				if (!this.range.equalsRange(range) || stale !== this.stale) {
					this.range = range;
					this.stale = stale;
					this.changed();
				}
			};
			this.tracking.add(model.onDidChangeContent(update));
			this.tracking.add(model.onWillDispose(() => this.tracking.clear()));
			this.tracking.add(toDisposable(() => {
				this.refreshMarker = undefined;
				if (!model.isDisposed()) { model.deltaDecorations([marker], []); }
			}));
			update();
		};
		const model = models.getModel(target.uri);
		if (model) { bind(model); }
		this._register(models.onModelAdded(bind));
	}

	edit(body: string): void {
		this.body = body;
		this.refreshMarker?.();
		this.changed();
	}

	private markerOptions(): IModelDecorationOptions {
		return {
			description: 'sidex-code-comment',
			isWholeLine: true,
			className: 'sc-comment-highlight',
			linesDecorationsClassName: 'sc-comment-marker',
			linesDecorationsTooltip: 'Pending AI comment',
			hoverMessage: new MarkdownString('**Pending AI comment**\n\n').appendText(this.body),
			stickiness: TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges
		};
	}
}

// Window-local drafts live independently of the editor tabs and the chat pane.
// No file writes or model requests occur until the user chooses to send.
export class SidexCodeComments extends Disposable {
	declare readonly _serviceBrand: undefined;
	private readonly changes = this._register(new Emitter<void>());
	readonly onDidChange = this.changes.event;
	private readonly items = new Set<CommentDraft>();
	get drafts(): readonly CommentDraft[] { return [...this.items]; }
	get size(): number { return this.items.size; }

	constructor(
		@IModelService private readonly models: IModelService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IWorkbenchLayoutService private readonly layout: IWorkbenchLayoutService,
		@IEditorService private readonly editors: IEditorService,
		@ICodeEditorService private readonly codeEditors: ICodeEditorService,
	) {
		super();
		this._register(toDisposable(() => this.clear()));
	}

	private path(uri: URI): string {
		const root = this.workspace.getWorkspaceFolder(uri);
		if (root) {
			const prefix = this.workspace.getWorkspace().folders.length > 1 ? root.name + '/' : '';
			return prefix + (relativePath(root.uri, uri) ?? uri.path);
		}
		if (uri.scheme === 'git-original' || uri.scheme === 'git-graph') {
			return uri.path.replace(/^\//, '');
		}
		return uri.fsPath || uri.path;
	}

	add(target: CommentTarget, body: string): void {
		if (!body.trim()) { return; }
		this.items.add(new CommentDraft(target, this.path(target.uri), body.trim(), this.models, () => this.changes.fire()));
		this.changes.fire();
		// An editor can accept comments before idle workbench contributions have mounted.
		getWorkbenchContribution(SIDEX_FLOATING_CHAT_ID);
		this.layout.setPartHidden(false, Parts.SIDEX_PART);
	}

	addDiff(comment: DiffComment): void {
		const root = this.workspace.getWorkspace().folders[0]?.uri;
		const uri = root && !isAbsolute(comment.path) ? URI.joinPath(root, comment.path) : URI.file(comment.path);
		const range = new Range(comment.line, 1, comment.line, comment.code.length + 1);
		this.add({ uri, range, code: comment.code, side: comment.side, preview: true, excerpt: comment.excerpt }, comment.body);
	}

	edit(draft: CommentDraft, body: string): void {
		if (!this.items.has(draft) || !body.trim()) { return; }
		draft.edit(body.trim());
	}

	remove(draft: CommentDraft): void {
		if (this.items.delete(draft)) {
			draft.dispose();
			this.changes.fire();
		}
	}

	clear(): void {
		for (const draft of this.items) { draft.dispose(); }
		this.items.clear();
		this.changes.fire();
	}

	async reveal(draft: CommentDraft): Promise<void> {
		const resource = draft.target.uri;
		if (draft.excerpt) {
			await this.editors.openEditor({ resource });
			return;
		}
		const visible = this.codeEditors.listCodeEditors().find(editor =>
			editor.getDomNode()?.isConnected && editor.getModel()?.uri.toString() === resource.toString());
		if (visible) {
			visible.setSelection(draft.range);
			visible.revealRangeInCenterIfOutsideViewport(draft.range);
			visible.focus();
		} else {
			await this.editors.openEditor({ resource, options: { selection: draft.range } });
		}
	}

	async send(submit: (context: string) => Promise<boolean>): Promise<boolean> {
		const batch = this.drafts.map(draft => ({ draft, body: draft.body }));
		if (!batch.length || !await submit(formatCodeComments(batch.map(item => item.draft)))) { return false; }
		// The user may have added or edited comments while the socket was preparing the turn.
		for (const { draft, body } of batch) {
			if (draft.body === body && this.items.delete(draft)) { draft.dispose(); }
		}
		this.changes.fire();
		return true;
	}
}

registerSingleton(ISidexCodeComments, SidexCodeComments, InstantiationType.Delayed);
