import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { ResourceSet } from '../../../../base/common/map.js';
import { URI } from '../../../../base/common/uri.js';
import { IDiffEditor } from '../../../../editor/browser/editorBrowser.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { EditorOption } from '../../../../editor/common/config/editorOptions.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ISCMResourceGroup } from '../common/scm.js';
import { conflictEdit, MergeChoice, scanConflicts } from './gitMergeConflicts.js';

const accept = 'git.acceptConflictChange';
const choices: [MergeChoice, string][] = [
	['current', localize('git.acceptCurrent', 'Accept Current Change')],
	['incoming', localize('git.acceptIncoming', 'Accept Incoming Change')],
	['both', localize('git.acceptBoth', 'Accept Both Changes')]
];

export class GitMergeController extends Disposable {
	private readonly active = this._register(new DisposableStore());
	private files = new ResourceSet();

	constructor(
		private readonly group: ISCMResourceGroup,
		@ICodeEditorService private readonly editors: ICodeEditorService,
		@ILanguageFeaturesService private readonly languages: ILanguageFeaturesService,
		@IConfigurationService private readonly config: IConfigurationService
	) {
		super();
		this._register(CommandsRegistry.registerCommand(accept, (_, uri: URI, version: number, start: number, choice: MergeChoice) => {
			const editor = editors.getFocusedCodeEditor();
			const model = editor?.getModel();
			if (!editor || !model || editor.getOption(EditorOption.readOnly) || !this.files.has(model.uri) ||
				model.uri.toString() !== uri.toString() || model.getVersionId() !== version) {
				return;
			}
			// Validate again in case the user edited the file while the lenses were being refreshed.
			const lines = model.getLinesContent();
			const block = scanConflicts(lines).conflicts.find(c => c.start === start);
			if (block && choices.some(([id]) => id === choice)) {
				editor.pushUndoStop();
				editor.executeEdits(accept, [conflictEdit(lines, block, choice, model.getEOL())]);
				editor.pushUndoStop();
			}
		}));
		this._register(group.onDidChangeResources(() => this.update()));
		this.update();
	}

	private update(): void {
		const files = this.group.resources.map(r => r.sourceUri);
		if (files.length === this.files.size && files.every(uri => this.files.has(uri))) {
			return;
		}
		this.active.clear();
		this.files = new ResourceSet(files);
		if (!files.length) {
			return;
		}

		this.active.add(this.languages.codeLensProvider.register({ scheme: 'file' }, {
			provideCodeLenses: model => {
				if (!this.files.has(model.uri) || this.config.getValue('merge-conflict.codeLens.enabled', { resource: model.uri }) === false) {
					return undefined;
				}
				const version = model.getVersionId();
				const { conflicts } = scanConflicts(model.getLinesContent());
				return {
					lenses: conflicts.flatMap(block => choices.map(([choice, title]) => ({
						range: new Range(block.start + 1, 1, block.start + 1, 1),
						command: { id: accept, title, arguments: [model.uri, version, block.start, choice] }
					}))),
					dispose: () => {}
				};
			}
		}));

		// Diff editors hide CodeLens by default. Only override it while showing a conflict.
		const watched = this.active.add(new DisposableMap<IDiffEditor>());
		const watch = (diff: IDiffEditor) => {
			let overridden = false;
			const restore = () => {
				if (overridden) {
					const resource = diff.getModel()?.modified.uri;
					diff.updateOptions({ diffCodeLens: this.config.getValue<boolean>('diffEditor.codeLens', { resource }) });
					overridden = false;
				}
			};
			const update = () => {
				const model = diff.getModel()?.modified;
				if (model && this.files.has(model.uri)) {
					overridden = true;
					diff.updateOptions({ diffCodeLens: true });
				} else {
					restore();
				}
			};
			const store = new DisposableStore();
			store.add(diff.onDidChangeModel(update));
			store.add(toDisposable(restore));
			watched.set(diff, store);
			update();
		};
		this.editors.listDiffEditors().forEach(watch);
		this.active.add(this.editors.onDiffEditorAdd(watch));
		this.active.add(this.editors.onDiffEditorRemove(diff => watched.deleteAndDispose(diff)));
	}
}
