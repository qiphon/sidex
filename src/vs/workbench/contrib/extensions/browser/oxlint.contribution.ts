import { invoke } from '@tauri-apps/api/core';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Disposable, DisposableMap, DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { basename } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { Range } from '../../../../editor/common/core/range.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { IModelService } from '../../../../editor/common/services/model.js';
import { localize } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope, Extensions, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { IMarkerData, IMarkerService, MarkerSeverity } from '../../../../platform/markers/common/markers.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';

const owner = 'sidex.oxlint';
const languages = new Set(['javascript', 'javascriptreact', 'typescript', 'typescriptreact', 'vue', 'svelte', 'astro']);

Registry.as<IConfigurationRegistry>(Extensions.Configuration).registerConfiguration({
	id: owner,
	title: 'Oxlint',
	scope: ConfigurationScope.RESOURCE,
	properties: {
		'sidex.oxlint.enabled': {
			type: 'boolean', default: true,
			description: localize('oxlint.enabled', 'Check JavaScript and TypeScript files with the bundled Oxlint in trusted workspaces.')
		},
		'sidex.oxlint.run': {
			type: 'string', enum: ['onType', 'onSave'], default: 'onType',
			description: localize('oxlint.run', 'After opening a file, run Oxlint while typing or only when saving.')
		}
	}
});

interface Diagnostic {
	range: { start: { line: number; character: number }; end: { line: number; character: number } };
	message: string;
	severity: number;
	code?: string;
	codeDescription?: { href: string };
}

interface QuickFix {
	title: string;
	kind: string;
	isPreferred?: boolean;
	edit?: { changes?: Record<string, { range: Diagnostic['range']; newText: string }[]> };
}

function editorRange({ start, end }: Diagnostic['range']): Range {
	return new Range(start.line + 1, start.character + 1, end.line + 1, end.character + 1);
}

function marker(diagnostic: Diagnostic): IMarkerData {
	const href = diagnostic.codeDescription?.href;
	const code = diagnostic.code;
	return {
		source: 'oxc',
		code: code && href?.startsWith('https://oxc.rs/') ? { value: code, target: URI.parse(href) } : code,
		message: diagnostic.message,
		severity: [MarkerSeverity.Error, MarkerSeverity.Warning, MarkerSeverity.Info, MarkerSeverity.Hint][diagnostic.severity - 1] ?? MarkerSeverity.Warning,
		...editorRange(diagnostic.range)
	};
}

function isConfig(uri: URI): boolean {
	return /^(?:\.oxlintrc\.jsonc?|oxlint\.config\.[cm]?[jt]s|\.oxlintignore|\.gitignore)$/.test(basename(uri));
}

class OxlintContribution extends Disposable {
	private readonly tracked = this._register(new DisposableMap<ITextModel, DisposableStore>());
	private readonly lintedVersions = new WeakMap<ITextModel, number>();

