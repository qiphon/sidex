import { invoke } from '@tauri-apps/api/core';
import { format as formatJson } from '../../../../base/common/jsonFormatter.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { dirname } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { Range } from '../../../../editor/common/core/range.js';
import { DocumentFormattingEditProvider } from '../../../../editor/common/languages.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { reportFormatDetails } from '../../../../editor/contrib/format/browser/formatLog.js';
import { localize } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope, Extensions, IConfigurationNode, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { TauriUserDataProvider } from '../../../../platform/files/browser/tauriUserDataProvider.js';
import { IFileService } from '../../../../platform/files/common/files.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';
import { profileSetting } from './formatSettings.js';

export const oxfmtId = 'sidex.oxfmt';
export const oxcExtensionId = 'oxc.oxc-vscode';
export const jsonFormatterId = 'vscode.json-language-features';
// Extension hosts don't receive profile documents. A language-only selector can
// still match JSONC, so keep both document and selection formatting local.
const profileJson = ['json', 'jsonc'].map(language => ({
	language, scheme: Schemas.vscodeUserData, exclusive: true
}));
const languages = [
	'javascript', 'javascriptreact', 'typescript', 'typescriptreact', 'vue', 'svelte', 'astro',
	'json', 'jsonc', 'json5', 'css', 'scss', 'less', 'html', 'markdown', 'mdx', 'yaml', 'toml',
	'graphql', 'handlebars', 'mjml'
];

function registerSettings(): void {
	const registry = Registry.as<IConfigurationRegistry>(Extensions.Configuration);
	const properties: NonNullable<IConfigurationNode['properties']> = {
		'oxc.enable.oxfmt': {
			type: 'boolean', default: true, scope: ConfigurationScope.WINDOW,
			description: localize('oxfmt.enable', 'Enable Oxfmt formatting in trusted workspaces.')
		},
		'oxc.fmt.configPath': {
			type: ['string', 'null'], default: null,
			description: localize('oxfmt.path', 'Oxfmt configuration file. Use an absolute path, a local file URI, a path relative to the workspace folder, or ~/ for your home directory. Leave unset to discover project settings automatically.')
		},
		'oxc.fmt.disableNestedConfig': {
			type: 'boolean', default: false,
			description: localize('oxfmt.nested', 'Disable searching subdirectories for Oxfmt configuration files.')
		}
	};
	// An installed Oxc extension may already contribute these settings.
	for (const key of Object.keys(properties)) {
		if (registry.getConfigurationProperties()[key]) {
			delete properties[key];
		}
	}
	if (Object.keys(properties).length) {
		registry.registerConfiguration({ id: oxfmtId, title: 'Oxc', scope: ConfigurationScope.LANGUAGE_OVERRIDABLE, properties });
	}
}

