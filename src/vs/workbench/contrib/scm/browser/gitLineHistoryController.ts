import { raceTimeout, RunOnceScheduler } from '../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { fromNow } from '../../../../base/common/date.js';
import { isCancellationError } from '../../../../base/common/errors.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { basename, isEqual, isEqualOrParent, relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { ICodeEditor, IEditorMouseEvent, isCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ILanguageService } from '../../../../editor/common/languages/language.js';
import { IModelDecoration } from '../../../../editor/common/model.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../editor/common/services/resolverService.js';
import { getHoverProviderResultsAsAsyncIterable } from '../../../../editor/contrib/hover/browser/getHover.js';
import { HoverStartSource } from '../../../../editor/contrib/hover/browser/hoverOperation.js';
import { HoverAnchor, HoverForeignElementAnchor, HoverParticipantRegistry } from '../../../../editor/contrib/hover/browser/hoverTypes.js';
import { MarkdownHover, MarkdownHoverParticipant } from '../../../../editor/contrib/hover/browser/markdownHoverParticipant.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { fileHistoryCommand, historyLinks, historyMarkdown, lineHistoryCommand, readLineBlame, RunGit } from './gitLineHistory.js';

const decoration = 'sidex-git-line-history';
const historyScheme = 'sidex-git-history';

interface LineAnnotation {
	range: Range;
	text: string;
	author: string;
	contents: () => Promise<ReturnType<typeof historyMarkdown>>;
}

// Monaco can report CSS ::after text as empty space or as the last code token.
// Anchor the hover to the decoration itself, independently of the text hit test.
const annotations = new WeakMap<ICodeEditor, LineAnnotation>();

class LineHistoryAnchor extends HoverForeignElementAnchor {
	constructor(owner: LineHistoryHover, readonly annotation: LineAnnotation, readonly extension: boolean, mouse: IEditorMouseEvent) {
		super(10, owner, annotation.range, mouse.event.posx, mouse.event.posy, false);
	}

	override equals(other: HoverAnchor): boolean {
		return other instanceof LineHistoryAnchor && this.annotation === other.annotation && this.extension === other.extension;
	}
}

class LineHistoryHover extends MarkdownHoverParticipant {
	suggestHoverAnchor(mouse: IEditorMouseEvent): HoverAnchor | null {
		const current = annotations.get(this._editor);
		const element = mouse.event.target;
		if (!current || element?.tagName !== 'SPAN' || element.hasChildNodes()) {
			return null;
		}
		const match = this._editor.getLineDecorations(current.range.startLineNumber)?.find(d =>
			d.range.equalsRange(current.range) && d.options.afterContentClassName?.split(' ').every(name => element.classList.contains(name)));
		if (match?.options.description === decoration) {
			return new LineHistoryAnchor(this, current, false, mouse);
		}
		if (match?.options.description === 'sidex-exthost' && !match.options.hoverMessage) {
			// Other extensions can also put diagnostics or hints at the end of this line.
			const text = getComputedStyle(element, '::after').content;
			if (text.includes(current.author) && text.includes('•')) {
				return new LineHistoryAnchor(this, current, true, mouse);
			}
		}
		return null;
	}

	override computeSync(): MarkdownHover[] {
		return [];
	}

	override async *computeAsync(anchor: HoverAnchor, _decorations: IModelDecoration[], _source: HoverStartSource, token: CancellationToken): AsyncIterable<MarkdownHover> {
		if (!(anchor instanceof LineHistoryAnchor) || annotations.get(this._editor) !== anchor.annotation) {
			return;
		}
		// Keep GitHD's interactive history links when available. A stalled provider
		// must not prevent the local Git result from reaching the hover widget.
		const provided = anchor.extension ? await this.extensionHistory(anchor, token) : undefined;
		if (token.isCancellationRequested || annotations.get(this._editor) !== anchor.annotation) {
			return;
		}
		const contents = provided?.files ? [provided.header, provided.files] : await anchor.annotation.contents();
		if (provided && !provided.files) {
			contents[0] = provided.header;
		}
		const uri = this._editor.getModel()?.uri;
		if (provided && uri && !provided.header.value.includes('command:githd.viewFileHistory') && !provided.header.value.includes('command:githd.viewLineHistory')) {
			contents.splice(1, 0, historyLinks(uri, anchor.range.startLineNumber));
		}
		if (!token.isCancellationRequested && annotations.get(this._editor) === anchor.annotation) {
			yield new MarkdownHover(this, anchor.range, contents, false, 0);
		}
	}

