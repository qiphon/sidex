import { invoke } from '@tauri-apps/api/core';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { dirname } from '../../../../base/common/resources.js';
import { ILanguageFeaturesService } from '../../../../editor/common/services/languageFeatures.js';
import { localize } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope, Extensions, IConfigurationNode, IConfigurationRegistry } from '../../../../platform/configuration/common/configurationRegistry.js';
import { ExtensionIdentifier } from '../../../../platform/extensions/common/extensions.js';
import { INotificationService } from '../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { IWorkspaceContextService } from '../../../../platform/workspace/common/workspace.js';
import { IWorkspaceTrustManagementService } from '../../../../platform/workspace/common/workspaceTrust.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IExtensionService } from '../../../services/extensions/common/extensions.js';

export const oxfmtId = 'sidex.oxfmt';
export const oxcExtensionId = 'oxc.oxc-vscode';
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
			description: localize('oxfmt.path', 'Oxfmt configuration file. Use an absolute path, a path relative to the workspace folder, or ~/ for your home directory. Leave unset to discover project settings automatically.')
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
		registry.registerConfiguration({ id: oxfmtId, title: 'Oxc', scope: ConfigurationScope.RESOURCE, properties });
	}
}

class OxfmtContribution extends Disposable {
	constructor(
		@ILanguageFeaturesService features: ILanguageFeaturesService,
		@IWorkspaceContextService workspace: IWorkspaceContextService,
		@IWorkspaceTrustManagementService trust: IWorkspaceTrustManagementService,
		@IConfigurationService config: IConfigurationService,
		@INotificationService notifications: INotificationService,
		@IExtensionService extensions: IExtensionService
	) {
		super();
		if (!('__TAURI_INTERNALS__' in globalThis)) {
			return;
		}
		void extensions.whenInstalledExtensionsRegistered().then(registerSettings);
		const provider = this._register(new MutableDisposable());
		const update = () => {
			// Project configuration can contain executable JavaScript or TypeScript.
			if (!trust.isWorkspaceTrusted() || config.getValue('oxc.enable.oxfmt') === false || config.getValue('oxc.enable') === false) {
				provider.clear();
				return;
			}
			if (provider.value) {
				return;
			}
			const selector = languages.map(language => ({ language, scheme: Schemas.file }));
			provider.value = features.documentFormattingEditProvider.register(selector, {
				extensionId: new ExtensionIdentifier(oxfmtId),
				displayName: 'Oxfmt (SideX)',
				provideDocumentFormattingEdits: async (model, _options, token) => {
					const version = model.getVersionId();
					const stale = () => token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version || !provider.value;
					const resource = model.uri;
					const text = model.getValue();
					try {
						const formatted = await invoke<string>('oxfmt_format', {
							root: (workspace.getWorkspaceFolder(resource)?.uri ?? dirname(resource)).fsPath,
							file: resource.fsPath,
							text,
							configPath: config.getValue<string | null>('oxc.fmt.configPath', { resource }) ?? null,
							disableNestedConfig: config.getValue<boolean>('oxc.fmt.disableNestedConfig', { resource }) ?? false
						});
						if (!stale() && typeof formatted === 'string' && formatted !== text) {
							return [{ range: model.getFullModelRange(), text: formatted }];
						}
					} catch (error) {
						if (!stale()) {
							notifications.error(localize('oxfmt.failed', 'Oxfmt failed: {0}', error instanceof Error ? error.message : String(error)));
						}
					}
					return null;
				}
			});
		};
		this._register(trust.onDidChangeTrust(update));
		this._register(config.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('oxc.enable')) {
				update();
			}
		}));
		update();
	}
}

registerWorkbenchContribution2('workbench.contrib.oxfmt', OxfmtContribution, WorkbenchPhase.BlockRestore);