class OxfmtContribution extends Disposable {
	constructor(
		@ILanguageFeaturesService features: ILanguageFeaturesService,
		@IWorkspaceContextService workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService trust: IWorkspaceTrustManagementService,
		@IConfigurationService config: IConfigurationService,
		@IFileService files: IFileService,
		@INotificationService notifications: INotificationService,
		@IExtensionService extensions: IExtensionService
	) {
		super();
		if (!('__TAURI_INTERNALS__' in globalThis)) {
			return;
		}
		void extensions.whenInstalledExtensionsRegistered().then(registerSettings);
		const sourceProvider = this._register(new MutableDisposable());
		const profileProvider = this._register(new MutableDisposable());
		const jsonProvider = this._register(new MutableDisposable());
		const update = () => {
			if (profileSetting<boolean>(config, 'json.format.enable') === false) {
				jsonProvider.clear();
			} else if (!jsonProvider.value) {
				jsonProvider.value = features.documentRangeFormattingEditProvider.register(profileJson, {
					extensionId: new ExtensionIdentifier(jsonFormatterId),
					displayName: 'JSON Language Features',
					provideDocumentRangeFormattingEdits(model, range, options) {
						const offset = model.getOffsetAt(range.getStartPosition());
						const length = model.getOffsetAt(range.getEndPosition()) - offset;
						return formatJson(model.getValue(), { offset, length }, { ...options, eol: model.getEOL() }).map(edit => ({
							range: Range.fromPositions(model.getPositionAt(edit.offset), model.getPositionAt(edit.offset + edit.length)),
							text: edit.content
						}));
					}
				});
			}
			// Both providers respect workspace trust. Their enable switches and
			// configuration paths belong to different settings scopes.
			const trusted = trust.isWorkspaceTrusted();
			const sourceEnabled = trusted && config.getValue('oxc.enable.oxfmt') !== false && config.getValue('oxc.enable') !== false;
			const profileEnabled = trusted && profileSetting<boolean>(config, 'oxc.enable.oxfmt') !== false
				&& profileSetting<boolean>(config, 'oxc.enable') !== false;
			if (!sourceEnabled) {
				sourceProvider.clear();
			}
			if (!profileEnabled) {
				profileProvider.clear();
			}
			if ((!sourceEnabled || sourceProvider.value) && (!profileEnabled || profileProvider.value)) {
				return;
			}
			const formatter: DocumentFormattingEditProvider = {
				extensionId: new ExtensionIdentifier(oxfmtId),
				displayName: 'Oxfmt (SideX)',
				provideDocumentFormattingEdits: async (model, _options, token) => {
					const version = model.getVersionId();
					const resource = model.uri;
					const text = model.getValue();
					const overrides = { resource, overrideIdentifier: model.getLanguageId() };
					const profile = resource.scheme === Schemas.vscodeUserData;
					const provider = profile ? profileProvider : sourceProvider;
					const registration = provider.value;
					let settingsChanged = false;
					const listener = config.onDidChangeConfiguration(event => {
						const scope = profile ? undefined : overrides;
						if (event.affectsConfiguration('oxc.fmt', scope) || event.affectsConfiguration('editor.defaultFormatter', scope)) {
							settingsChanged = true;
						}
					});
					const stale = () => {
						const trusted = trust.isWorkspaceTrusted();
						if (!trusted || !registration || provider.value !== registration || settingsChanged || token.isCancellationRequested
							|| model.isDisposed() || model.getVersionId() !== version || model.getLanguageId() !== overrides.overrideIdentifier) {
							reportFormatDetails(token, { result: 'cancelled', reason: !trusted ? 'untrusted' : settingsChanged ? 'settings-changed' : 'stale' });
							return true;
						}
						return false;
					};
					try {
						// Never load workspace-supplied formatter scripts for user settings.
						const setting = <T>(key: string) => profile
							? profileSetting<T>(config, key, overrides)
							: config.getValue<T>(key, overrides);
						const configPath = setting<string | null>('oxc.fmt.configPath')?.trim() || null;
						const disableNestedConfig = setting<boolean>('oxc.fmt.disableNestedConfig') ?? false;
						reportFormatDetails(token, { source: configPath ? 'explicit' : 'auto', requestedConfigPath: configPath, disableNestedConfig });
						let file = resource;
						if (profile) {
							const data = files.getProvider(resource.scheme);
							if (!(data instanceof TauriUserDataProvider)) {
								reportFormatDetails(token, { result: 'failed', reason: 'runtime-unavailable' });
								return null;
							}
							file = URI.file(await data.resolveFilePath(resource));
						}
						if (stale()) {
							return null;
						}
						const root = profile ? dirname(file) : workspace.getWorkspaceFolder(file)?.uri ?? dirname(file);
						const response = await invoke<string | { formatted: string; configPath: string | null }>('oxfmt_format', {
							root: root.fsPath, file: file.fsPath, text, configPath, disableNestedConfig
						});
						const formatted = typeof response === 'string' ? response : response.formatted;
						if (typeof response !== 'string') {
							reportFormatDetails(token, { configPath: response.configPath });
						}
						if (stale()) {
							return null;
						} else if (typeof formatted !== 'string') {
							reportFormatDetails(token, { result: 'failed', reason: 'invalid-output' });
							notifications.error(localize('oxfmt.invalidResult', 'Oxfmt returned an invalid response.'));
						} else if (formatted !== text) {
							return [{ range: model.getFullModelRange(), text: formatted }];
						}
					} catch (error) {
						if (error && typeof error === 'object' && 'configPath' in error && typeof error.configPath === 'string') {
							reportFormatDetails(token, { configPath: error.configPath });
						}
						if (!stale()) {
							const reason = error && typeof error === 'object' && 'reason' in error ? error.reason : undefined;
							reportFormatDetails(token, { result: 'failed', reason: typeof reason === 'string' ? reason : 'formatter-failed' });
							const message = error && typeof error === 'object' && 'message' in error ? error.message : String(error);
							notifications.error(localize('oxfmt.failed', 'Oxfmt failed: {0}', String(message)));
						}
					} finally {
						listener.dispose();
					}
					return null;
				}
			};
			if (sourceEnabled && !sourceProvider.value) {
				const selector = languages.map(language => ({ language, scheme: Schemas.file }));
				sourceProvider.value = features.documentFormattingEditProvider.register(selector, formatter);
			}
			if (profileEnabled && !profileProvider.value) {
				profileProvider.value = features.documentFormattingEditProvider.register(profileJson, formatter);
			}
		};
		this._register(trust.onDidChangeTrust(update));
		this._register(config.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('oxc.enable') || e.affectsConfiguration('json.format.enable')) {
				update();
			}
		}));
		update();
	}
}

registerWorkbenchContribution2('workbench.contrib.oxfmt', OxfmtContribution, WorkbenchPhase.BlockRestore);
