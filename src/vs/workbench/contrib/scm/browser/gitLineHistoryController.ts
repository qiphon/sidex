import { RunOnceScheduler } from '../../../../base/common/async.js';
import { fromNow } from '../../../../base/common/date.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { isEqual, isEqualOrParent, relativePath } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { isCodeEditor } from '../../../../editor/browser/editorBrowser.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IEditorService } from '../../../services/editor/common/editorService.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';
import { historyMarkdown, readLineBlame, RunGit } from './gitLineHistory.js';

const decoration = 'sidex-git-line-history';

export class GitLineHistoryController extends Disposable {
	private readonly session = this._register(new DisposableStore());

	constructor(
		private readonly root: URI,
		private readonly run: RunGit,
		@IEditorService private readonly editors: IEditorService,
		@ITextFileService private readonly textFiles: ITextFileService,
		@ILanguageFeaturesService private readonly languages: ILanguageFeaturesService,
		@IConfigurationService private readonly config: IConfigurationService,
		@ICodeEditorService codeEditors: ICodeEditorService
	) {
		super();
		this._register(codeEditors.registerDecorationType(decoration, decoration, {
			after: { fontStyle: 'italic', color: { id: 'editorCodeLens.foreground' } }
		}));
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
		let annotation: { range: Range; text: string; contents: () => Promise<ReturnType<typeof historyMarkdown>> } | undefined;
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
			let stats: Promise<string | undefined> | undefined;
			annotation = {
				range: new Range(line, column, line, column),
				text: `\u00a0\u00a0\u00a0\u00a0${info.author} [${fromNow(info.time, true, true)}] • ${info.subject.slice(0, 160)}`,
				contents: async () => {
					stats ??= this.run(['show', '--format=', '--numstat', '--no-renames', '--no-ext-diff', '-z', info.hash, '--']);
					return historyMarkdown(info, await stats.catch(() => undefined) ?? '');
				}
			};
			render();
		}, 250));

		const clear = () => {
			generation++;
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
