/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './formatActionsMultiple.js';
import './formatActionsNone.js';
import { profileSetting } from './formatSettings.js';
import { getModifiedRanges } from './formatModified.js';
import { raceCancellation } from '../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Schemas } from '../../../../base/common/network.js';
import { isEqual } from '../../../../base/common/resources.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { formatDocumentRangesWithSelectedProvider, formatDocumentWithSelectedProvider, FormattingMode } from '../../../../editor/contrib/format/browser/format.js';
import { ConfigurationModelParser } from '../../../../platform/configuration/common/configurationModels.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { ConfigurationTarget } from '../../../../platform/configuration/common/configuration.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { Progress } from '../../../../platform/progress/common/progress.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { SaveReason } from '../../../common/editor.js';
import { IWorkbenchConfigurationService } from '../../../services/configuration/common/configuration.js';
import { IUserDataProfileService } from '../../../services/userDataProfile/common/userDataProfile.js';
import { ITextFileService } from '../../../services/textfile/common/textfiles.js';

class FormatOnSave extends Disposable {
	constructor(
		@ITextFileService textFiles: ITextFileService,
		@IWorkbenchConfigurationService config: IWorkbenchConfigurationService,
		@IUserDataProfileService profiles: IUserDataProfileService,
		@ILogService log: ILogService,
		@IInstantiationService instantiation: IInstantiationService
	) {
		super();
		// A second save can arrive before the debounced file watcher reloads
		// settings.json. Only wait when a profile settings save just occurred.
		let reload: Promise<void> | undefined;
		this._register(textFiles.files.onDidSave(({ model }) => {
			if (isEqual(model.resource, profiles.currentProfile.settingsResource)) {
				const pending = config.reloadConfiguration(ConfigurationTarget.USER_LOCAL).catch(() => {
					log.warn('[SideX-Format] Unable to reload saved profile settings');
				}).finally(() => {
					if (reload === pending) {
						reload = undefined;
					}
				});
				reload = pending;
			}
		}));
		this._register(textFiles.files.addSaveParticipant({
			participate: async (file, context, _progress, token) => {
				const model = file.textEditorModel;
				if (!model || context.reason === SaveReason.AUTO || token.isCancellationRequested) {
					return;
				}
				if (reload) {
					await raceCancellation(reload, token);
					if (token.isCancellationRequested || model.isDisposed()) {
						return;
					}
				}
				const overrides = { resource: model.uri, overrideIdentifier: model.getLanguageId() };
				const key = 'editor.formatOnSave';
				const profile = model.uri.scheme === Schemas.vscodeUserData;
				const setting = <T>(name: string) => profile
					? profileSetting<T>(config, name, overrides)
					: config.getValue<T>(name, overrides);
				const enabled = () => setting<boolean>(key);
				// Don't run with the old value during a toggle. Waiting for the
				// update here would deadlock the settings file's own save.
				if (config.isUpdatingValue(key) || !enabled()) {
					return;
				}

				// The saved configuration still says true while this very edit
				// disables it (the settings UI may remove the key altogether).
				if (isEqual(model.uri, profiles.currentProfile.settingsResource)) {
					const parser = new ConfigurationModelParser(model.uri.toString(), log);
					parser.parse(model.getValue());
					const next = parser.configurationModel.override(overrides.overrideIdentifier).getValue<boolean>(key);
					if (next === false || (next === undefined && config.inspect<boolean>(key, overrides).userLocalValue === true)) {
						return;
					}
				}

				const request = new CancellationTokenSource(token);
				const listener = config.onDidChangeConfiguration(event => {
					if (event.affectsConfiguration(key) && !enabled()) {
						request.cancel();
					}
				});
				try {
					const mode = setting<string>('editor.formatOnSaveMode');
					if (mode === 'modifications' || mode === 'modificationsIfAvailable') {
						const version = model.getVersionId();
						const ranges = await raceCancellation(instantiation.invokeFunction(getModifiedRanges, model), request.token);
						if (request.token.isCancellationRequested || model.isDisposed() || version !== model.getVersionId()) {
							return;
						}
						if (ranges?.length) {
							await raceCancellation(instantiation.invokeFunction(formatDocumentRangesWithSelectedProvider, model, ranges,
								FormattingMode.Silent, Progress.None, request.token, false), request.token);
						}
						if (ranges !== null || mode === 'modifications') {
							return;
						}
					}
					await raceCancellation(instantiation.invokeFunction(formatDocumentWithSelectedProvider, model,
						FormattingMode.Silent, Progress.None, request.token), request.token);
				} finally {
					listener.dispose();
					request.dispose();
				}
			}
		}));
	}
}

registerWorkbenchContribution2('workbench.contrib.formatOnSave', FormatOnSave, WorkbenchPhase.BlockRestore);