	private async extensionHistory(anchor: LineHistoryAnchor, token: CancellationToken) {
		const model = this._editor.getModel();
		if (!model) { return undefined; }
		const source = new CancellationTokenSource(token);
		const results = getHoverProviderResultsAsAsyncIterable(this._languageFeaturesService.hoverProvider, model, anchor.range.getEndPosition(), source.token);
		const findHistory = async () => {
			for await (const { hover } of results) {
				const header = hover.contents.find(part => part.value.includes('command:githd.openCommit'));
				if (header) {
					const files = hover.contents.find(part => part !== header && part.value.includes('Committed Files'));
					return { header, files };
				}
			}
			return undefined;
		};
		try {
			return await raceTimeout(findHistory(), 300);
		} finally {
			source.dispose(true);
		}
	}
}

HoverParticipantRegistry.register(LineHistoryHover);

export class GitLineHistoryController extends Disposable {
	private readonly session = this._register(new DisposableStore());

	constructor(
		private readonly root: URI,
		private readonly run: RunGit,
		@IEditorService private readonly editors: IEditorService,
		@ITextFileService private readonly textFiles: ITextFileService,
		@ILanguageFeaturesService private readonly languages: ILanguageFeaturesService,
		@IConfigurationService private readonly config: IConfigurationService,
		@ICodeEditorService codeEditors: ICodeEditorService,
		@ITextModelService resolver: ITextModelService,
		@IModelService models: IModelService,
		@ILanguageService languageService: ILanguageService
	) {
		super();
		this._register(codeEditors.registerDecorationType(decoration, decoration, {
			after: { fontStyle: 'italic', color: { id: 'editorCodeLens.foreground' } }
		}));
		this._register(resolver.registerTextModelContentProvider(historyScheme, {
			provideTextContent: async resource => {
				const source = resource.with({ scheme: 'file', query: null });
				const file = relativePath(this.root, source);
				if (!file || !isEqualOrParent(source, this.root) || !/^(file|[1-9]\d*)$/.test(resource.query)) {
					return null;
				}
				const args = ['log', '--no-color', '--no-ext-diff', '--no-textconv', '--format=medium', '--max-count=100'];
				if (resource.query === 'file') {
					args.push('--follow', '--stat', '--', `:(literal)${file}`);
				} else {
					args.push('-L', `${resource.query},${resource.query}:${file}`);
				}
				const output = await this.run(args);
				return output ? models.getModel(resource) ?? models.createModel(output, languageService.createById('diff'), resource) : null;
			}
		}));
		for (const id of [fileHistoryCommand, lineHistoryCommand]) {
			this._register(CommandsRegistry.registerCommand(id, async (accessor, uri: URI, line: number) => {
				if (!URI.isUri(uri) || !isEqualOrParent(uri, this.root) || !Number.isSafeInteger(line) || line < 1) { return; }
				const byLine = id === lineHistoryCommand;
				const gitHD = byLine ? 'githd.viewLineHistory' : 'githd.viewFileHistory';
				const editor = this.editors.activeTextEditorControl;
				// GitHD reads the line from the current selection. A stale hover must
				// still open the line it originally described.
				const sameLine = isCodeEditor(editor) && isEqual(editor.getModel()?.uri, uri) && editor.getPosition()?.lineNumber === line;
				if (CommandsRegistry.getCommand(gitHD) && (!byLine || sameLine)) {
					// The host advertises manifest commands before activation completes.
					const log = accessor.get(ILogService);
					try {
						return await accessor.get(ICommandService).executeCommand(gitHD, uri);
					} catch (error) {
						if (isCancellationError(error)) { return; }
						log.warn(`[TauriGit] ${gitHD} failed, opening local history`, error);
					}
				}
				await this.editors.openEditor({
					resource: uri.with({ scheme: historyScheme, query: byLine ? String(line) : 'file' }),
					label: `${basename(uri)} · ${byLine ? `Line ${line} History` : 'File History'}`,
					options: { pinned: true }
				});
			}));
		}
		this._register(editors.onDidActiveEditorChange(() => this.refresh()));
		this._register(config.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('git.blame.editorDecoration')) {
				this.refresh();
			}
		}));
		this.refresh();
	}

	refresh(): void {
		this.session.clear();
		const editor = this.editors.activeTextEditorControl;
		if (!isCodeEditor(editor) || this.config.getValue('git.blame.editorDecoration.enabled') === false) {
			return;
		}
		this.session.add(editor.onDidChangeModel(() => this.refresh()));
		const model = editor.getModel();
		if (!model || !isEqualOrParent(model.uri, this.root)) {
			return;
		}
		const file = relativePath(this.root, model.uri);
		if (!file) {
			return;
		}

		let generation = 0;
		let line = editor.getPosition()?.lineNumber;
		let annotation: LineAnnotation | undefined;
		let visible = false;

		// A Git extension (e.g. GitHD) may finish loading after the native annotation.
		const render = () => {
			const range = annotation?.range;
			const show = !!range && !editor.getLineDecorations(range.startLineNumber)?.some(d =>
				d.options.description === 'sidex-exthost' && d.options.afterContentClassName && d.range.equalsRange(range));
			if (visible === show) {
				return;
			}
			visible = show;
			if (visible && annotation) {
				editor.setDecorationsByType(decoration, decoration, [{
					range: annotation.range, renderOptions: { after: { contentText: annotation.text } }
				}]);
			} else {
				editor.removeDecorationsByType(decoration);
			}
		};

		const load = this.session.add(new RunOnceScheduler(async () => {
			if (!line || this.textFiles.isDirty(model.uri)) {
				return;
			}
			const request = generation;
			const info = await readLineBlame(this.run, file, line, model.getLineContent(line)).catch(() => undefined);
			if (!info || generation !== request) {
				return;
			}
			const column = model.getLineMaxColumn(line);
			const target = { uri: model.uri, line };
			let stats: Promise<string | undefined> | undefined;
			annotation = {
				range: new Range(line, column, line, column),
				author: info.author,
				text: `\u00a0\u00a0\u00a0\u00a0${info.author} [${fromNow(info.time, true, true)}] • ${info.subject.slice(0, 160)}`,
				contents: async () => {
					stats ??= this.run(['show', '--format=', '--numstat', '--no-renames', '--no-ext-diff', '-z', info.hash, '--']);
					return historyMarkdown(info, await stats.catch(() => undefined) ?? '', target);
				}
			};
			if (!this.config.getValue('git.blame.editorDecoration.disableHover')) {
				annotations.set(editor, annotation);
			}
			render();
		}, 250));

		const clear = () => {
			generation++;
			annotations.delete(editor);
			annotation = undefined;
			render();
		};
		const update = () => {
			clear();
			line = editor.getPosition()?.lineNumber;
			load.schedule();
		};
		this.session.add(toDisposable(clear));
		this.session.add(editor.onDidChangeCursorPosition(e => {
			if (line !== e.position.lineNumber) {
				update();
			}
		}));
		this.session.add(editor.onDidChangeModelContent(update));
		this.session.add(this.textFiles.files.onDidChangeDirty(e => {
			if (isEqual(e.resource, model.uri)) {
				update();
			}
		}));
		this.session.add(editor.onDidChangeModelDecorations(render));
		this.session.add(this.languages.hoverProvider.register({ scheme: 'file' }, {
			provideHover: async (target, position, token) => {
				const current = annotation;
				if (model !== target || !visible || !current?.range.containsPosition(position) ||
					token.isCancellationRequested || this.config.getValue('git.blame.editorDecoration.disableHover')) {
					return undefined;
				}
				const contents = await current.contents();
				if (annotation === current && visible && !token.isCancellationRequested) {
					return { range: current.range, contents };
				}
				return undefined;
			}
		}));
		load.schedule();
	}
}