	constructor(
		@IModelService models: IModelService,
		@ILanguageFeaturesService features: ILanguageFeaturesService,
		@IWorkspaceContextService private readonly workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService private readonly trust: IWorkspaceTrustManagementService,
		@IConfigurationService private readonly config: IConfigurationService,
		@IMarkerService private readonly markers: IMarkerService,
		@ITextFileService private readonly textFiles: ITextFileService,
		@IFileService files: IFileService,
		@ILogService private readonly log: ILogService
	) {
		super();
		if (!('__TAURI_INTERNALS__' in globalThis)) {
			return;
		}
		const refresh = () => {
			this.tracked.clearAndDisposeAll();
			for (const model of models.getModels()) {
				this.track(model);
			}
		};
		this._register(models.onModelAdded(model => this.track(model)));
		this._register(models.onModelRemoved(model => this.tracked.deleteAndDispose(model)));
		this._register(models.onModelLanguageChanged(({ model }) => {
			this.tracked.deleteAndDispose(model);
			this.track(model);
		}));
		this._register(workspace.onDidChangeWorkspaceFolders(refresh));
		this._register(trust.onDidChangeTrust(refresh));
		this._register(config.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(owner)) {
				refresh();
			}
		}));
		const reload = this._register(new RunOnceScheduler(async () => {
			// Oxlint caches project rules. Restart once per root even when several files are open.
			await Promise.all(workspace.getWorkspace().folders.map(folder =>
				invoke('oxlint_close', { rootUri: folder.uri.toString(), uri: null })
					.catch(error => log.debug('[Oxlint] Reset failed', error))
			));
			if (!this._store.isDisposed) {
				refresh();
			}
		}, 150));
		this._register(textFiles.files.onDidSave(e => {
			if (isConfig(e.model.resource)) {
				reload.schedule();
			}
		}));
		this._register(files.onDidFilesChange(e => {
			if (e.rawUpdated.some(isConfig) || e.rawAdded.some(isConfig) || e.rawDeleted.some(isConfig)) {
				reload.schedule();
			}
		}));
		this._register(features.codeActionProvider.register([...languages], {
			displayName: 'Oxlint',
			providedCodeActionKinds: ['quickfix'],
			provideCodeActions: async (model, range, _context, token) => {
				const versionId = this.lintedVersions.get(model);
				if (versionId !== model.getVersionId()) {
					return;
				}
				const resource = model.uri;
				const rootUri = workspace.getWorkspaceFolder(resource)?.uri.toString();
				const diagnostics = this.markers.read({ owner, resource }).filter(d => Range.areIntersectingOrTouching(d, range));
				if (!rootUri || !diagnostics.length) {
					return;
				}
				const uri = resource.toString();
				const fixes = await invoke<QuickFix[]>('oxlint_quick_fixes', {
					rootUri, uri, range: {
						start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
						end: { line: range.endLineNumber - 1, character: range.endColumn - 1 }
					}
				}).catch(error => {
					log.debug('[Oxlint] Quick fixes unavailable', error);
					return [];
				});
				if (token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== versionId ||
					this.lintedVersions.get(model) !== versionId) {
					return;
				}
				// Only offer versioned text edits for this file. Never run server commands.
				const actions = fixes.flatMap(fix => {
					const changes = fix.edit?.changes;
					if (fix.kind !== 'quickfix' || !changes?.[uri]?.length || Object.keys(changes).length !== 1) {
						return [];
					}
					const edits = changes[uri].map(edit => ({
						resource, versionId, textEdit: { range: editorRange(edit.range), text: edit.newText }
					}));
					return [{ title: fix.title, kind: fix.kind, isPreferred: fix.isPreferred, diagnostics, edit: { edits } }];
				});
				return { actions, dispose() {} };
			}
		}));
		refresh();
	}

	private track(model: ITextModel): void {
		const resource = model.uri;
		if (resource.scheme !== Schemas.file || !languages.has(model.getLanguageId()) ||
			!this.trust.isWorkspaceTrusted() || !this.config.getValue<boolean>('sidex.oxlint.enabled', { resource }) ||
			/(?:^|\/)node_modules\//.test(resource.path)) {
			return;
		}
		const rootUri = this.workspace.getWorkspaceFolder(resource)?.uri.toString();
		if (!rootUri) {
			return;
		}
		const uri = resource.toString();
		const store = new DisposableStore();
		this.tracked.set(model, store);
		const schedule = store.add(new RunOnceScheduler(async () => {
			const version = model.getVersionId();
			const current = () => !store.isDisposed && !model.isDisposed() && version === model.getVersionId();
			if (model.isTooLargeForSyncing()) {
				this.markers.changeOne(owner, resource, []);
				return;
			}
			try {
				const results = await invoke<Diagnostic[]>('oxlint_diagnostics', {
					rootUri, uri, languageId: model.getLanguageId(), text: model.getValue()
				});
				if (current()) {
					this.lintedVersions.set(model, version);
					this.markers.changeOne(owner, resource, results.map(marker));
				}
			} catch (error) {
				if (current()) {
					this.markers.changeOne(owner, resource, []);
					this.log.warn('[Oxlint] Diagnostics failed', error);
				}
			}
		}, 300));
		if (this.config.getValue<string>('sidex.oxlint.run', { resource }) === 'onSave') {
			store.add(this.textFiles.files.onDidSave(e => {
				if (e.model.textEditorModel === model) {
					schedule.schedule(0);
				}
			}));
		} else {
			store.add(model.onDidChangeContent(() => schedule.schedule()));
		}
		store.add(toDisposable(() => {
			this.lintedVersions.delete(model);
			this.markers.changeOne(owner, resource, []);
			void invoke('oxlint_close', { rootUri, uri }).catch(error => this.log.debug('[Oxlint] Close failed', error));
		}));
		schedule.schedule(0);
	}
}

registerWorkbenchContribution2('workbench.contrib.oxlint', OxlintContribution, WorkbenchPhase.AfterRestored);
